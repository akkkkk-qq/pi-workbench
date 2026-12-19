import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DeliveryNotSentError, DeliveryOutcomeUnknownError } from '../src/delivery-contract.mjs';
import {
  FeishuChannelAdapter,
  FeishuClient,
  FeishuCardStream,
  buildAcceptCard,
  buildCardJson,
  encodeCardAction,
  parseCardAction,
  readFeishuStatus,
  readFeishuWorkbenchPolicy,
  redactFeishuConfigForLog,
  resolveFeishuConfig,
  splitMarkdownChunks,
} from '../src/feishu/index.ts';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

test('feishu-config 默认关闭、只读加载本机凭据且日志/状态绝不泄密', () => {
  const root = mkdtempSync(join(tmpdir(), 'feishu-cfg-'));
  try {
    const wbPath = join(root, 'workbench.json');
    const agentDir = join(root, 'agent');
    mkdirSync(join(agentDir, 'feishu-agent'), { recursive: true });

    // 未配置时默认 off
    assert.equal(readFeishuWorkbenchPolicy(wbPath, {}).mode, 'off');

    writeFileSync(wbPath, JSON.stringify({
      feishu: {
        mode: 'embedded',
        threadMode: 'topic-group',
        ownerOpenId: 'ou_owner_from_wb',
        topicGroupChatId: 'oc_topic_group',
      },
    }));
    writeFileSync(join(agentDir, 'feishu-agent', 'config.json'), JSON.stringify({
      app_id: 'cli_test_app',
      app_secret: 'super_secret_should_never_leak',
      encrypt_key: 'enc_secret_xyz',
      verification_token: 'ver_secret_xyz',
      owner_open_id: 'ou_fallback',
      allowed_chat_ids: ['oc_private_1'],
      pairing_code: 'pair1234',
    }));

    const resolved = resolveFeishuConfig({ workbenchConfigPath: wbPath, agentDir, env: {} });
    assert.equal(resolved.policy.mode, 'embedded');
    assert.equal(resolved.policy.threadMode, 'topic-group');
    assert.equal(resolved.configured, true);
    assert.equal(resolved.ownerOpenId, 'ou_owner_from_wb');
    assert.equal(resolved.topicGroupChatId, 'oc_topic_group');

    const redacted = JSON.stringify(redactFeishuConfigForLog(resolved));
    assert.ok(!redacted.includes('super_secret_should_never_leak'));
    assert.ok(!redacted.includes('enc_secret_xyz'));
    assert.ok(!redacted.includes('ver_secret_xyz'));
    assert.ok(!redacted.includes('oc_topic_group'));
    assert.ok(!redacted.includes('ou_owner_from_wb'));

    const status = readFeishuStatus({ workbenchConfigPath: wbPath, agentDir, env: {} });
    assert.equal(status.mode, 'embedded');
    assert.equal(status.configured, true);
    assert.equal(status.hasOwnerOpenId, true);
    assert.ok(!JSON.stringify(status).includes('super_secret_should_never_leak'));

    // 非法 mode 明确拒绝
    writeFileSync(wbPath, JSON.stringify({ feishu: { mode: 'invalid' } }));
    assert.throws(() => readFeishuWorkbenchPolicy(wbPath, {}), /feishu\.mode/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('FeishuClient 严格遵守 delivery-contract 语义：缺凭据/缺 chatId 抛 NotSent，超时/非200/缺 message_id 抛 Unknown 且不重发', async () => {
  // 1. 缺凭据 -> DeliveryNotSentError
  const unconfigured = new FeishuClient({ appId: '', appSecret: '' });
  await assert.rejects(
    () => unconfigured.sendMessage('oc_1', 'text', JSON.stringify({ text: 'hi' })),
    (err: unknown) => err instanceof DeliveryNotSentError,
  );

  // 2. 缺 chatId -> DeliveryNotSentError（甚至不拉 token）
  let fetchCalls = 0;
  const noChatClient = new FeishuClient({
    appId: 'cli_a',
    appSecret: 'sec_a',
    fetchImpl: async () => {
      fetchCalls += 1;
      return jsonResponse({ code: 0, tenant_access_token: 'tok_1', expire: 7200 });
    },
  });
  await assert.rejects(
    () => noChatClient.sendMessage('', 'text', JSON.stringify({ text: 'hi' })),
    (err: unknown) => err instanceof DeliveryNotSentError,
  );
  assert.equal(fetchCalls, 0);

  // 3. token 接口失败 -> DeliveryNotSentError
  const badTokenClient = new FeishuClient({
    appId: 'cli_a',
    appSecret: 'sec_a',
    fetchImpl: async () => jsonResponse({ code: 99991663, msg: 'invalid app' }, 400),
  });
  await assert.rejects(
    () => badTokenClient.sendMessage('oc_1', 'text', JSON.stringify({ text: 'hi' })),
    (err: unknown) => err instanceof DeliveryNotSentError,
  );

  // 4. HTTP 已发出但超时/网络异常 -> DeliveryOutcomeUnknownError，严禁重发
  let sendAttempts = 0;
  const timeoutClient = new FeishuClient({
    appId: 'cli_a',
    appSecret: 'sec_a',
    fetchImpl: async (url) => {
      if (String(url).includes('tenant_access_token')) {
        return jsonResponse({ code: 0, tenant_access_token: 'tok_1', expire: 7200 });
      }
      sendAttempts += 1;
      throw new Error('socket hang up');
    },
  });
  await assert.rejects(
    () => timeoutClient.sendMessage('oc_1', 'text', JSON.stringify({ text: 'hi' })),
    (err: unknown) => err instanceof DeliveryOutcomeUnknownError,
  );
  assert.equal(sendAttempts, 1, '结果未知绝不能自动重发');

  // 5. HTTP 500 或缺 data.message_id 或 code !== 0 -> DeliveryOutcomeUnknownError
  for (const response of [
    jsonResponse({ code: 0, data: { message_id: 'om_bad_status' } }, 502),
    jsonResponse({ code: 0, data: {} }, 200),
    jsonResponse({ code: 230001, msg: 'rate limited' }, 200),
  ]) {
    const c = new FeishuClient({
      appId: 'cli_a',
      appSecret: 'sec_a',
      fetchImpl: async (url) =>
        String(url).includes('tenant_access_token')
          ? jsonResponse({ code: 0, tenant_access_token: 'tok_1', expire: 7200 })
          : response.clone(),
    });
    await assert.rejects(
      () => c.sendMessage('oc_1', 'text', JSON.stringify({ text: 'hi' })),
      (err: unknown) => err instanceof DeliveryOutcomeUnknownError,
    );
  }

  // 6. 仅 HTTP 200 + code === 0 + 非空 data.message_id 返回真实回执，且复用了 token 缓存
  let now = 1_000_000;
  let tokenFetches = 0;
  const okClient = new FeishuClient({
    appId: 'cli_a',
    appSecret: 'sec_a',
    now: () => now,
    fetchImpl: async (url) => {
      if (String(url).includes('tenant_access_token')) {
        tokenFetches += 1;
        return jsonResponse({ code: 0, tenant_access_token: `tok_${tokenFetches}`, expire: 300 });
      }
      return jsonResponse({ code: 0, data: { message_id: 'om_real_123', chat_id: 'oc_1' } }, 200);
    },
  });
  const r1 = await okClient.sendMessage('oc_1', 'text', JSON.stringify({ text: 'first' }));
  const r2 = await okClient.sendMessage('oc_1', 'text', JSON.stringify({ text: 'second' }));
  assert.equal(r1.messageId, 'om_real_123');
  assert.equal(r2.messageId, 'om_real_123');
  assert.equal(tokenFetches, 1, '有效期内应复用 tenant_access_token');
  now += 250_000; // 距过期不足 60s，应刷新
  await okClient.sendMessage('oc_1', 'text', JSON.stringify({ text: 'third' }));
  assert.equal(tokenFetches, 2);
});

test('FeishuClient 遇到 230071 自动降级到 topicGroupChatId 或普通引用回复', async () => {
  // 场景 A：已配置 topicGroupChatId -> 自动降级发送到专属话题群
  const callsA: Array<{ url: string; body: any }> = [];
  const clientA = new FeishuClient({
    appId: 'cli_a',
    appSecret: 'sec_a',
    topicGroupChatId: 'oc_topic_group_99',
    fetchImpl: async (url, init) => {
      const u = String(url);
      if (u.includes('tenant_access_token')) {
        return jsonResponse({ code: 0, tenant_access_token: 'tok_a', expire: 7200 });
      }
      const parsed = init?.body ? JSON.parse(String(init.body)) : {};
      callsA.push({ url: u, body: parsed });
      if (u.includes('/reply') && parsed.reply_in_thread === true) {
        return jsonResponse({ code: 230071, msg: 'not support reply in thread' }, 400);
      }
      return jsonResponse({ code: 0, data: { message_id: 'om_topic_fallback', chat_id: 'oc_topic_group_99' } }, 200);
    },
  });

  const receiptA = await clientA.replyMessage('om_root_1', 'text', JSON.stringify({ text: 'hello' }), { chatId: 'oc_p2p_1' });
  assert.equal(receiptA.messageId, 'om_topic_fallback');
  assert.equal(receiptA.fallbackUsed, 'topic-group');
  assert.equal(callsA.length, 2);
  assert.equal(callsA[1]!.body.receive_id, 'oc_topic_group_99');
  assert.ok(clientA.threadUnsupportedChats.has('oc_p2p_1'));

  // 场景 B：未配置 topicGroupChatId -> 自动降级普通引用回复（不带 reply_in_thread）
  const callsB: Array<{ url: string; body: any }> = [];
  const clientB = new FeishuClient({
    appId: 'cli_a',
    appSecret: 'sec_a',
    fetchImpl: async (url, init) => {
      const u = String(url);
      if (u.includes('tenant_access_token')) {
        return jsonResponse({ code: 0, tenant_access_token: 'tok_b', expire: 7200 });
      }
      const parsed = init?.body ? JSON.parse(String(init.body)) : {};
      callsB.push({ url: u, body: parsed });
      if (parsed.reply_in_thread === true) {
        return jsonResponse({ code: 230071, msg: 'not support reply in thread' }, 400);
      }
      return jsonResponse({ code: 0, data: { message_id: 'om_plain_reply' } }, 200);
    },
  });
  const receiptB = await clientB.replyMessage('om_root_2', 'text', JSON.stringify({ text: 'hi' }), { chatId: 'oc_p2p_2' });
  assert.equal(receiptB.messageId, 'om_plain_reply');
  assert.equal(receiptB.fallbackUsed, 'reply');
  assert.equal(callsB.length, 2);
  assert.equal(callsB[1]!.body.reply_in_thread, undefined);
});

test('FeishuCardStream 支持 CardKit 流式单调 sequence 更新及无权限自动降级 PATCH', async () => {
  // 1. CardKit 正常流式 + 定稿（先 stream content -> patch settings 关 streaming_mode -> full update）
  const requests: Array<{ method: string; url: string; body: any }> = [];
  const ckClient = new FeishuClient({
    appId: 'cli_a',
    appSecret: 'sec_a',
    fetchImpl: async (url, init) => {
      const u = String(url);
      if (u.includes('tenant_access_token')) {
        return jsonResponse({ code: 0, tenant_access_token: 'tok_ck', expire: 7200 });
      }
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      requests.push({ method: String(init?.method ?? 'GET'), url: u, body });
      if (u.endsWith('/cardkit/v1/cards')) {
        return jsonResponse({ code: 0, data: { card_id: 'card_001' } });
      }
      if (u.includes('/im/v1/messages/')) {
        return jsonResponse({ code: 0, data: { message_id: 'om_card_1' } });
      }
      return jsonResponse({ code: 0, data: {} });
    },
  });

  const stream = new FeishuCardStream({
    client: ckClient,
    target: { chatId: 'oc_1', rootMessageId: 'om_user_1' },
    cardkitThrottleMs: 1,
  });
  assert.equal(await stream.ensureStarted(), 'cardkit');
  stream.onToolStart({ toolCallId: 'tc-1', name: 'read', detail: 'README.md' });
  stream.onToolEnd({ toolCallId: 'tc-1', name: 'read', isError: false });
  stream.onTextDelta('第一段正文');
  await stream.finalize({ status: 'done', text: '最终完整答复' });

  const seqs = requests.filter((r) => typeof r.body?.sequence === 'number').map((r) => r.body.sequence as number);
  assert.ok(seqs.length >= 3);
  for (let i = 1; i < seqs.length; i += 1) {
    assert.ok(seqs[i]! > seqs[i - 1]!, `sequence 必须严格递增: ${JSON.stringify(seqs)}`);
  }
  const settingsReq = requests.find((r) => r.url.includes('/settings'));
  assert.ok(settingsReq && JSON.parse(settingsReq.body.settings).config.streaming_mode === false);

  // 2. 缺 cardkit:card:write（99991672）自动降级为 PATCH 模式
  const patchCalls: string[] = [];
  const patchClient = new FeishuClient({
    appId: 'cli_a',
    appSecret: 'sec_a',
    fetchImpl: async (url, init) => {
      const u = String(url);
      if (u.includes('tenant_access_token')) {
        return jsonResponse({ code: 0, tenant_access_token: 'tok_p', expire: 7200 });
      }
      patchCalls.push(`${init?.method ?? 'GET'} ${u}`);
      if (u.endsWith('/cardkit/v1/cards')) {
        return jsonResponse({ code: 99991672, msg: 'no cardkit:card:write permission' }, 403);
      }
      if (u.includes('/reply')) {
        return jsonResponse({ code: 0, data: { message_id: 'om_patch_1' } });
      }
      return jsonResponse({ code: 0, data: {} });
    },
  });
  const patchStream = new FeishuCardStream({
    client: patchClient,
    target: { chatId: 'oc_1', rootMessageId: 'om_user_2' },
    patchThrottleMs: 1,
  });
  assert.equal(await patchStream.ensureStarted(), 'patch');
  assert.equal(patchClient.effectiveCardMode(), 'patch');
  await patchStream.finalize({ status: 'done', text: 'PATCH 模式定稿' });
  assert.ok(patchCalls.some((c) => c.startsWith('PATCH ') && c.includes('om_patch_1')));
});

test('FeishuChannelAdapter 验收卡/文件/页面核验投递、敏感文件拦截与按钮载荷解析', async () => {
  const root = mkdtempSync(join(tmpdir(), 'feishu-adapter-'));
  try {
    const filePath = join(root, 'report.txt');
    const content = Buffer.from('verified deliverable content', 'utf8');
    writeFileSync(filePath, content);
    const sha256 = createHash('sha256').update(content).digest('hex');

    const secretPath = join(root, 'auth.json');
    const secretContent = Buffer.from('{"token":"x"}', 'utf8');
    writeFileSync(secretPath, secretContent);
    const secretSha = createHash('sha256').update(secretContent).digest('hex');

    const htmlPath = join(root, 'page.html');
    const htmlContent = Buffer.from('<html><body>verified page</body></html>', 'utf8');
    writeFileSync(htmlPath, htmlContent);
    const htmlSha = createHash('sha256').update(htmlContent).digest('hex');

    const sentPayloads: Array<{ url: string; body?: any }> = [];
    const client = new FeishuClient({
      appId: 'cli_a',
      appSecret: 'sec_a',
      fetchImpl: async (url, init) => {
        const u = String(url);
        if (u.includes('tenant_access_token')) {
          return jsonResponse({ code: 0, tenant_access_token: 'tok_adp', expire: 7200 });
        }
        if (u.endsWith('/im/v1/files')) {
          sentPayloads.push({ url: u });
          return jsonResponse({ code: 0, data: { file_key: 'file_v3_001' } });
        }
        const parsed = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
        sentPayloads.push({ url: u, body: parsed });
        return jsonResponse({ code: 0, data: { message_id: `om_msg_${sentPayloads.length}`, chat_id: 'oc_task_chat' } });
      },
    });

    const adapter = new FeishuChannelAdapter({ client, isConnected: () => true });
    const origin = { channel: 'feishu' as const, target: { chatId: 'oc_task_chat', rootMessageId: 'om_thread_root' } };

    // 1. 绿色验收交付卡
    const acceptReceipt = await adapter.deliverAcceptCard(
      origin,
      {
        taskId: 't-1234',
        title: '修复登录页',
        summary: '已修复空指针并补齐单测',
        checks: ['运行 npm test 全部通过', '核对 diff 无多余改动'],
        worker: 'claude-1',
        artifactName: 'report.txt',
      },
      'fallback',
    );
    assert.equal(acceptReceipt.channel, 'feishu');
    assert.ok(acceptReceipt.messageId.startsWith('om_msg_'));
    const cardSent = JSON.parse(sentPayloads[0]!.body.content);
    assert.equal(cardSent.header.template, 'green');
    assert.match(JSON.stringify(cardSent), /修复登录页/);
    assert.match(sentPayloads[0]!.url, /om_thread_root\/reply/);

    // 2. 敏感文件强制拦截（DeliveryNotSentError，且不触发上传）
    await assert.rejects(
      () => adapter.deliverFile(origin, { path: secretPath, sha256: secretSha, size: secretContent.length, modifiedAt: new Date().toISOString() }, 'secret'),
      (err: unknown) => err instanceof DeliveryNotSentError,
    );

    // 3. 正常已验收文件上传并回发到原话题
    const fileReceipt = await adapter.deliverFile(
      origin,
      { path: filePath, sha256, size: content.length, modifiedAt: new Date().toISOString() },
      'done',
    );
    assert.equal(fileReceipt.fileName, 'report.txt');
    assert.equal(fileReceipt.sha256, sha256);
    assert.ok(sentPayloads.some((p) => p.url.endsWith('/im/v1/files')));

    // 4. 页面核验与投递
    const pageReceipt = await adapter.deliverPage(
      origin,
      {
        id: 'pub-1',
        goal_id: 't-1234',
        run_id: 'r-1',
        sha256: htmlSha,
        size: htmlContent.length,
        destination: 'reports',
        visibility: 'public',
        object_key: 'simple/t-1234/page.html',
        url: 'https://reports.example.test/page.html',
        upload_url: 'https://upload.example.test/page.html',
        state: 'verified',
        error: null,
        verification_id: 'ver-1',
      },
      { path: htmlPath, sha256: htmlSha, size: htmlContent.length, modifiedAt: new Date().toISOString() },
      '验收报告',
    );
    assert.equal(pageReceipt.pageUrl, 'https://reports.example.test/page.html');
    assert.equal(pageReceipt.verificationId, 'ver-1');

    // 5. 阻塞提示不含 Telegram 命令
    const hint = adapter.formatBlockedHint(origin, 't-1234');
    assert.ok(!hint.includes('/reply'));
    assert.ok(!hint.includes('/keys'));

    // 6. 卡片按钮载荷编解码与长 Markdown 跨卡代码块围栏闭合
    const encoded = encodeCardAction({ v: 1, ns: 'sd', action: 'cancel', id: 't-1234' });
    assert.deepEqual(parseCardAction(encoded), { v: 1, ns: 'sd', action: 'cancel', id: 't-1234' });
    assert.equal(parseCardAction({ v: 2, ns: 'sd', action: 'cancel', id: 't-1' }), undefined);
    assert.equal(parseCardAction({ v: 1, ns: 'evil', action: 'x', id: 't-1' }), undefined);

    const longCode = `\`\`\`ts\n${'const x = 1234567890;\n'.repeat(60)}\`\`\``;
    const chunks = splitMarkdownChunks(longCode, 300);
    assert.ok(chunks.length > 1);
    for (const chunk of chunks) {
      assert.ok(chunk.includes('```ts') && chunk.endsWith('```'));
    }

    const cardDoc = buildCardJson({ title: '测试', status: 'info', markdown: 'ok', footer: 'note' });
    const divEl = cardDoc.body.elements.find((e) => e.tag === 'div') as any;
    assert.equal(divEl.text.text_size, 'notation');
    assert.equal(divEl.text_size, undefined, '避免飞书 200621：text_size 必须位于 div.text 内');

    const acceptDoc = buildAcceptCard({ taskId: 't-1', title: 'T', summary: 'S', checks: ['c1'] });
    assert.equal(acceptDoc.header.template, 'green');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
