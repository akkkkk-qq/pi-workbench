import assert from 'node:assert/strict';
import test from 'node:test';
import { DELETE_APPROVAL_PROVIDER_KEY, DELETE_APPROVAL_PROVIDER_VERSION, DeleteApprovalStore } from '../src/delete-approval.ts';
import {
  createDeleteApprovalProvider,
  registerDeleteApproval,
  type DeleteApprovalProvider,
} from '../src/delete-approval-bridge.ts';
import { createDeleteApprovalTelegram } from '../src/delete-approval-telegram.ts';
import { ACTIVE_TURN_ORIGIN_KEY, FOREIGN_CHANNEL_KEY } from '../src/feishu/feishu-types.ts';

const sampleAsk = (overrides: Record<string, unknown> = {}) => ({
  command: 'rm -rf ./old-artifact',
  paths: ['./old-artifact'],
  cwd: 'D:/Game/work-pi/demo',
  toolCallId: 'tc-del-1',
  sessionId: 'sess-del-1',
  ...overrides,
});

test('无 Telegram 桥接时 registerDeleteApproval 仍独立注册多渠道 provider，彻底防无键盘 TUI 死锁', async () => {
  const errors: string[] = [];
  const dispose = await registerDeleteApproval({
    onError: (msg) => errors.push(msg),
    onLog: () => {},
  });
  try {
    const provider = (globalThis as Record<string, unknown>)[DELETE_APPROVAL_PROVIDER_KEY] as DeleteApprovalProvider | undefined;
    assert.ok(provider, '无 Telegram 时也必须注册 DELETE_APPROVAL_PROVIDER_KEY');
    assert.equal(provider.version, DELETE_APPROVAL_PROVIDER_VERSION);

    // 1. 模拟飞书活跃回合（经 FOREIGN_CHANNEL_KEY）-> fail-closed { handled: true, approved: false }
    const root = globalThis as unknown as Record<symbol, unknown>;
    const prevForeign = root[FOREIGN_CHANNEL_KEY];
    root[FOREIGN_CHANNEL_KEY] = {
      active: (sid?: string) => (sid === 'sess-del-1' ? { channel: 'feishu', sessionId: 'sess-del-1', target: { chatId: 'oc_1' } } : undefined),
    };
    try {
      assert.deepEqual(await provider.request(sampleAsk()), { handled: true, approved: false });
    } finally {
      if (prevForeign === undefined) delete root[FOREIGN_CHANNEL_KEY];
      else root[FOREIGN_CHANNEL_KEY] = prevForeign;
    }

    // 2. 模拟飞书来源（经 ACTIVE_TURN_ORIGIN_KEY）-> fail-closed
    const prevOrigin = root[ACTIVE_TURN_ORIGIN_KEY];
    root[ACTIVE_TURN_ORIGIN_KEY] = new Map([['sess-del-1', { channel: 'feishu', target: { chatId: 'oc_1' } }]]);
    try {
      assert.deepEqual(await provider.request(sampleAsk()), { handled: true, approved: false });
    } finally {
      if (prevOrigin === undefined) delete root[ACTIVE_TURN_ORIGIN_KEY];
      else root[ACTIVE_TURN_ORIGIN_KEY] = prevOrigin;
    }

    // 3. 本地交互 TUI 回合 -> 返回 { handled: false, approved: false } 交还本地确认框
    assert.deepEqual(await provider.request(sampleAsk()), { handled: false, approved: false });
  } finally {
    await dispose();
  }
  assert.equal((globalThis as Record<string, unknown>)[DELETE_APPROVAL_PROVIDER_KEY], undefined, 'dispose 后必须撤销全局 provider');
});

test('createDeleteApprovalProvider 按 Relay 内部 / 飞书 / Telegram / 本地 TUI 严格分流', async () => {
  const store = new DeleteApprovalStore({ timeoutMs: 30_000 });
  const approval = createDeleteApprovalTelegram({
    store,
    transport: {
      async send() {
        return { ok: true, handle: { chatId: 100, messageIds: [1], generation: 'g1' } };
      },
      async edit() {
        return { ok: true };
      },
    },
    callbackData: (a, p) => `section:1:${a}:${p}`,
  });

  let internal = false;
  let turnChannel: 'telegram' | 'feishu' | 'local' | undefined;
  let feishuHookCalls = 0;

  const provider = createDeleteApprovalProvider({
    approval,
    requester: () => 'Pi (test)',
    isInternalTurn: () => internal,
    getTurnChannel: () => turnChannel,
    feishuApproval: async (ask) => {
      feishuHookCalls += 1;
      if (ask.command.includes('throw')) throw new Error('feishu card failed');
      return { handled: true, approved: ask.command.includes('allow') };
    },
  });

  try {
    // 1. Relay 内部回合：即使处于 Telegram 活跃上下文也一律 fail-closed
    approval.observeActivity(
      { type: 'agent-start', activityId: 'a1', source: 'telegram', target: { chatId: 100 } },
      { kind: 'target', target: { chatId: 100 } },
    );
    internal = true;
    assert.deepEqual(await provider.request(sampleAsk()), { handled: true, approved: false });
    assert.equal(feishuHookCalls, 0);
    internal = false;

    // 2. 飞书回合：走预留的 feishuApproval 钩子，异常仍 fail-closed
    turnChannel = 'feishu';
    assert.deepEqual(await provider.request(sampleAsk({ command: 'rm -rf allow' })), { handled: true, approved: true });
    assert.deepEqual(await provider.request(sampleAsk({ command: 'rm -rf deny' })), { handled: true, approved: false });
    assert.deepEqual(await provider.request(sampleAsk({ command: 'rm -rf throw' })), { handled: true, approved: false });
    assert.equal(feishuHookCalls, 3);

    // 3. Telegram 回合：走原有 Telegram 审批按钮
    turnChannel = 'telegram';
    const pending = provider.request(sampleAsk({ toolCallId: 'tc-tg' }));
    const reqId = store.pending()[0]?.requestId;
    assert.ok(reqId);
    await approval.handleCallback({ action: 'a', payload: reqId, chatId: 100, messageId: 1, answerCallback: async () => {} });
    assert.deepEqual(await pending, { handled: true, approved: true });

    // 4. 本地 TUI 回合：交还本地终端确认
    turnChannel = 'local';
    approval.observeActivity({ type: 'agent-start', activityId: 'a2', source: 'local' }, { kind: 'instance' });
    assert.deepEqual(await provider.request(sampleAsk({ toolCallId: 'tc-local' })), { handled: false, approved: false });
  } finally {
    store.close();
  }
});
