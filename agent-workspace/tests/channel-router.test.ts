import assert from 'node:assert/strict';
import test from 'node:test';
import { DeliveryNotSentError } from '../src/delivery-contract.mjs';
import {
  ChannelRouter,
  createTelegramChannelAdapter,
  type AcceptCardPayload,
  type ChannelAdapter,
  type ChannelDeliveryReceipt,
} from '../src/channel-router.ts';
import {
  ACTIVE_TURN_ORIGIN_KEY,
  RELAY_OWNER_KEY,
  installForeignChannelPort,
  setActiveTurnOrigin,
} from '../src/internal-control.ts';

function stubAdapter(channel: 'telegram' | 'feishu', calls: Array<{ method: string; args: unknown[] }>, options: { withCard?: boolean; withInteraction?: boolean } = {}): ChannelAdapter {
  return {
    channel,
    isReady: () => true,
    async notifyText(origin, text): Promise<ChannelDeliveryReceipt> {
      calls.push({ method: `${channel}:notifyText`, args: [origin, text] });
      return { channel, messageId: `${channel}-msg-1`, targetKey: String(origin.target?.chatId ?? 'default') };
    },
    ...(options.withCard ? {
      async deliverAcceptCard(origin: any, payload: AcceptCardPayload, fallbackText: string): Promise<ChannelDeliveryReceipt> {
        calls.push({ method: `${channel}:deliverAcceptCard`, args: [origin, payload, fallbackText] });
        return { channel, messageId: `${channel}-card-1`, targetKey: String(origin.target?.chatId ?? 'default') };
      },
    } : {}),
    async deliverFile(origin, artifact, caption): Promise<ChannelDeliveryReceipt> {
      calls.push({ method: `${channel}:deliverFile`, args: [origin, artifact, caption] });
      return { channel, messageId: `${channel}-file-1`, fileName: 'out.txt', sha256: artifact.sha256, fileSize: artifact.size };
    },
    async deliverPage(origin, publication, artifact, title): Promise<ChannelDeliveryReceipt> {
      calls.push({ method: `${channel}:deliverPage`, args: [origin, publication, artifact, title] });
      return { channel, messageId: `${channel}-page-1`, pageUrl: publication.url };
    },
    formatBlockedHint(_origin, taskId): string {
      return `${channel}:blocked:${taskId}`;
    },
    ...(options.withInteraction ? {
      async sendUserInteraction(origin: any, promptText: string, opts: any): Promise<ChannelDeliveryReceipt> {
        calls.push({ method: `${channel}:sendUserInteraction`, args: [origin, promptText, opts] });
        return { channel, messageId: `${channel}-ui-1` };
      },
    } : {}),
  };
}

test('ChannelRouter resolves origin priority (explicit > active turn > foreign ticket > default) and routes accurately', async () => {
  const g = globalThis as unknown as Record<symbol, any>;
  const prevOrigins = g[ACTIVE_TURN_ORIGIN_KEY];
  delete g[ACTIVE_TURN_ORIGIN_KEY];
  const foreign = installForeignChannelPort();
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const router = new ChannelRouter();
  const unregisterTg = router.register(stubAdapter('telegram', calls));
  const unregisterFs = router.register(stubAdapter('feishu', calls, { withCard: true, withInteraction: true }));
  try {
    assert.equal(router.has('telegram'), true);
    assert.equal(router.has('feishu'), true);
    assert.equal(router.has('local'), false);

    // 默认回退到 telegram
    assert.deepEqual(router.resolveOrigin(undefined, 's-1'), { channel: 'telegram' });

    // 外来回合激活后自动解析为 feishu
    foreign.port.activate('s-1', { channel: 'feishu', sessionId: 's-1', target: { chatId: 'oc_1', rootMessageId: 'om_1' } });
    assert.deepEqual(router.resolveOrigin(undefined, 's-1'), {
      channel: 'feishu',
      target: { chatId: 'oc_1', rootMessageId: 'om_1' },
    });

    // 显式 ACTIVE_TURN_ORIGIN_KEY 优先于外来回合票据（用于 Relay 内部回合防污染）
    setActiveTurnOrigin('s-1', { channel: 'telegram', target: { chatId: 42 } });
    assert.deepEqual(router.resolveOrigin(undefined, 's-1'), { channel: 'telegram', target: { chatId: 42 } });

    // 显式传入 origin 优先级最高
    const explicit = { channel: 'feishu' as const, target: { chatId: 'oc_task', rootMessageId: 'om_root' } };
    assert.deepEqual(router.resolveOrigin(explicit, 's-1'), explicit);

    const cardPayload: AcceptCardPayload = {
      taskId: 't-1', title: '修复测试', summary: '已完成', checks: ['npm run check'],
    };
    const fsCard = await router.deliverAcceptCard(explicit, cardPayload, 'fallback');
    assert.equal(fsCard?.messageId, 'feishu-card-1');

    // 不支持卡片的适配器自动回退 notifyText
    const tgCard = await router.deliverAcceptCard({ channel: 'telegram' }, cardPayload, 'tg fallback');
    assert.equal(tgCard?.messageId, 'telegram-msg-1');
    assert.equal(calls.at(-1)?.method, 'telegram:notifyText');
    assert.equal(calls.at(-1)?.args[1], 'tg fallback');

    const artifact = { path: '/tmp/a.txt', size: 12, sha256: 'abc', modifiedAt: '2026-01-01T00:00:00Z' };
    assert.equal((await router.deliverFile(explicit, artifact, 'cap')).messageId, 'feishu-file-1');
    const pub = {
      id: 'p1', goal_id: 'g1', run_id: 'r1', sha256: 'abc', size: 12, destination: 'reports',
      visibility: 'public' as const, object_key: 'k', url: 'https://example.test/r.html',
      upload_url: 'https://upload.example.test/r.html', state: 'verified' as const, error: null, verification_id: 'v1',
    };
    assert.equal((await router.deliverPage(explicit, pub, artifact, '标题')).messageId, 'feishu-page-1');
    assert.equal(router.formatBlockedHint(explicit, 't-1'), 'feishu:blocked:t-1');
    assert.equal((await router.sendUserInteraction(explicit, '确认？', { kind: 'approval' }))?.messageId, 'feishu-ui-1');
    // 无自定义 sendUserInteraction 时回退 notifyText
    assert.equal((await router.sendUserInteraction({ channel: 'telegram' }, '确认？'))?.messageId, 'telegram-msg-1');

    // 未注册渠道抛出 DeliveryNotSentError，绝不当作未知投递结果
    await assert.rejects(
      () => router.notifyText({ channel: 'local' }, 'hello'),
      (err: unknown) => err instanceof DeliveryNotSentError && err.code === 'channel_unavailable',
    );
  } finally {
    unregisterTg();
    unregisterFs();
    foreign.dispose();
    g[ACTIVE_TURN_ORIGIN_KEY] = prevOrigins;
  }
});

test('createTelegramChannelAdapter preserves aggregate/target scope, blocked hint and verified receipts', async () => {
  const g = globalThis as unknown as Record<symbol, any>;
  const prevOwner = g[RELAY_OWNER_KEY];
  const sentViews: Array<{ view: any; opts: any }> = [];
  const adapter = createTelegramChannelAdapter({
    agentDir: '/tmp/fake-agent',
    sendView: (async (view: any, opts: any) => {
      sentViews.push({ view, opts });
      return { ok: true, value: { target: { chatId: 42 }, messageIds: [9001] } };
    }) as any,
    sendDocument: async (_dir, artifact) => ({
      channel: 'telegram', target: '{"chatId":42}', messageId: '9002',
      fileName: 'report.pdf', sha256: artifact.sha256, fileSize: artifact.size,
    }),
    sendPage: async (_dir, pub, artifact) => ({
      channel: 'telegram', target: '{"chatId":42}', messageId: '9003',
      pageUrl: pub.url, publicationId: pub.id, verificationId: pub.verification_id!,
      fileName: 'report.html', sha256: artifact.sha256, fileSize: artifact.size,
    }),
  });
  try {
    g[RELAY_OWNER_KEY] = () => ({
      pid: process.pid, profile: 'default', sessionId: 's-1', generation: 'g', epoch: 1, target: { chatId: 42 }, idle: true,
    });
    assert.equal(adapter.isReady('s-1'), true);
    assert.equal(adapter.isReady('other'), false);

    const aggReceipt = await adapter.notifyText({ channel: 'telegram' }, '汇总通知');
    assert.equal(aggReceipt?.messageId, '9001');
    assert.deepEqual(sentViews[0]?.opts, { scope: { kind: 'aggregate' } });

    const targetedReceipt = await adapter.sendUserInteraction!(
      { channel: 'telegram', target: { chatId: 42, threadId: 7 } },
      '请确认',
      { replyMarkup: { inline_keyboard: [] } },
    );
    assert.equal(targetedReceipt?.messageId, '9001');
    assert.deepEqual(sentViews[1]?.opts, { scope: { kind: 'target', target: { chatId: 42, threadId: 7 } } });
    assert.deepEqual(sentViews[1]?.view.replyMarkup, { inline_keyboard: [] });

    const artifact = { path: '/tmp/report.pdf', size: 100, sha256: 'deadbeef', modifiedAt: '2026-01-01T00:00:00Z' };
    const docReceipt = await adapter.deliverFile({ channel: 'telegram' }, artifact, 'cap');
    assert.equal(docReceipt.channel, 'telegram');
    assert.equal(docReceipt.messageId, '9002');
    assert.equal(docReceipt.fileName, 'report.pdf');

    const pub = {
      id: 'p1', goal_id: 'g1', run_id: 'r1', sha256: 'deadbeef', size: 100, destination: 'reports',
      visibility: 'public' as const, object_key: 'k', url: 'https://reports.example/p.html',
      upload_url: 'https://upload.example/p.html', state: 'verified' as const, error: null, verification_id: 'v1',
    };
    const pageReceipt = await adapter.deliverPage({ channel: 'telegram' }, pub, artifact, '报告');
    assert.equal(pageReceipt.channel, 'telegram');
    assert.equal(pageReceipt.messageId, '9003');
    assert.equal(pageReceipt.pageUrl, 'https://reports.example/p.html');
    assert.match(adapter.formatBlockedHint({ channel: 'telegram' }, 't-9'), /\/reply t-9/);
  } finally {
    g[RELAY_OWNER_KEY] = prevOwner;
  }
});
