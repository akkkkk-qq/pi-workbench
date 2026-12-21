import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import {
  ACTIVE_TURN_ORIGIN_KEY,
  BRIDGE_SILENCE_KEY,
  CONTROL_PORT_KEY,
  createLarkWsFactory,
  FeishuBridge,
  FeishuClient,
  RELAY_AUTHORITIES_KEY,
  type FeishuCardTriggerEvent,
  type FeishuInboundEvent,
  type FeishuWsFactory,
  type FeishuWsHandlers,
  type ForeignChannelPort,
  type RelayChannelAuthority,
  type ResolvedFeishuConfig,
} from '../src/feishu/index.ts';
import {
  allLoadedBridgesSilent,
  currentRelayAuthority,
  getActiveTurnOrigin,
  installForeignChannelPort,
} from '../src/internal-control.ts';
import { PiControl } from '../src/pi-control.ts';
import {
  CONTROL_DIR_ENV,
  INSTANCE_ID_ENV,
  ensureControlLayout,
  opFilePath,
  readOp,
  readRecentOps,
  writeJsonAtomic,
  writeSupervisorRecord,
} from '../src/pi-control-files.mjs';
import { SimpleDispatchStore } from '../src/simple-dispatch-store.ts';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeConfig(overrides: Partial<ResolvedFeishuConfig> = {}): ResolvedFeishuConfig {
  return {
    policy: {
      mode: 'embedded',
      threadMode: 'auto',
      defaultNotifyChannel: 'telegram',
      cardMode: 'patch',
      platform: 'feishu',
      openBaseUrl: 'https://open.feishu.cn',
    },
    credentials: {
      configPath: 'memory://feishu.json',
      exists: true,
      appId: 'cli_test',
      appSecret: 'sec_test',
      encryptKey: '',
      verificationToken: '',
      ownerOpenId: 'ou_owner_1',
      allowedOpenIds: ['ou_owner_1'],
      allowedChatIds: [],
      topicGroupChatId: '',
      pairingCode: 'pair_secret_1',
      replyMaxChars: 16000,
    },
    configured: true,
    openBaseUrl: 'https://open.feishu.cn',
    ownerOpenId: 'ou_owner_1',
    allowedOpenIds: ['ou_owner_1'],
    allowedChatIds: [],
    topicGroupChatId: '',
    ...overrides,
  };
}

function createBridgeHarness(options: {
  config?: ResolvedFeishuConfig;
  store?: SimpleDispatchStore;
  wsFactory?: FeishuWsFactory;
  onLog?: (message: string) => void;
  onSendUserMessage?: (content: unknown, helpers: { emit: (event: string, payload: any) => any; port: ForeignChannelPort; sessionId: string }) => Promise<void> | void;
  submitPiControl?: (
    kind: 'new' | 'restart',
    origin: any,
    sendReply: (text: string) => Promise<void>,
  ) => Promise<{ ok: boolean; text?: string } | void>;
  handleCardAction?: (payload: any, ctx: any) => Promise<any>;
  isOtherChannelBusy?: () => boolean;
  fetchImpl?: typeof fetch;
  sessionFile?: string;
  sessionDir?: string;
  onShutdown?: () => void;
} = {}) {
  const root = mkdtempSync(join(tmpdir(), 'feishu-bridge-'));
  const foreign = installForeignChannelPort();
  const sentHttp: Array<{ method: string; url: string; body: any }> = [];
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const dispatchedContents: unknown[] = [];
  const setModels: any[] = [];
  let abortedCount = 0;
  let preemptCalls = 0;
  let wsHandlers: FeishuWsHandlers | undefined;
  let wsConnected = true;

  const sessionId = 'sess-main-1';
  const sessionCtx = {
    mode: 'tui',
    isIdle: () => true,
    hasPendingMessages: () => false,
    abort: () => { abortedCount += 1; },
    shutdown: () => { options.onShutdown?.(); },
    model: { provider: 'openai', id: 'gpt-5.4' },
    thinkingLevel: 'medium',
    scopedModels: [
      { model: { provider: 'openai', id: 'gpt-5.4' }, thinkingLevel: 'medium' },
      { model: { provider: 'anthropic', id: 'claude-sonnet-4-6' }, thinkingLevel: 'high' },
    ],
    modelRegistry: { getAvailable: () => [] },
    sessionManager: {
      getSessionId: () => sessionId,
      getSessionFile: () => options.sessionFile ?? '',
      getSessionDir: () => options.sessionDir ?? root,
      getLeafId: () => 'leaf-1',
    },
  } as unknown as ExtensionContext;

  const emit = (eventName: string, payload: any) => {
    let lastResult: any;
    for (const fn of handlers.get(eventName) ?? []) {
      const r = fn(payload, sessionCtx);
      if (r !== undefined) lastResult = r;
    }
    return lastResult;
  };

  const pi = {
    on(event: string, handler: (e: any, ctx: any) => any) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {
        const arr = handlers.get(event);
        if (!arr) return;
        const idx = arr.indexOf(handler);
        if (idx >= 0) arr.splice(idx, 1);
      };
    },
    sendUserMessage(content: unknown) {
      dispatchedContents.push(content);
      if (options.onSendUserMessage) {
        void Promise.resolve(options.onSendUserMessage(content, { emit, port: foreign.port, sessionId }));
      } else {
        queueMicrotask(() => {
          const ticket = foreign.port.take(content as object);
          if (!ticket) return;
          foreign.port.activate(sessionId, ticket);
          emit('message_start', { message: { role: 'assistant' } });
          emit('message_update', { assistantMessageEvent: { type: 'text_delta', delta: '主 Pi 回复内容' } });
          emit('message_end', { message: { role: 'assistant', content: [{ type: 'text', text: '主 Pi 回复内容' }] } });
          emit('agent_settled', { type: 'agent_settled', aborted: false });
          foreign.port.finish(sessionId, ticket);
        });
      }
    },
    async setModel(model: any) {
      setModels.push(model);
      (sessionCtx as any).model = model;
      return true;
    },
    getThinkingLevel() {
      return 'medium';
    },
  } as unknown as ExtensionAPI;

  const client = new FeishuClient({
    appId: 'cli_test',
    appSecret: 'sec_test',
    cardMode: 'patch',
    fetchImpl: options.fetchImpl ?? (async (url, init) => {
      const u = String(url);
      if (u.includes('tenant_access_token')) {
        return jsonResponse({ code: 0, tenant_access_token: 'tok_bridge', expire: 7200 });
      }
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      sentHttp.push({ method: String(init?.method ?? 'GET'), url: u, body });
      return jsonResponse({ code: 0, data: { message_id: `om_out_${sentHttp.length}`, chat_id: 'oc_chat_1' } });
    }),
  });

  const bridge = new FeishuBridge({
    pi,
    config: options.config ?? makeConfig(),
    client,
    inboxDir: join(root, 'inbox'),
    wsFactory: options.wsFactory ?? (() => ({
      isConnected: () => wsConnected,
      async start(h) {
        wsHandlers = h;
        h.onConnectionChange(wsConnected);
      },
      close() {
        wsConnected = false;
      },
    })),
    findTaskByOriginRoot: options.store ? (ch, r) => options.store!.findByOriginRoot(ch, r) : undefined,
    formatWorkOverview: () => '当前活跃：t-001 修复测试',
    submitPiControl: options.submitPiControl,
    handleCardAction: options.handleCardAction,
    getPreemptForUserInput: () => () => { preemptCalls += 1; },
    isOtherChannelBusy: options.isOtherChannelBusy,
    onLog: options.onLog,
    queuePollMs: 10,
  });

  return {
    root,
    bridge,
    foreign,
    sessionCtx,
    sessionId,
    sentHttp,
    dispatchedContents,
    setModels,
    emit,
    getAbortedCount: () => abortedCount,
    getPreemptCalls: () => preemptCalls,
    setWsConnected: (v: boolean) => {
      wsConnected = v;
      wsHandlers?.onConnectionChange(v);
    },
    triggerInbound: (ev: FeishuInboundEvent) => wsHandlers!.onMessage(ev),
    triggerCardAction: (ev: FeishuCardTriggerEvent) => wsHandlers!.onCardAction(ev),
    async cleanup() {
      await bridge.dispose();
      foreign.dispose();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test('飞书长连接按 SDK 生命周期确认握手、断线与重连，关闭时停止 SDK 并忽略迟到回调', async () => {
  let callbacks!: {
    onReady: () => void;
    onReconnecting: () => void;
    onReconnected: () => void;
    onError: (error: unknown) => void;
  };
  let sdkState = 'connecting';
  let inReadyCallback = false;
  const rawSocket = Object.assign(new EventEmitter(), { readyState: 0 });
  const closeCalls: Array<{ force: boolean }> = [];
  const logs: string[] = [];
  const config = makeConfig();
  const handle = createLarkWsFactory(undefined, async () => ({
    Domain: { Feishu: config.openBaseUrl },
    EventDispatcher: class { register() { return this; } },
    WSClient: class {
      readonly wsConfig = { getWSInstance: () => rawSocket };
      constructor(options: typeof callbacks) { callbacks = options; }
      async start() {}
      getConnectionStatus() {
        assert.equal(inReadyCallback, false, 'SDK 在就绪回调返回后才更新连接状态');
        return { state: sdkState };
      }
      close(options: { force: boolean }) {
        rawSocket.emit('error', new Error('关闭握手中的套接字'));
        closeCalls.push(options);
      }
    },
  }))(config);
  const h = createBridgeHarness({ config, wsFactory: () => handle, onLog: (message) => logs.push(message) });
  const expectConnection = (connected: boolean) => {
    assert.equal(handle.isConnected(), connected);
    assert.equal(h.bridge.isConnected, connected);
    assert.equal(h.bridge.healthSnapshot().transport, connected ? 'connected' : 'disconnected');
    assert.equal(h.bridge.healthSnapshot().ownership, connected ? 'held' : 'absent');
    assert.equal(h.bridge.relayAuthority()?.sessionId, connected ? h.sessionId : undefined);
  };
  const expectReady = (notify: () => void) => {
    inReadyCallback = true;
    notify();
    inReadyCallback = false;
    sdkState = 'connected';
    expectConnection(true);
  };

  try {
    h.bridge.attachSession(h.sessionCtx);
    await h.bridge.start();
    expectConnection(false);

    expectReady(callbacks.onReady);
    const firstEpoch = h.bridge.relayAuthority()?.epoch;
    assert.ok(typeof firstEpoch === 'number');
    callbacks.onReady();
    assert.equal(h.bridge.relayAuthority()?.epoch, firstEpoch);

    // 底层状态已变化、断线回调还未到达时，健康快照和 Relay 权威也应反映断线。
    sdkState = 'reconnecting';
    expectConnection(false);
    callbacks.onReconnecting();
    callbacks.onReconnecting();
    expectConnection(false);

    expectReady(callbacks.onReconnected);
    assert.equal(h.bridge.relayAuthority()?.epoch, firstEpoch + 2);
    callbacks.onError(new Error('连接失败'));
    expectConnection(false);

    sdkState = 'connecting';
    expectReady(callbacks.onReady);
    sdkState = 'connecting';
    await handle.close();
    assert.deepEqual(closeCalls, [{ force: true }]);
    sdkState = 'connected';
    callbacks.onReady();
    callbacks.onReconnected();
    expectConnection(false);
    assert.deepEqual(logs.filter((message) => message.includes('connection=')), [
      '[feishu-bridge] connection=connected',
      '[feishu-bridge] connection=disconnected',
      '[feishu-bridge] connection=connected',
      '[feishu-bridge] connection=disconnected',
      '[feishu-bridge] connection=connected',
      '[feishu-bridge] connection=disconnected',
    ]);
  } finally {
    await h.cleanup();
  }
});

test('FeishuBridge 关闭后忽略迟到的连接回调和启动结果', async () => {
  let notify!: FeishuWsHandlers['onConnectionChange'];
  let finishStart!: () => void;
  const startPending = new Promise<void>((resolve) => { finishStart = resolve; });
  let statusReads = 0;
  const logs: string[] = [];
  const h = createBridgeHarness({
    wsFactory: () => ({
      start(handlers) {
        notify = handlers.onConnectionChange;
        return startPending;
      },
      close() {},
      isConnected() {
        statusReads += 1;
        return true;
      },
    }),
    onLog: (message) => logs.push(message),
  });

  try {
    h.bridge.attachSession(h.sessionCtx);
    const starting = h.bridge.start();
    await h.bridge.dispose();
    notify(true);
    finishStart();
    await starting;

    assert.equal(h.bridge.isConnected, false);
    assert.equal(h.bridge.healthSnapshot().ownership, 'absent');
    assert.equal(h.bridge.relayAuthority(), undefined);
    assert.equal(statusReads, 0);
    assert.deepEqual(logs, []);
  } finally {
    await h.cleanup();
  }
});

test('FeishuBridge 注册静默与 Relay 权威、单用户鉴权与首次 /pair 绑定', async () => {
  const cfg = makeConfig({
    ownerOpenId: '',
    allowedOpenIds: [],
    allowedChatIds: [],
  });
  const h = createBridgeHarness({ config: cfg });
  try {
    h.bridge.attachSession(h.sessionCtx);
    await h.bridge.start();

    // 1. BRIDGE_SILENCE_KEY 已登记 silent: true（普通对象结构，兼容 pi-telegram 展开重载）
    const bridges = (globalThis as unknown as Record<symbol, Record<string, { loaded: boolean; silent: boolean }>>)[BRIDGE_SILENCE_KEY];
    assert.ok(bridges && typeof bridges === 'object' && !(bridges instanceof Map));
    assert.deepEqual(bridges.feishu, { loaded: true, silent: true });
    assert.equal(allLoadedBridgesSilent(), true);

    // 2. RELAY_AUTHORITIES_KEY 已登记 feishu 权威，断线后自动变为 undefined
    const authorities = (globalThis as unknown as Record<symbol, Map<string, () => RelayChannelAuthority | undefined>>)[RELAY_AUTHORITIES_KEY];
    const auth = currentRelayAuthority('feishu');
    assert.equal(auth?.channel, 'feishu');
    assert.equal(auth?.sessionId, h.sessionId);
    assert.equal(auth?.idle, true);
    assert.equal(authorities?.get('feishu')?.()?.channel, 'feishu');
    assert.equal(h.bridge.healthSnapshot().ownership, 'held');

    h.setWsConnected(false);
    assert.equal(authorities?.get('feishu')?.(), undefined);
    assert.equal(h.bridge.healthSnapshot().ownership, 'absent');
    assert.equal(h.bridge.healthSnapshot().transport, 'disconnected');
    h.setWsConnected(true);

    // 3. 未绑定用户被显式拒绝，不派发给 Pi
    await h.triggerInbound({
      sender: { sender_id: { open_id: 'ou_stranger' } },
      message: { message_id: 'om_1', chat_id: 'oc_1', message_type: 'text', content: JSON.stringify({ text: '帮我删文件' }) },
    });
    assert.equal(h.dispatchedContents.length, 0);
    assert.ok(h.sentHttp.some((r) => JSON.stringify(r.body).includes('未授权访问')));

    // 4. 首次 /pair 绑定成功后仅放行该用户，其他用户依然被拒
    await h.triggerInbound({
      sender: { sender_id: { open_id: 'ou_real_owner' } },
      message: { message_id: 'om_2', chat_id: 'oc_1', message_type: 'text', content: JSON.stringify({ text: '/pair pair_secret_1' }) },
    });
    assert.ok(h.sentHttp.some((r) => JSON.stringify(r.body).includes('配对成功')));

    await h.triggerInbound({
      sender: { sender_id: { open_id: 'ou_other' } },
      message: { message_id: 'om_3', chat_id: 'oc_1', message_type: 'text', content: JSON.stringify({ text: '/work' }) },
    });
    assert.ok(!h.sentHttp.some((r) => JSON.stringify(r.body).includes('t-001')));

    await h.triggerInbound({
      sender: { sender_id: { open_id: 'ou_real_owner' } },
      message: { message_id: 'om_4', chat_id: 'oc_1', message_type: 'text', content: JSON.stringify({ text: '/work' }) },
    });
    assert.ok(h.sentHttp.some((r) => JSON.stringify(r.body).includes('t-001 修复测试')));
  } finally {
    await h.cleanup();
  }
});

test('FeishuBridge 5 个斜杠命令（/work /abort /new /restart /model）行为正确', async () => {
  const controlCalls: Array<{ kind: string; origin: any }> = [];
  const h = createBridgeHarness({
    submitPiControl: async (kind, origin, sendReply) => {
      controlCalls.push({ kind, origin });
      await sendReply(`已受理 ${kind}`);
      return { ok: true, text: `已受理 ${kind}` };
    },
  });
  try {
    h.bridge.attachSession(h.sessionCtx);
    await h.bridge.start();

    const sendCmd = async (id: string, text: string) => {
      await h.triggerInbound({
        sender: { sender_id: { open_id: 'ou_owner_1' } },
        message: { message_id: id, chat_id: 'oc_1', message_type: 'text', content: JSON.stringify({ text }) },
      });
    };

    await sendCmd('om_c1', '/work');
    await sendCmd('om_c2', '/abort');
    await sendCmd('om_c3', '/new');
    await sendCmd('om_c4', '/restart');
    await sendCmd('om_c5', '/model');
    await sendCmd('om_c6', '/model claude-sonnet-4-6');

    assert.equal(h.dispatchedContents.length, 0, '5 个控制命令均不走模型回合');
    assert.equal(h.getAbortedCount(), 1, '/abort 应中止当前回合');
    assert.ok(h.getPreemptCalls() >= 3, '/abort、/new、/restart 应先抢占 Relay');
    assert.deepEqual(controlCalls.map((c) => c.kind), ['new', 'restart']);
    assert.equal(controlCalls[0]!.origin.channel, 'feishu');
    assert.ok(h.sentHttp.some((r) => JSON.stringify(r.body).includes('已受理 new')));
    assert.ok(h.sentHttp.some((r) => JSON.stringify(r.body).includes('已受理 restart')));
    assert.equal(h.setModels.length, 1);
    assert.equal(h.setModels[0].id, 'claude-sonnet-4-6');
  } finally {
    await h.cleanup();
  }
});

test('FeishuBridge 话题追问反查任务上下文、拦截 Telegram 外发工具、屏蔽内部 Relay 泄漏且不与 Telegram 重叠', async () => {
  const storeRoot = mkdtempSync(join(tmpdir(), 'feishu-store-'));
  const store = new SimpleDispatchStore(join(storeRoot, 'sd.db'));
  const task = store.createTask({
    title: '重构登录鉴权',
    task: '修复 token 过期刷新',
    kind: 'coding',
    cwd: storeRoot,
    sourceCwd: storeRoot,
    workerKind: 'claude',
    workerName: 'claude-auth',
    paneId: 'w1:p9',
    workerCreated: false,
    maxReworks: 2,
    deliverMode: 'text',
    originChannel: 'feishu',
    originTarget: { chatId: 'oc_1', rootMessageId: 'om_task_root_88' },
  });

  let telegramBusy = true;
  let toolBlockDuringTurn: any;
  let activeOriginDuringTurn: any;
  const h = createBridgeHarness({
    store,
    isOtherChannelBusy: () => telegramBusy,
    onSendUserMessage: (content, { emit, port, sessionId }) => {
      const ticket = port.take(content as object);
      assert.ok(ticket, 'sendUserMessage 必须携带 ForeignTurnTicket');
      port.activate(sessionId, ticket);
      activeOriginDuringTurn = (globalThis as unknown as Record<symbol, Map<string, any>>)[ACTIVE_TURN_ORIGIN_KEY]?.get(sessionId);

      // 飞书回合期间拦截 4 个 Telegram 外发工具
      toolBlockDuringTurn = emit('tool_call', { type: 'tool_call', toolName: 'telegram_message', toolCallId: 'c1', input: {} });
      assert.equal(emit('tool_call', { type: 'tool_call', toolName: 'telegram_attach', toolCallId: 'c2', input: {} })?.block, true);
      assert.equal(emit('tool_call', { type: 'tool_call', toolName: 'telegram_bind', toolCallId: 'c3', input: {} })?.block, true);
      assert.equal(emit('tool_call', { type: 'tool_call', toolName: 'telegram_channel_post', toolCallId: 'c4', input: {} })?.block, true);
      assert.equal(emit('tool_call', { type: 'tool_call', toolName: 'read', toolCallId: 'c5', input: {} }), undefined);

      // 模拟内部控制回合被屏蔽：不应刷入飞书流
      const rootGlobal = globalThis as unknown as Record<symbol, unknown>;
      const prevCtrl = rootGlobal[CONTROL_PORT_KEY];
      rootGlobal[CONTROL_PORT_KEY] = { internal: () => true };
      emit('message_update', { assistantMessageEvent: { type: 'text_delta', delta: '[内部 Relay 机密提示不应泄露]' } });
      if (prevCtrl === undefined) delete rootGlobal[CONTROL_PORT_KEY];
      else rootGlobal[CONTROL_PORT_KEY] = prevCtrl;

      emit('message_update', { assistantMessageEvent: { type: 'text_delta', delta: '已按你的追问继续处理。' } });
      emit('message_end', { message: { role: 'assistant', content: [{ type: 'text', text: '已按你的追问继续处理。' }] } });
      emit('agent_settled', { type: 'agent_settled', aborted: false });
      port.finish(sessionId, ticket);
    },
  });

  try {
    h.bridge.attachSession(h.sessionCtx);
    await h.bridge.start();

    // 发送话题内追问（带 root_id = om_task_root_88），此时 Telegram 正忙
    await h.triggerInbound({
      sender: { sender_id: { open_id: 'ou_owner_1' } },
      message: {
        message_id: 'om_followup_1',
        root_id: 'om_task_root_88',
        chat_id: 'oc_1',
        message_type: 'text',
        content: JSON.stringify({ text: '顺便把单元测试也跑一下' }),
      },
    });

    // Telegram 忙碌期间绝不抢跑重叠
    await new Promise((r) => setTimeout(r, 35));
    assert.equal(h.dispatchedContents.length, 0, 'Telegram 回合运行期间飞书必须排队退避');
    assert.ok(h.getPreemptCalls() >= 1, '入站分发前必须先调用 preemptForUserInput');

    // 释放 Telegram 忙碌态后自动派发完成
    telegramBusy = false;
    await new Promise((r) => setTimeout(r, 80));

    assert.equal(h.dispatchedContents.length, 1);
    const sentBlocks = h.dispatchedContents[0] as Array<{ type: string; text?: string }>;
    assert.match(sentBlocks[0]?.text ?? '', new RegExp(`task_id=${task.id}`));
    assert.match(sentBlocks[0]?.text ?? '', /重构登录鉴权/);
    assert.equal(toolBlockDuringTurn?.block, true);
    assert.equal(activeOriginDuringTurn?.channel, 'feishu');
    assert.equal(activeOriginDuringTurn?.target?.rootMessageId, 'om_task_root_88');

    // 确认最终卡片包含正常答复且不包含被屏蔽的内部 Relay 文本
    const allOutbound = JSON.stringify(h.sentHttp);
    assert.ok(allOutbound.includes('已按你的追问继续处理'));
    assert.ok(!allOutbound.includes('内部 Relay 机密提示不应泄露'));

    // 回合结束后 ACTIVE_TURN_ORIGIN 清空，且 Telegram 工具不再被拦截
    assert.equal((globalThis as unknown as Record<symbol, Map<string, any>>)[ACTIVE_TURN_ORIGIN_KEY]?.get(h.sessionId), undefined);
    assert.equal(h.emit('tool_call', { type: 'tool_call', toolName: 'telegram_message', toolCallId: 'c9', input: {} }), undefined);
  } finally {
    await h.cleanup();
    store.close();
    rmSync(storeRoot, { recursive: true, force: true });
  }
});

test('FeishuBridge sendUserMessage 预检失败（onFail）绝不锁死通道，且卡片按钮动作遵循鉴权与幂等', async () => {
  let turnCount = 0;
  const actionCalls: string[] = [];
  const h = createBridgeHarness({
    onSendUserMessage: (content, { port, sessionId }) => {
      turnCount += 1;
      const ticket = port.take(content as object);
      if (!ticket) return;
      if (turnCount === 1) {
        // 模拟核心预检早退失败触发 onFail
        port.finish(sessionId, ticket, new Error('preflight rejected'));
        return;
      }
      port.activate(sessionId, ticket);
      port.finish(sessionId, ticket);
    },
    handleCardAction: async (payload) => {
      actionCalls.push(`${payload.ns}:${payload.action}:${payload.id}`);
      return { toast: { type: 'success', content: 'ok' } };
    },
  });

  try {
    h.bridge.attachSession(h.sessionCtx);
    await h.bridge.start();

    // 第一条触发 onFail
    await h.triggerInbound({
      sender: { sender_id: { open_id: 'ou_owner_1' } },
      message: { message_id: 'om_fail_1', chat_id: 'oc_1', message_type: 'text', content: JSON.stringify({ text: '第一条' }) },
    });
    // 第二条必须正常推进，证明队列未被锁死
    await h.triggerInbound({
      sender: { sender_id: { open_id: 'ou_owner_1' } },
      message: { message_id: 'om_ok_2', chat_id: 'oc_1', message_type: 'text', content: JSON.stringify({ text: '第二条' }) },
    });
    await new Promise((r) => setTimeout(r, 80));

    assert.equal(turnCount, 2);
    assert.equal(h.foreign.port.isActive(h.sessionId), false);
    assert.ok(JSON.stringify(h.sentHttp).includes('preflight rejected'));

    // 卡片动作：未授权用户被拦截
    const unauth = await h.triggerCardAction({
      operator: { open_id: 'ou_intruder' },
      action: { value: { v: 1, ns: 'sd', action: 'cancel', id: 't-1' } },
    });
    assert.equal(unauth?.toast?.type, 'error');
    assert.equal(actionCalls.length, 0);

    // 变更动作重复点击只执行一次（幂等）
    const r1 = await h.triggerCardAction({
      operator: { open_id: 'ou_owner_1' },
      action: { value: { v: 1, ns: 'sd', action: 'cancel', id: 't-1' } },
    });
    const r2 = await h.triggerCardAction({
      operator: { open_id: 'ou_owner_1' },
      action: { value: { v: 1, ns: 'sd', action: 'cancel', id: 't-1' } },
    });
    assert.equal(r1?.toast?.type, 'success');
    assert.equal(r2?.toast?.type, 'info');
    assert.deepEqual(actionCalls, ['sd:cancel:t-1']);

    // 只读 view_progress 允许重复查看
    await h.triggerCardAction({
      operator: { open_id: 'ou_owner_1' },
      action: { value: { v: 1, ns: 'sd', action: 'view_progress', id: 't-1' } },
    });
    await h.triggerCardAction({
      operator: { open_id: 'ou_owner_1' },
      action: { value: { v: 1, ns: 'sd', action: 'view_progress', id: 't-1' } },
    });
    assert.equal(actionCalls.filter((x) => x === 'sd:view_progress:t-1').length, 2);
  } finally {
    await h.cleanup();
  }
});

test('FeishuBridge /new 与 /restart 透传真实发卡 Promise 到 PiControl.submitFromChannel，保护 replyPending 与 admission_reply_failed', async () => {
  // 场景 A：飞书受理卡 HTTP 尚未返回期间，监督器批准后 tick 必须被 replyPending 挡住，发卡完成后才优雅退出
  const dirA = ensureControlLayout(mkdtempSync(join(tmpdir(), 'feishu-picontrol-a-')));
  const sessionDirA = join(dirA, 'sessions');
  const sessionFileA = join(sessionDirA, 'sess-main-1.jsonl');
  mkdirSync(sessionDirA, { recursive: true });
  writeFileSync(sessionFileA, `${JSON.stringify({ type: 'session', id: 'sess-main-1', cwd: dirA })}\n`, 'utf8');
  const instanceIdA = 'inst-feishu-a';
  const nowA = Date.now();
  writeSupervisorRecord(dirA, {
    instanceId: instanceIdA,
    supervisorPid: process.pid,
    childPid: process.pid,
    childInstanceId: instanceIdA,
    startedAtMs: nowA,
    heartbeatAtMs: nowA,
    controlDir: dirA,
  });

  let shutdownCallsA = 0;
  let resolveSendCard!: () => void;
  let markSendCardEntered!: () => void;
  const sendCardEntered = new Promise<void>((resolve) => { markSendCardEntered = resolve; });
  const sendCardGate = new Promise<void>((resolve) => { resolveSendCard = resolve; });
  const piControlA = new PiControl({
    agentDir: dirA,
    background: true,
    env: { [CONTROL_DIR_ENV]: dirA, [INSTANCE_ID_ENV]: instanceIdA },
    pollIntervalMs: 60_000,
  });

  const hA = createBridgeHarness({
    sessionDir: sessionDirA,
    sessionFile: sessionFileA,
    onShutdown: () => { shutdownCallsA += 1; },
    submitPiControl: (kind, origin, sendReply) => piControlA.submitFromChannel(kind, origin, sendReply),
    fetchImpl: async (url) => {
      const u = String(url);
      if (u.includes('tenant_access_token')) {
        return jsonResponse({ code: 0, tenant_access_token: 'tok_ctl_a', expire: 7200 });
      }
      markSendCardEntered();
      await sendCardGate;
      return jsonResponse({ code: 0, data: { message_id: 'om_ctl_reply_1', chat_id: 'oc_1' } });
    },
  });

  try {
    hA.bridge.attachSession(hA.sessionCtx);
    await hA.bridge.start();
    piControlA.onSessionStart(hA.sessionCtx);

    const cmdPromise = hA.triggerInbound({
      sender: { sender_id: { open_id: 'ou_owner_1' } },
      message: { message_id: 'om_new_1', chat_id: 'oc_1', message_type: 'text', content: JSON.stringify({ text: '/new' }) },
    });

    await sendCardEntered;
    const opsA = readRecentOps(dirA, 5);
    assert.equal(opsA.length, 1, '/new 应已落盘控制请求');
    const opIdA = opsA[0]!.opId;
    writeJsonAtomic(opFilePath(dirA, opIdA, 'approval'), {
      version: 1,
      opId: opIdA,
      approved: true,
      approvedAtMs: Date.now(),
    });

    // 受理卡尚在飞行中，PiControl.tick() 绝不能提前触发 ctx.shutdown()
    piControlA.tick();
    assert.equal(shutdownCallsA, 0, '受理卡发送完成前 replyPending 必须阻挡 ctx.shutdown()');

    // 放行发卡后再 tick，此时方可执行提交并优雅退出
    resolveSendCard();
    await cmdPromise;
    piControlA.tick();
    assert.equal(shutdownCallsA, 1, '受理卡确认送达后应提交并触发 ctx.shutdown()');
    assert.equal(readOp(dirA, opIdA).commit?.state, 'committing');
  } finally {
    piControlA.dispose();
    await hA.cleanup();
    rmSync(dirA, { recursive: true, force: true });
  }

  // 场景 B：飞书受理卡发送失败 -> 必须向 PiControl 上抛并中止提交为 admission_reply_failed，绝不触发退出
  const dirB = ensureControlLayout(mkdtempSync(join(tmpdir(), 'feishu-picontrol-b-')));
  const sessionDirB = join(dirB, 'sessions');
  const sessionFileB = join(sessionDirB, 'sess-main-1.jsonl');
  mkdirSync(sessionDirB, { recursive: true });
  writeFileSync(sessionFileB, `${JSON.stringify({ type: 'session', id: 'sess-main-1', cwd: dirB })}\n`, 'utf8');
  const instanceIdB = 'inst-feishu-b';
  const nowB = Date.now();
  writeSupervisorRecord(dirB, {
    instanceId: instanceIdB,
    supervisorPid: process.pid,
    childPid: process.pid,
    childInstanceId: instanceIdB,
    startedAtMs: nowB,
    heartbeatAtMs: nowB,
    controlDir: dirB,
  });

  let shutdownCallsB = 0;
  let cardAttemptsB = 0;
  const piControlB = new PiControl({
    agentDir: dirB,
    background: true,
    env: { [CONTROL_DIR_ENV]: dirB, [INSTANCE_ID_ENV]: instanceIdB },
    pollIntervalMs: 60_000,
  });

  const hB = createBridgeHarness({
    sessionDir: sessionDirB,
    sessionFile: sessionFileB,
    onShutdown: () => { shutdownCallsB += 1; },
    submitPiControl: (kind, origin, sendReply) => piControlB.submitFromChannel(kind, origin, sendReply),
    fetchImpl: async (url) => {
      const u = String(url);
      if (u.includes('tenant_access_token')) {
        return jsonResponse({ code: 0, tenant_access_token: 'tok_ctl_b', expire: 7200 });
      }
      cardAttemptsB += 1;
      return jsonResponse({ code: 99991400, msg: 'feishu rate limited' }, 500);
    },
  });

  try {
    hB.bridge.attachSession(hB.sessionCtx);
    await hB.bridge.start();
    piControlB.onSessionStart(hB.sessionCtx);

    await hB.triggerInbound({
      sender: { sender_id: { open_id: 'ou_owner_1' } },
      message: { message_id: 'om_restart_1', chat_id: 'oc_1', message_type: 'text', content: JSON.stringify({ text: '/restart' }) },
    });

    const opsB = readRecentOps(dirB, 5);
    assert.equal(opsB.length, 1);
    const opIdB = opsB[0]!.opId;
    const opStateB = readOp(dirB, opIdB);
    assert.equal(opStateB.commit?.state, 'aborted', '受理卡发送失败必须中止控制提交');
    assert.equal(opStateB.commit?.reason, 'admission_reply_failed');
    assert.equal(cardAttemptsB, 1, '已进入发卡失败分支后不应重复发送降级错误卡');

    writeJsonAtomic(opFilePath(dirB, opIdB, 'approval'), {
      version: 1,
      opId: opIdB,
      approved: true,
      approvedAtMs: Date.now(),
    });
    piControlB.tick();
    assert.equal(shutdownCallsB, 0, '已中止的控制操作绝不能触发 ctx.shutdown()');
  } finally {
    piControlB.dispose();
    await hB.cleanup();
    rmSync(dirB, { recursive: true, force: true });
  }
});

test('FeishuBridge 建卡/下载 I/O 期间保持 relayAuthority.idle=false、发消息前复检忙碌态且 dispose 清理 ACTIVE_TURN_ORIGIN', async () => {
  let otherBusy = false;
  let markCardIoEntered!: () => void;
  const cardIoEntered = new Promise<void>((resolve) => { markCardIoEntered = resolve; });
  let releaseCardIo!: () => void;
  const cardIoGate = new Promise<void>((resolve) => { releaseCardIo = resolve; });
  let markTurnDispatched!: () => void;
  const turnDispatched = new Promise<void>((resolve) => { markTurnDispatched = resolve; });
  let firstCardSend = true;

  const h = createBridgeHarness({
    isOtherChannelBusy: () => otherBusy,
    fetchImpl: async (url) => {
      const u = String(url);
      if (u.includes('tenant_access_token')) {
        return jsonResponse({ code: 0, tenant_access_token: 'tok_io', expire: 7200 });
      }
      if (u.includes('/reactions')) {
        return jsonResponse({ code: 0, data: { reaction_id: 'r1' } });
      }
      if (firstCardSend) {
        firstCardSend = false;
        markCardIoEntered();
        await cardIoGate;
      }
      return jsonResponse({ code: 0, data: { message_id: 'om_stream_1', chat_id: 'oc_1' } });
    },
    onSendUserMessage: (content, { port, sessionId }) => {
      const ticket = port.take(content as object);
      if (ticket) {
        port.activate(sessionId, ticket);
      }
      markTurnDispatched();
      // 故意保持回合处于未结算态，用于随后验证 dispose() 清理 ACTIVE_TURN_ORIGIN
    },
  });

  try {
    h.bridge.attachSession(h.sessionCtx);
    await h.bridge.start();
    assert.equal(h.bridge.relayAuthority()?.idle, true);

    await h.triggerInbound({
      sender: { sender_id: { open_id: 'ou_owner_1' } },
      message: { message_id: 'om_io_1', chat_id: 'oc_1', message_type: 'text', content: JSON.stringify({ text: '帮我查一下日志' }) },
    });

    // 1. 建卡网络 I/O 进行中：relayAuthority.idle 必须为 false，防止后台 Relay 插队
    await cardIoEntered;
    assert.equal(h.bridge.relayAuthority()?.idle, false, '建卡 I/O 期间 relayAuthority.idle 必须为 false');
    assert.equal(currentRelayAuthority('feishu')?.idle, false);
    assert.equal(h.dispatchedContents.length, 0);

    // 2. 在 I/O 窗口期间模拟 Telegram 突然开始忙碌，放行 I/O 后发消息前复检必须拦住派发
    otherBusy = true;
    releaseCardIo();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(h.dispatchedContents.length, 0, 'I/O 结束后若其他通道正忙，必须复检退避不抢跑 sendUserMessage');
    assert.equal(h.bridge.relayAuthority()?.idle, false);

    // 3. 其他通道恢复空闲后自动派发，并设置 ACTIVE_TURN_ORIGIN
    otherBusy = false;
    await turnDispatched;
    assert.equal(h.dispatchedContents.length, 1);
    assert.equal(getActiveTurnOrigin(h.sessionId)?.channel, 'feishu');

    // 4. 在活跃回合未结算期间调用 dispose()，必须清理陈旧的 ACTIVE_TURN_ORIGIN 与未结算的外来票据
    await h.bridge.dispose();
    assert.equal(
      (globalThis as unknown as Record<symbol, Map<string, any>>)[ACTIVE_TURN_ORIGIN_KEY]?.get(h.sessionId),
      undefined,
      'dispose() 必须删除 ACTIVE_TURN_ORIGIN_KEY 登记项',
    );
    assert.equal(h.foreign.port.isActive(h.sessionId), false, 'dispose() 必须回收未结算的外来票据');
    assert.equal(getActiveTurnOrigin(h.sessionId), undefined, 'dispose() 必须清理活跃飞书回合残留的 ACTIVE_TURN_ORIGIN');
    assert.equal(h.bridge.relayAuthority(), undefined);
  } finally {
    await h.cleanup();
  }
});

test('createLarkWsFactory 接管飞书 SDK 日志不写 console，并在 TUI 状态栏同步连接态', async () => {
  const sdkLogs: string[] = [];
  const statusUpdates: Array<[string, string | undefined]> = [];
  const capturedLoggers: Array<Record<string, (...args: unknown[]) => void>> = [];
  let wsCallbacks!: {
    onReady: () => void;
    onReconnecting: () => void;
    onReconnected: () => void;
  };
  const config = makeConfig();
  const handle = createLarkWsFactory((message) => sdkLogs.push(message), async () => ({
    Domain: { Feishu: config.openBaseUrl },
    LoggerLevel: { error: 1, warn: 2, info: 3 },
    EventDispatcher: class {
      constructor(options: { logger?: Record<string, (...args: unknown[]) => void> }) {
        if (options.logger) capturedLoggers.push(options.logger);
      }
      register() { return this; }
    },
    WSClient: class {
      constructor(options: typeof wsCallbacks & { logger?: Record<string, (...args: unknown[]) => void> }) {
        wsCallbacks = options;
        if (options.logger) capturedLoggers.push(options.logger);
      }
      async start() {}
      getConnectionStatus() { return { state: 'connected' }; }
      close() {}
    },
  }))(config);
  const h = createBridgeHarness({ config, wsFactory: () => handle });
  const uiCtx = {
    ...h.sessionCtx,
    hasUI: true,
    ui: {
      setStatus(key: string, text: string | undefined) {
        statusUpdates.push([key, text]);
      },
    },
  } as unknown as ExtensionContext;

  const consoleCalls: string[] = [];
  const prevLog = console.log;
  const prevWarn = console.warn;
  console.log = (...args: unknown[]) => { consoleCalls.push(args.join(' ')); };
  console.warn = (...args: unknown[]) => { consoleCalls.push(args.join(' ')); };
  try {
    h.bridge.attachSession(uiCtx);
    await h.bridge.start();
    assert.equal(capturedLoggers.length, 2, 'EventDispatcher 与 WSClient 都必须传入自定义 logger');

    // 模拟 @larksuiteoapi/node-sdk 的 LoggerProxy 将参数包成数组传入 error/warn
    capturedLoggers[1].error(['[ws]', 'reconnect\nClient network socket disconnected']);
    capturedLoggers[1].warn(['[ws]', 'ping timeout']);
    capturedLoggers[1].info(['[ws]', 'ignored info']);
    assert.deepEqual(consoleCalls, [], '飞书 SDK 日志不能直接写 console 破坏 Pi TUI');
    assert.deepEqual(sdkLogs, [
      '[feishu-ws] error: [ws] reconnect Client network socket disconnected',
      '[feishu-ws] warn: [ws] ping timeout',
    ]);

    wsCallbacks.onReady();
    wsCallbacks.onReconnecting();
    wsCallbacks.onReconnected();
    await h.bridge.dispose();
    assert.deepEqual(statusUpdates, [
      ['feishu-bridge', 'feishu connected'],
      ['feishu-bridge', 'feishu reconnecting'],
      ['feishu-bridge', 'feishu connected'],
      ['feishu-bridge', undefined],
    ]);
  } finally {
    console.log = prevLog;
    console.warn = prevWarn;
    await h.cleanup();
  }
});
