import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createDeleteApprovalProvider } from '../src/delete-approval-bridge.ts';
import {
  buildAcceptCard,
  buildDispatchTaskCard,
  createFeishuCardActionHandler,
  FeishuBridge,
  FeishuClient,
  FeishuDeleteApprovalManager,
  type FeishuCardDocument,
  type FeishuWsClientHandle,
  type FeishuWsHandlers,
  type ResolvedFeishuConfig,
} from '../src/feishu/index.ts';
import {
  installForeignChannelPort,
  setActiveTurnOrigin,
} from '../src/internal-control.ts';
import { SimpleDispatchStore } from '../src/simple-dispatch-store.ts';
import { SimpleDispatcher } from '../src/simple-dispatch.ts';

function makeConfig(overrides: Partial<ResolvedFeishuConfig> = {}): ResolvedFeishuConfig {
  return {
    policy: {
      mode: 'embedded',
      threadMode: 'auto',
      cardMode: 'auto',
      platform: 'feishu',
      defaultNotifyChannel: 'telegram',
      openBaseUrl: 'https://open.feishu.cn',
    },
    credentials: {
      configPath: 'memory://feishu.json',
      exists: true,
      appId: 'cli_test_phase3',
      appSecret: 'secret_test_phase3',
      encryptKey: '',
      verificationToken: '',
      ownerOpenId: 'ou_owner_1',
      allowedOpenIds: ['ou_owner_1'],
      allowedChatIds: [],
      topicGroupChatId: '',
      pairingCode: 'pair_phase3',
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

function makeMockFeishuClient(config: ResolvedFeishuConfig) {
  const sentCards: Array<{ target: unknown; card: FeishuCardDocument; messageId: string }> = [];
  const patchedCards: Array<{ messageId: string; card: FeishuCardDocument }> = [];
  let seq = 0;

  const client = new FeishuClient({
    appId: config.credentials.appId,
    appSecret: config.credentials.appSecret,
    openBaseUrl: config.openBaseUrl,
    cardMode: config.policy.cardMode,
    threadMode: config.policy.threadMode,
    topicGroupChatId: config.topicGroupChatId,
  });
  // 覆写网络出站方法为内存桩，100% 离线可复现
  (client as unknown as Record<string, unknown>).sendCard = async (target: unknown, card: FeishuCardDocument) => {
    seq += 1;
    const messageId = `om_card_${seq}`;
    sentCards.push({ target, card, messageId });
    return { messageId, chatId: (target as { chatId?: string }).chatId ?? 'oc_chat_1' };
  };
  (client as unknown as Record<string, unknown>).patchCardMessage = async (messageId: string, card: FeishuCardDocument) => {
    patchedCards.push({ messageId, card });
  };

  return { client, sentCards, patchedCards };
}

function hasCardElements(card: FeishuCardDocument, predicate: (el: Record<string, unknown>) => boolean): boolean {
  return card.body.elements.some(predicate);
}

test('Phase 3 第 1 组：派活卡渲染、进度回话题（可重复）与中止原卡终态更新', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'feishu-card-g1-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const config = makeConfig();
  const { client, sentCards } = makeMockFeishuClient(config);

  const activeCard = buildDispatchTaskCard({
    taskId: 't-g1',
    title: '实现登录页',
    workerName: 'claude-1',
    workerKind: 'claude',
    cwd: dir,
    round: 1,
  });
  assert.ok(hasCardElements(activeCard, (el) => el.tag === 'column_set'), '活跃派活卡应包含操作按钮区');

  const terminalCard = buildDispatchTaskCard({
    taskId: 't-g1',
    title: '实现登录页',
    workerName: 'claude-1',
    resolvedStatus: 'cancelled',
    resolvedNote: '已中止',
  });
  assert.equal(hasCardElements(terminalCard, (el) => el.tag === 'column_set'), false, '终态派活卡不得再渲染按钮');

  let inspectCalls = 0;
  let cancelCalls = 0;
  const fakeTask = {
    id: 't-g1',
    title: '实现登录页',
    workerName: 'claude-1',
    workerKind: 'claude',
    cwd: dir,
    branchName: null,
    round: 1,
    status: 'running',
    originChannel: 'feishu',
    originTarget: { chatId: 'oc_chat_1', rootMessageId: 'om_root_1' },
  } as any;

  let wsHandlers: FeishuWsHandlers | undefined;
  const wsFactory = (): FeishuWsClientHandle => ({
    async start(handlers) { wsHandlers = handlers; handlers.onConnectionChange(true); },
    close() {},
    isConnected: () => true,
  });

  const handler = createFeishuCardActionHandler({
    client,
    getDispatcher: () => ({
      async inspect() {
        inspectCalls += 1;
        return { task: fakeTask, liveAgent: { state: 'working' }, screen: 'running npm test...\npass 12/12' };
      },
      async finish(input) {
        cancelCalls += 1;
        assert.equal(input.action, 'cancel');
        return { task: { ...fakeTask, status: 'cancelled' }, message: '任务 t-g1 已取消' };
      },
    }),
  });

  const bridge = new FeishuBridge({
    pi: { on: () => () => {}, sendUserMessage: () => {}, registerTool: () => {} } as any,
    config,
    client,
    inboxDir: join(dir, 'inbox'),
    wsFactory,
    handleCardAction: handler,
  });
  t.after(() => bridge.dispose());
  await bridge.start();
  assert.ok(wsHandlers);

  // 1) 连续点击两次「查看进度」，均放行并把进度卡发回原话题
  const p1 = await wsHandlers.onCardAction({
    operator: { open_id: 'ou_owner_1' },
    context: { open_chat_id: 'oc_chat_1', open_message_id: 'om_dispatch_card' },
    action: { value: { v: 1, ns: 'sd', action: 'view_progress', id: 't-g1' } },
  });
  const p2 = await wsHandlers.onCardAction({
    operator: { open_id: 'ou_owner_1' },
    context: { open_chat_id: 'oc_chat_1', open_message_id: 'om_dispatch_card' },
    action: { value: { v: 1, ns: 'sd', action: 'view_progress', id: 't-g1' } },
  });
  assert.equal(inspectCalls, 2);
  assert.equal(sentCards.length, 2);
  assert.equal((sentCards[0]!.target as any).rootMessageId, 'om_root_1');
  assert.match(p1?.toast?.content ?? '', /最新进度/);
  assert.match(p2?.toast?.content ?? '', /最新进度/);

  // 2) 点击「中止任务」：原地返回终态无按钮卡；二次点击走幂等去重
  const c1 = await wsHandlers.onCardAction({
    operator: { open_id: 'ou_owner_1' },
    context: { open_chat_id: 'oc_chat_1', open_message_id: 'om_dispatch_card' },
    action: { value: { v: 1, ns: 'sd', action: 'cancel', id: 't-g1' } },
  });
  assert.equal(cancelCalls, 1);
  assert.equal(c1?.card?.type, 'raw');
  assert.equal(hasCardElements(c1!.card!.data, (el) => el.tag === 'column_set'), false);
  assert.match(c1!.card!.data.header.title.content, /已中止/);

  const c2 = await wsHandlers.onCardAction({
    operator: { open_id: 'ou_owner_1' },
    context: { open_chat_id: 'oc_chat_1', open_message_id: 'om_dispatch_card' },
    action: { value: { v: 1, ns: 'sd', action: 'cancel', id: 't-g1' } },
  });
  assert.equal(cancelCalls, 1, '重复点击中止不得二次调用 finish');
  assert.match(c2?.toast?.content ?? '', /无需重复/);
});

test('Phase 3 第 2 组：飞书删除确认交互卡（批准 / 拒绝 / 超时 fail-closed / 缺目标 fail-closed）', async (t) => {
  const config = makeConfig();
  const { client, sentCards, patchedCards } = makeMockFeishuClient(config);

  const foreign = installForeignChannelPort();
  t.after(() => foreign.dispose());
  foreign.port.activate('sess-del', {
    channel: 'feishu',
    sessionId: 'sess-del',
    target: { chatId: 'oc_del_1', rootMessageId: 'om_del_root' },
  });

  const manager = new FeishuDeleteApprovalManager({ client, timeoutMs: 80 });
  t.after(() => manager.dispose());

  const provider = createDeleteApprovalProvider({
    requester: () => 'Pi @ Herdr p1',
    feishuApproval: (ask) => manager.request(ask),
  });

  // 1) 批准流
  const approvePromise = provider.request({
    command: 'rm -rf dist',
    paths: ['dist/app.js'],
    cwd: 'D:\\Game\\work-pi',
    toolCallId: 'tc-1',
    sessionId: 'sess-del',
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(sentCards.length, 1);
  const approveBtn = (sentCards[0]!.card.body.elements.find((e) => e.tag === 'column_set') as any)
    .columns[0].elements[0].value;
  assert.equal(approveBtn.ns, 'del');
  assert.equal(approveBtn.action, 'approve');

  const approveResp = manager.handleCardAction(approveBtn);
  assert.equal(approveResp?.card?.type, 'raw');
  assert.equal(hasCardElements(approveResp!.card!.data, (el) => el.tag === 'column_set'), false);
  assert.match(approveResp!.card!.data.header.title.content, /已批准/);
  assert.deepEqual(await approvePromise, { handled: true, approved: true });

  // 2) 拒绝流
  const rejectPromise = provider.request({
    command: 'rm secret.txt',
    paths: ['secret.txt'],
    cwd: 'D:\\Game\\work-pi',
    toolCallId: 'tc-2',
    sessionId: 'sess-del',
  });
  await new Promise((r) => setTimeout(r, 10));
  const rejectBtn = (sentCards[1]!.card.body.elements.find((e) => e.tag === 'column_set') as any)
    .columns[1].elements[0].value;
  const rejectResp = manager.handleCardAction(rejectBtn);
  assert.match(rejectResp!.card!.data.header.title.content, /已拒绝/);
  assert.deepEqual(await rejectPromise, { handled: true, approved: false });

  // 3) 超时 fail-closed + 自动 PATCH 原卡禁用按钮 + 迟到点击不可批准
  const timeoutPromise = provider.request({
    command: 'rm old.log',
    paths: ['old.log'],
    cwd: 'D:\\Game\\work-pi',
    toolCallId: 'tc-3',
    sessionId: 'sess-del',
  });
  assert.deepEqual(await timeoutPromise, { handled: true, approved: false });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(patchedCards.length, 1);
  assert.equal(hasCardElements(patchedCards[0]!.card, (el) => el.tag === 'column_set'), false);
  assert.match(patchedCards[0]!.card.header.title.content, /超时拒绝/);

  const lateBtn = (sentCards[2]!.card.body.elements.find((e) => e.tag === 'column_set') as any)
    .columns[0].elements[0].value;
  const lateResp = manager.handleCardAction(lateBtn);
  assert.match(lateResp?.toast?.content ?? '', /已过期或已处理/);

  // 4) 缺少飞书目标时立即 fail-closed，绝不跌落本地 TUI confirm
  foreign.port.finish('sess-del');
  setActiveTurnOrigin('sess-no-target', { channel: 'feishu' });
  t.after(() => setActiveTurnOrigin('sess-no-target', undefined));
  const missingTarget = await provider.request({
    command: 'rm a.txt',
    paths: ['a.txt'],
    cwd: 'D:\\Game\\work-pi',
    toolCallId: 'tc-4',
    sessionId: 'sess-no-target',
  });
  assert.deepEqual(missingTarget, { handled: true, approved: false });
});

test('Phase 3 第 3 组：send_to_user 批准/接管按钮点击后原地锁卡更新终态', async () => {
  const config = makeConfig();
  const { client } = makeMockFeishuClient(config);

  const answers: Array<{ id: string; text: string; answerId?: string }> = [];
  const handler = createFeishuCardActionHandler({
    client,
    getInteractionSurface: () => ({
      answerFromChannel(requestId, text, answerId) {
        answers.push({ id: requestId, text, answerId });
        return true;
      },
      getInteraction(requestId) {
        return {
          id: requestId,
          kind: 'approval',
          prompt: '确认提交到远端分支？\n准备执行：git push origin feat',
          status: 'waiting',
        };
      },
    }),
  });

  const resp = await handler(
    { v: 1, ns: 'ui', action: 'approve', id: 'req-42' },
    { openId: 'ou_owner_1', chatId: 'oc_chat_1', messageId: 'om_ui_1' },
  );
  assert.equal(answers.length, 1);
  assert.equal(answers[0]!.text, 'approve');
  assert.equal(resp?.card?.type, 'raw');
  assert.equal(hasCardElements(resp!.card!.data, (el) => el.tag === 'column_set'), false, '处理后原交互卡按钮应移除');
  assert.match(resp!.card!.data.header.title.content, /已同意操作/);
  assert.match(JSON.stringify(resp!.card!.data), /确认提交到远端分支/);
});

test('Phase 3 第 4 组：验收卡零按钮零表单默认完成 + 引用验收卡/话题回复自动绑定原任务 + markRework 清理旧交付状态', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'feishu-card-g4-'));
  const config = makeConfig();
  const { client, sentCards } = makeMockFeishuClient(config);

  // 1) 验证 buildAcceptCard 默认无按钮、无表单，只保留「直接在本话题回复」轻提示
  const acceptCard = buildAcceptCard({
    taskId: 't-g4',
    title: '优化飞书卡片',
    summary: '已完成交付。',
    checks: ['npm run typecheck 通过'],
    worker: 'claude-1',
  });
  assert.equal(hasCardElements(acceptCard, (el) => el.tag === 'form'), false, '默认验收卡不应挂返工表单');
  assert.equal(hasCardElements(acceptCard, (el) => el.tag === 'column_set'), false, '默认验收卡不应挂确认结束按钮');
  assert.match(JSON.stringify(acceptCard), /直接在本话题回复/);

  // 2) 使用真实 SimpleDispatchStore + SimpleDispatcher 验证引用验收卡也能反查已完成任务，且返工清理旧交付状态
  const dbPath = join(dir, 'dispatch.db');
  const store = new SimpleDispatchStore(dbPath);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const promptsSent: string[] = [];
  const fakeHerdr = {
    listAgents: async () => [{ paneId: 'p1', name: 'claude-1', agentKind: 'claude', state: 'idle', cwd: dir, terminalId: 'term-1', agentSession: 'sess-1' }],
    getAgent: async () => ({ paneId: 'p1', name: 'claude-1', agentKind: 'claude', state: 'idle', cwd: dir, terminalId: 'term-1', agentSession: 'sess-1' }),
    readAgent: async () => 'ready',
    promptDirect: async (_pane: string, text: string) => { promptsSent.push(text); return { paneId: 'p1', agentName: 'claude-1', terminalId: 'term-1', stateChangeSeq: 1 }; },
    spawnWorkerInTab: async () => ({ paneId: 'p1', agentName: 'claude-1', terminalId: 'term-1', stateChangeSeq: 1 }),
    interruptAgent: async () => {},
    sendKeys: async () => {},
    sendTextAndEnter: async () => {},
    closePane: async () => {},
  } as any;

  const dispatcher = new SimpleDispatcher({
    store,
    herdr: fakeHerdr,
    policy: {
      enabled: true,
      legacyTools: 'readonly',
      workers: { coding: 'claude', general: 'agy' },
      fallback: ['codex', 'pi'],
      defaultWorktree: false,
      pollMs: 5000,
      maxConcurrent: 4,
    },
    stateRoot: join(dir, 'state'),
    agentDir: dir,
    defaultCwd: () => dir,
    onTaskDispatched: async (task) => {
      if (task.originChannel !== 'feishu') return;
      const receipt = await client.sendCard(
        { chatId: String(task.originTarget?.chatId ?? 'oc_chat_1') },
        buildDispatchTaskCard({
          taskId: task.id,
          title: task.title,
          workerName: task.workerName,
          workerKind: task.workerKind,
          cwd: task.cwd,
          round: task.round,
        }),
      );
      return { rootMessageId: receipt.messageId };
    },
  });

  // 派活自动发第 1 张进度卡并绑定 rootMessageId
  const created = await dispatcher.dispatch({
    task: '优化飞书卡片布局',
    kind: 'coding',
    cwd: dir,
    originChannel: 'feishu',
    originTarget: { chatId: 'oc_chat_1' },
  });
  assert.equal(sentCards.length, 1);
  assert.equal(created.task.originTarget?.rootMessageId, sentCards[0]!.messageId, '无 rootMessageId 时应自动绑定派活卡为话题根');

  // 模拟第一轮验收通过并送达（带验收卡 messageId），核对直接引用验收卡也能反查回原任务
  store.markAccepted(created.task.id, '第一轮验收通过', '单测全绿', 'pending');
  store.markDelivery(created.task.id, 'delivered', { channel: 'feishu', messageId: 'om_accept_card_r1' });
  assert.equal(store.require(created.task.id).deliveryState, 'delivered');
  assert.equal(
    store.findByOriginRoot('feishu', 'om_accept_card_r1')?.id,
    created.task.id,
    '直接引用绿色验收卡回复时也应反查到原任务',
  );

  let wsHandlers: FeishuWsHandlers | undefined;
  const bridge = new FeishuBridge({
    pi: { on: () => () => {}, sendUserMessage: () => {}, registerTool: () => {} } as any,
    config,
    client,
    inboxDir: join(dir, 'inbox'),
    wsFactory: () => ({
      async start(h) { wsHandlers = h; h.onConnectionChange(true); },
      close() {},
      isConnected: () => true,
    }),
    handleCardAction: createFeishuCardActionHandler({
      client,
      getDispatcher: () => dispatcher,
      getTask: (id) => store.get(id),
    }),
  });
  t.after(() => bridge.dispose());
  await bridge.start();
  assert.ok(wsHandlers);

  // 空表单提交：返回警告 toast，不剥离外暴露 skipIdempotency，且不锁死幂等
  const emptyResp = await wsHandlers.onCardAction({
    operator: { open_id: 'ou_owner_1' },
    context: { open_chat_id: 'oc_chat_1', open_message_id: 'om_accept_r1' },
    action: { value: { v: 1, ns: 'sd', action: 'rework', id: created.task.id }, form_value: { rework_feedback: '   ' } },
  });
  assert.match(emptyResp?.toast?.content ?? '', /填写具体返工意见/);
  assert.equal('skipIdempotency' in (emptyResp ?? {}), false, '内部 skipIdempotency 字段不应泄露给飞书 SDK');

  // 填写返工意见后再次在同一张验收卡上提交成功
  const reworkResp = await wsHandlers.onCardAction({
    operator: { open_id: 'ou_owner_1' },
    context: { open_chat_id: 'oc_chat_1', open_message_id: 'om_accept_r1' },
    action: { value: { v: 1, ns: 'sd', action: 'rework', id: created.task.id }, form_value: { rework_feedback: '把按钮文案改为中文' } },
  });
  assert.equal(reworkResp?.card?.type, 'raw');
  assert.equal(hasCardElements(reworkResp!.card!.data, (el) => el.tag === 'form'), false, '提交返工后验收卡表单应移除');
  assert.match(reworkResp!.card!.data.header.title.content, /已派发返工/);
  assert.ok(promptsSent.some((p) => p.includes('把按钮文案改为中文')));

  const afterRework = store.require(created.task.id);
  assert.equal(afterRework.status, 'running');
  assert.equal(afterRework.round, 2);
  assert.equal(afterRework.deliveryState, 'none', '返工后应清理上一轮 deliveryState');
  assert.equal(afterRework.acceptanceSummary, null);

  // 模拟第二轮验收通过，新验收卡（不同 open_message_id）点击「确认结束」
  store.markAccepted(created.task.id, '第二轮验收通过', '文案已更新且复测通过', 'delivered');
  const confirmResp = await wsHandlers.onCardAction({
    operator: { open_id: 'ou_owner_1' },
    context: { open_chat_id: 'oc_chat_1', open_message_id: 'om_accept_r2' },
    action: { value: { v: 1, ns: 'sd', action: 'confirm_done', id: created.task.id } },
  });
  assert.equal(confirmResp?.card?.type, 'raw');
  assert.equal(hasCardElements(confirmResp!.card!.data, (el) => el.tag === 'form'), false);
  assert.equal(hasCardElements(confirmResp!.card!.data, (el) => el.tag === 'column_set'), false);
  assert.match(confirmResp!.card!.data.header.title.content, /已确认结束/);
});
