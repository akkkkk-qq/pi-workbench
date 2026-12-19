import './helpers/isolated-environment.mjs';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import agentWorkspace from '../src/index.ts';
import { ChannelRouter, type ChannelAdapter } from '../src/channel-router.ts';
import { FeishuChannelAdapter, FeishuClient } from '../src/feishu/index.ts';
import { HerdrClient, HerdrError, type CommandRunner } from '../src/herdr.ts';
import {
  CONTROL_PORT_KEY,
  CORE_HANDSHAKE_KEY,
  registerBridgeSilence,
  registerRelayAuthority,
  setActiveTurnOrigin,
} from '../src/internal-control.ts';
import { renderMobileReport } from '../src/mobile-report.mjs';
import { RelayInbox } from '../src/relay-inbox.ts';
import { DEFAULT_SIMPLE_DISPATCH_POLICY } from '../src/simple-dispatch-policy.ts';
import { SimpleDispatchStore } from '../src/simple-dispatch-store.ts';
import { SimpleDispatcher, simpleBlockedSubject, simpleReviewSubject } from '../src/simple-dispatch.ts';
import { UserInteractions } from '../src/user-interactions.ts';
import { registerUserInteractionSurface } from '../src/user-interaction-surface.ts';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

interface FakeAgent {
  name: string;
  pane_id: string;
  agent: string;
  agent_status: string;
  cwd: string;
  terminal_id: string;
  state_change_seq: number;
  interactive_ready: boolean;
  screen: string;
}

function createFakeHerdr(initial: FakeAgent[]) {
  const agents = new Map<string, FakeAgent>(initial.map((a) => [a.pane_id, { ...a }]));
  const find = (target: string) => {
    if (agents.has(target)) return agents.get(target);
    for (const a of agents.values()) if (a.name === target) return a;
    return undefined;
  };
  const runner: CommandRunner = {
    async run(_file, args) {
      const [group, sub] = args;
      if (group === 'agent' && sub === 'list') {
        return { stdout: JSON.stringify({ result: { agents: [...agents.values()] } }), stderr: '' };
      }
      if (group === 'agent' && sub === 'get') {
        const a = find(args[2]!);
        if (!a) throw new HerdrError('agent_not_found', `missing ${args[2]}`);
        return { stdout: JSON.stringify({ result: { agent: a } }), stderr: '' };
      }
      if (group === 'agent' && sub === 'read') {
        const a = find(args[2]!);
        if (!a) throw new HerdrError('agent_not_found', `missing ${args[2]}`);
        return { stdout: a.screen, stderr: '' };
      }
      if (group === 'agent' && sub === 'prompt') {
        const a = find(args[2]!);
        if (!a) throw new HerdrError('agent_not_found', `missing ${args[2]}`);
        a.screen += `\n> ${args[3]}`;
        return { stdout: JSON.stringify({ result: { ok: true } }), stderr: '' };
      }
      throw new Error(`Unexpected herdr call: ${args.join(' ')}`);
    },
  };
  return { client: new HerdrClient(runner), agents };
}

test('飞书端到端派活闭环：Telegram 离线时飞书建任务、阻塞回源、大队列 expireBySubject 与绿色验收卡投递', async () => {
  const root = mkdtempSync(join(tmpdir(), 'feishu-sd-e2e-'));
  const projectDir = join(root, 'project');
  const agentDir = join(root, 'agent');
  const stateRoot = join(root, 'state');
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(stateRoot, { recursive: true });

  const dbPath = join(root, 'workspace.db');
  const store = new SimpleDispatchStore(dbPath);
  const relayInbox = new RelayInbox(dbPath);
  const herdr = createFakeHerdr([{
    name: 'claude-dev',
    pane_id: 'w1:p1',
    agent: 'claude',
    agent_status: 'idle',
    cwd: projectDir,
    terminal_id: 'term-1',
    state_change_seq: 1,
    interactive_ready: true,
    screen: 'ready',
  }]);

  const telegramCalls: string[] = [];
  const feishuRequests: Array<{ url: string; body?: any }> = [];

  const telegramStub: ChannelAdapter = {
    channel: 'telegram',
    isReady: () => false,
    async notifyText(_o, text) {
      telegramCalls.push(`notify:${text}`);
      return { channel: 'telegram', messageId: 'tg-1' };
    },
    async deliverFile() {
      telegramCalls.push('file');
      return { channel: 'telegram', messageId: 'tg-f1', fileName: 'x', sha256: '0', fileSize: 1 };
    },
    async deliverPage() {
      telegramCalls.push('page');
      return { channel: 'telegram', messageId: 'tg-p1', pageUrl: 'https://t' };
    },
    formatBlockedHint: (_o, id) => `可直接用 /reply ${id} <回复> 或 /keys ${id} enter`,
  };

  const feishuClient = new FeishuClient({
    appId: 'cli_e2e',
    appSecret: 'sec_e2e',
    cardMode: 'patch',
    fetchImpl: async (url, init) => {
      const u = String(url);
      if (u.includes('tenant_access_token')) {
        return jsonResponse({ code: 0, tenant_access_token: 'tok_e2e', expire: 7200 });
      }
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      feishuRequests.push({ url: u, body });
      return jsonResponse({ code: 0, data: { message_id: `om_fs_${feishuRequests.length}`, chat_id: 'oc_fs_1' } });
    },
  });

  const router = new ChannelRouter({ defaultChannel: 'telegram' });
  router.register(telegramStub);
  router.register(new FeishuChannelAdapter({ client: feishuClient, isConnected: () => true }));

  const sid = 'sess-feishu-e2e';
  const dispatcher = new SimpleDispatcher({
    store,
    herdr: herdr.client,
    policy: { ...DEFAULT_SIMPLE_DISPATCH_POLICY, enabled: true },
    stateRoot,
    agentDir,
    defaultCwd: () => projectDir,
    relayInbox,
    channelRouter: router,
    getActiveTurnOrigin: () => undefined,
    isInternalTurn: () => true,
  });

  try {
    // 1. 活跃飞书回合建任务 -> 自动记录 origin_channel='feishu' + origin_target
    setActiveTurnOrigin(sid, {
      channel: 'feishu',
      target: { chatId: 'oc_fs_1', rootMessageId: 'om_thread_root_1', openId: 'ou_owner_1' },
    });
    const dispatched = await dispatcher.dispatch({
      task: '修复接口空指针并补充单测',
      kind: 'coding',
      cwd: projectDir,
      deliver: 'text',
    });
    setActiveTurnOrigin(sid, undefined);

    assert.equal(dispatched.task.originChannel, 'feishu');
    assert.equal(dispatched.task.originTarget?.rootMessageId, 'om_thread_root_1');

    // 2. Worker 进入 blocked -> 仅推送飞书话题、提示不含 /reply /keys、Relay 事件带 originChannel='feishu'
    const row = herdr.agents.get('w1:p1')!;
    row.agent_status = 'blocked';
    row.state_change_seq = 2;
    row.screen = 'Allow running tests? [y/n]';
    await dispatcher.tick();

    assert.equal(telegramCalls.length, 0, '飞书任务阻塞绝不能泄漏到 Telegram');
    assert.equal(feishuRequests.length, 1);
    assert.match(feishuRequests[0]!.url, /om_thread_root_1\/reply/);
    const blockedText = JSON.stringify(feishuRequests[0]!.body);
    assert.ok(!blockedText.includes('/reply'), '飞书阻塞提示不得包含 Telegram /reply');
    assert.ok(!blockedText.includes('/keys'), '飞书阻塞提示不得包含 Telegram /keys');

    const blockedEvents = relayInbox.listPendingForChannels(['feishu'], 10);
    assert.equal(blockedEvents.length, 1);
    assert.equal(blockedEvents[0]!.subject, simpleBlockedSubject(dispatched.task.id));
    assert.equal(blockedEvents[0]!.originChannel, 'feishu');
    assert.equal(blockedEvents[0]!.originTarget?.rootMessageId, 'om_thread_root_1');

    // 3. Worker 跑完停下 -> 入队 simple-review 且 originChannel='feishu'
    row.agent_status = 'working';
    row.state_change_seq = 3;
    await dispatcher.tick();
    row.agent_status = 'idle';
    row.state_change_seq = 4;
    await dispatcher.tick();

    const reviewEvents = relayInbox.listPendingForChannels(['feishu'], 10).filter((e) => e.subject === simpleReviewSubject(dispatched.task.id));
    assert.equal(reviewEvents.length, 1);
    assert.equal(reviewEvents[0]!.originChannel, 'feishu');

    // 4. 往 relay_inbox 塞 60 条其他事件（远超旧 recent(50) 上限），验证 accept 走 expireBySubject 彻底清理旧事件
    for (let i = 0; i < 60; i += 1) {
      relayInbox.enqueue({ kind: 'result', subject: `other:${i}`, runId: '1', revision: '1', originChannel: 'telegram' });
    }

    const accepted = await dispatcher.finish({
      taskId: dispatched.task.id,
      action: 'accept',
      summary: '已完成修复并通过单测',
      checks: '核对 git diff 并运行 npm test 通过',
      notifyUser: true,
    });

    assert.equal(accepted.task.status, 'done');
    assert.equal(accepted.task.deliveryState, 'delivered');
    assert.equal(telegramCalls.length, 0, '飞书任务验收交付绝不推 Telegram');
    assert.equal(feishuRequests.length, 2);
    assert.match(feishuRequests[1]!.url, /om_thread_root_1\/reply/);
    const acceptCard = JSON.parse(feishuRequests[1]!.body.content);
    assert.equal(acceptCard.header.template, 'green', '飞书验收交付应展示绿色交付卡片');
    assert.match(JSON.stringify(acceptCard), /已完成修复并通过单测/);

    // 核实超过 50 条后旧的 blocked/review 事件全部被 expireBySubject 失效
    assert.equal(relayInbox.listPendingForChannels(['feishu'], 20).length, 0);
  } finally {
    setActiveTurnOrigin(sid, undefined);
    dispatcher.stop();
    store.close();
    relayInbox.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('飞书文件与页面链接交付：区分 Delivered 与 DeliveryOutcomeUnknownError，且双渠道互不串台', async () => {
  const root = mkdtempSync(join(tmpdir(), 'feishu-sd-deliver-'));
  const projectDir = join(root, 'project');
  const agentDir = join(root, 'agent');
  const stateRoot = join(root, 'state');
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(stateRoot, { recursive: true });

  writeFileSync(join(agentDir, 'page-publishing.json'), JSON.stringify({
    destinations: [{
      destination: 'reports',
      visibility: 'public',
      authorized: true,
      uploadBaseUrl: 'https://upload.example.test/reports/',
      viewBaseUrl: 'https://reports.example.test/reports/',
    }],
  }));

  const dbPath = join(root, 'workspace.db');
  const store = new SimpleDispatchStore(dbPath);
  const herdr = createFakeHerdr([
    { name: 'agy-1', pane_id: 'w1:p1', agent: 'agy', agent_status: 'idle', cwd: projectDir, terminal_id: 't1', state_change_seq: 1, interactive_ready: true, screen: 'ready' },
    { name: 'agy-2', pane_id: 'w1:p2', agent: 'agy', agent_status: 'idle', cwd: projectDir, terminal_id: 't2', state_change_seq: 1, interactive_ready: true, screen: 'ready' },
    { name: 'agy-3', pane_id: 'w1:p3', agent: 'agy', agent_status: 'idle', cwd: projectDir, terminal_id: 't3', state_change_seq: 1, interactive_ready: true, screen: 'ready' },
  ]);

  let simulateUnknownOnNextSend = false;
  let uploadedHtml: Buffer | undefined;
  const feishuCalls: string[] = [];
  const telegramCalls: string[] = [];

  const mockFetch: typeof fetch = async (url, init) => {
    const u = String(url);
    if (u.startsWith('https://upload.example.test/')) {
      uploadedHtml = Buffer.from(init?.body as Uint8Array);
      return new Response('', { status: 200 });
    }
    if (u.startsWith('https://reports.example.test/')) {
      return new Response(new Uint8Array(uploadedHtml ?? Buffer.alloc(0)), { status: 200 });
    }
    if (u.includes('tenant_access_token')) {
      return jsonResponse({ code: 0, tenant_access_token: 'tok_del', expire: 7200 });
    }
    feishuCalls.push(u);
    if (u.endsWith('/im/v1/files')) {
      return jsonResponse({ code: 0, data: { file_key: 'fk_e2e_1' } });
    }
    if (simulateUnknownOnNextSend) {
      simulateUnknownOnNextSend = false;
      throw new Error('network timeout after send');
    }
    return jsonResponse({ code: 0, data: { message_id: `om_del_${feishuCalls.length}`, chat_id: 'oc_fs_del' } });
  };

  const router = new ChannelRouter({ defaultChannel: 'telegram' });
  router.register({
    channel: 'telegram',
    isReady: () => true,
    async notifyText(_o, text) {
      telegramCalls.push(text);
      return { channel: 'telegram', messageId: 'tg-msg-1' };
    },
    async deliverFile() {
      telegramCalls.push('tg-file');
      return { channel: 'telegram', messageId: 'tg-f', fileName: 'x', sha256: '0', fileSize: 1 };
    },
    async deliverPage() {
      telegramCalls.push('tg-page');
      return { channel: 'telegram', messageId: 'tg-p', pageUrl: 'https://t' };
    },
    formatBlockedHint: (_o, id) => `tg:${id}`,
  });
  router.register(new FeishuChannelAdapter({
    client: new FeishuClient({ appId: 'cli_d', appSecret: 'sec_d', fetchImpl: mockFetch }),
    isConnected: () => true,
  }));

  const dispatcher = new SimpleDispatcher({
    store,
    herdr: herdr.client,
    policy: { ...DEFAULT_SIMPLE_DISPATCH_POLICY, enabled: true, maxConcurrent: 4 },
    stateRoot,
    agentDir,
    defaultCwd: () => projectDir,
    channelRouter: router,
    fetch: mockFetch,
    isInternalTurn: () => true,
  });

  try {
    // 1. 飞书 file 投递 -> 成功送达
    const fTask = await dispatcher.dispatch({
      task: '产出汇总文件',
      worker: 'agy-1',
      cwd: projectDir,
      worktree: false,
      deliver: 'file',
      deliverFile: 'summary.txt',
      originChannel: 'feishu',
      originTarget: { chatId: 'oc_fs_del', rootMessageId: 'om_root_file' },
    });
    const summaryPath = join(projectDir, 'summary.txt');
    writeFileSync(summaryPath, 'hello feishu artifact');
    const fDone = await dispatcher.finish({
      taskId: fTask.task.id,
      action: 'accept',
      summary: '文件已核验',
      checks: '已读 summary.txt 确认内容正确',
      artifactPath: summaryPath,
    });
    assert.equal(fDone.task.deliveryState, 'delivered');
    assert.equal(telegramCalls.length, 0);
    assert.ok(feishuCalls.some((u) => u.endsWith('/im/v1/files')));

    // 2. 飞书 html-link 投递 -> 发布回读校验后发绿色链接卡；测试超时时记为 unknown 不重发
    const pTask = await dispatcher.dispatch({
      task: '产出调研页面',
      worker: 'agy-2',
      cwd: projectDir,
      worktree: false,
      deliver: 'html-link',
      deliverFile: 'report.html',
      originChannel: 'feishu',
      originTarget: { chatId: 'oc_fs_del', rootMessageId: 'om_root_page' },
    });
    const htmlPath = join(projectDir, 'report.html');
    writeFileSync(htmlPath, renderMobileReport('# 飞书验收报告\n\n已核验正文内容'));
    simulateUnknownOnNextSend = true;
    const pUnknown = await dispatcher.finish({
      taskId: pTask.task.id,
      action: 'accept',
      summary: 'HTML 已核验',
      checks: '已核对移动端排版与内容',
      artifactPath: htmlPath,
    });
    assert.equal(pUnknown.task.deliveryState, 'unknown', '网络超时必须记为 unknown 防止盲重发');
    await assert.rejects(
      () => dispatcher.finish({ taskId: pTask.task.id, action: 'accept', summary: '重试', checks: '重试', artifactPath: htmlPath }),
      /delivery_state=unknown/,
    );

    // 3. Telegram 来源任务只回 Telegram，0 次调用飞书
    const feishuCountBeforeTg = feishuCalls.length;
    const tgTask = await dispatcher.dispatch({
      task: 'Telegram 任务',
      worker: 'agy-3',
      cwd: projectDir,
      worktree: false,
      deliver: 'text',
      originChannel: 'telegram',
    });
    const tgDone = await dispatcher.finish({
      taskId: tgTask.task.id,
      action: 'accept',
      summary: 'Telegram 任务完成',
      checks: '已验证',
      notifyUser: true,
    });
    assert.equal(tgDone.task.deliveryState, 'delivered');
    assert.equal(telegramCalls.length, 1);
    assert.equal(feishuCalls.length, feishuCountBeforeTg, 'Telegram 任务绝不能投递到飞书');
  } finally {
    dispatcher.stop();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('user-interaction-surface 在未配置 telegram.json 时仍正常通过飞书投递 send_to_user 并支持按钮回执', async () => {
  const root = mkdtempSync(join(tmpdir(), 'feishu-ui-surface-'));
  const dbPath = join(root, 'ui.db');
  const inbox = new RelayInbox(dbPath);
  const store = new UserInteractions(dbPath, inbox, () => true);

  const feishuSent: Array<{ url: string; body: any }> = [];
  const feishuClient = new FeishuClient({
    appId: 'cli_ui',
    appSecret: 'sec_ui',
    fetchImpl: async (url, init) => {
      const u = String(url);
      if (u.includes('tenant_access_token')) {
        return jsonResponse({ code: 0, tenant_access_token: 'tok_ui', expire: 7200 });
      }
      feishuSent.push({ url: u, body: JSON.parse(String(init?.body ?? '{}')) });
      return jsonResponse({ code: 0, data: { message_id: `om_ui_${feishuSent.length}`, chat_id: 'oc_ui_1' } });
    },
  });

  const router = new ChannelRouter({ defaultChannel: 'telegram' });
  router.register(new FeishuChannelAdapter({ client: feishuClient, isConnected: () => true }));

  const errors: string[] = [];
  let tool: any;
  const surface = registerUserInteractionSurface(
    { registerTool(t: any) { tool = t; } } as any,
    store,
    root, // 故意不放 telegram.json！
    {
      ready: () => true,
      session: () => 'sess-ui',
      goal: () => ({ activeRunId: 'run-1', status: 'running' }),
      error: (msg) => errors.push(msg),
      channelRouter: router,
      resolveOrigin: () => ({ channel: 'feishu', target: { chatId: 'oc_ui_1', rootMessageId: 'om_ui_root' } }),
    },
  );

  try {
    surface.attach();
    assert.equal(errors.length, 0, '注册飞书渠道后缺少 telegram.json 不应报错');

    const ctx = { sessionManager: { getSessionId: () => 'sess-ui' } };
    const first = await tool.execute(
      'call-1',
      {
        key: 'confirm-deploy',
        task_id: 't-fs-ui',
        kind: 'approval',
        question: '是否继续执行本次发布？',
        continuation: '批准后执行发布脚本',
        action: '运行 release.ps1 --dry-run=false',
      },
      undefined,
      undefined,
      ctx,
    );
    // 重复调用同一 key 幂等不重复发消息
    await tool.execute(
      'call-2',
      {
        key: 'confirm-deploy',
        task_id: 't-fs-ui',
        kind: 'approval',
        question: '是否继续执行本次发布？',
        continuation: '批准后执行发布脚本',
        action: '运行 release.ps1 --dry-run=false',
      },
      undefined,
      undefined,
      ctx,
    );

    assert.equal(feishuSent.length, 1);
    assert.match(feishuSent[0]!.url, /om_ui_root\/reply/);
    const card = JSON.parse(feishuSent[0]!.body.content);
    assert.match(JSON.stringify(card), /运行 release\.ps1/);
    assert.match(JSON.stringify(card), /同意这次操作/);

    // 飞书卡片按钮回执推进 UserInteractions 状态并入队 Relay（必须带 originChannel='feishu' 与 originTarget）
    const requestId = first.details.id as string;
    assert.equal(surface.answerFromChannel(requestId, 'approve', 'feishu-card:approve'), true);
    assert.equal(surface.answerFromChannel(requestId, 'approve', 'feishu-card:approve'), false, '重复点击幂等');
    assert.equal(store.get(requestId)?.answer, 'approve');
    assert.equal(store.get(requestId)?.originChannel, 'feishu');
    assert.equal(store.get(requestId)?.originTarget?.rootMessageId, 'om_ui_root');

    const fsPending = inbox.listPendingForChannels(['feishu'], 10);
    assert.equal(fsPending.length, 1, '纯飞书环境下交互回执必须落入 feishu 通道待派发队列');
    assert.equal(fsPending[0]?.originChannel, 'feishu');
    assert.equal(fsPending[0]?.originTarget?.chatId, 'oc_ui_1');
    assert.equal(fsPending[0]?.originTarget?.rootMessageId, 'om_ui_root');
    assert.equal(inbox.listPendingForChannels(['telegram'], 10).length, 0, '飞书交互回执绝不能错误归属 telegram 通道');
  } finally {
    surface.dispose();
    store.close();
    inbox.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('真实 agentWorkspace 入口：Relay sendUserMessage 触发 source=extension input 时不自撤控制权，事件顺利消费不掉入 needs_attention', async () => {
  const root = mkdtempSync(join(tmpdir(), 'feishu-p01-relay-'));
  const dbPath = join(root, 'workspace.db');
  const prevRole = process.env.PI_AGENT_WORKSPACE_ROLE;
  const prevWorkDb = process.env.PI_AGENT_WORKSPACE_DB;
  const prevDelDb = process.env.PI_AGENT_DELIVERY_DB;
  const rootGlobal = globalThis as unknown as Record<symbol, any>;
  const prevHandshake = rootGlobal[CORE_HANDSHAKE_KEY];

  // 预置一条飞书来源 waiting_review 任务及其待唤醒 simple-review Relay 事件
  let seededEventId = '';
  {
    const seedStore = new SimpleDispatchStore(dbPath);
    const seedInbox = new RelayInbox(dbPath);
    try {
      const task = seedStore.createTask({
        title: '验证 Relay extension 输入不自撤',
        task: '检查飞书任务自动唤醒',
        kind: 'coding',
        cwd: root,
        sourceCwd: root,
        workerKind: 'claude',
        workerName: 'claude-p01',
        paneId: 'w1:p99',
        workerCreated: false,
        maxReworks: 2,
        deliverMode: 'text',
        originChannel: 'feishu',
        originTarget: { chatId: 'oc_p01', rootMessageId: 'om_p01' },
      });
      seedStore.markWaitingReview(task.id, 'idle', 2);
      seededEventId = seedInbox.enqueue({
        kind: 'result',
        subject: simpleReviewSubject(task.id),
        runId: String(task.round),
        revision: 'r1:a1',
        originChannel: 'feishu',
        originTarget: { chatId: 'oc_p01', rootMessageId: 'om_p01' },
      });
    } finally {
      seedStore.close();
      seedInbox.close();
    }
  }

  const disposeSilence = registerBridgeSilence('feishu', { loaded: true, silent: true });
  const disposeAuthority = registerRelayAuthority('feishu', () => ({
    channel: 'feishu',
    pid: process.pid,
    profile: 'default',
    sessionId: 'sess-p01',
    generation: 'gen-p01',
    epoch: 1,
    leafId: 'leaf-p01',
    targetKey: 'feishu:default',
    idle: true,
  }));

  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  let resolveDispatched!: () => void;
  const dispatched = new Promise<void>((resolve) => { resolveDispatched = resolve; });
  let capCheckResult: boolean | undefined;
  let capActivateResult: boolean | undefined;
  let sendUserCalls = 0;

  const sessionCtx = {
    mode: 'tui',
    isIdle: () => true,
    hasPendingMessages: () => false,
    abort: () => {},
    shutdown: () => {},
    ui: { setStatus: () => {} },
    sessionManager: {
      getSessionId: () => 'sess-p01',
      getSessionFile: () => '',
      getSessionDir: () => root,
      getLeafId: () => 'leaf-p01',
    },
  };

  const pi = {
    registerTool() {},
    appendEntry() {},
    sendMessage() {},
    on(event: string, handler: (event: any, ctx: any) => any) {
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
      sendUserCalls += 1;
      // 模拟真实 Pi 1.4.0 顺序：先向全部 pi.on('input') 派发 source='extension'，再核验 controlPort 能力凭证
      for (const fn of [...(handlers.get('input') ?? [])]) {
        fn({ type: 'input', text: 'internal relay', source: 'extension' }, sessionCtx);
      }
      const port = rootGlobal[CONTROL_PORT_KEY];
      const cap = port?.take?.(content);
      assert.ok(cap, 'Relay sendUserMessage 必须携带有效的 InternalCapability');
      capCheckResult = cap.check();
      if (capCheckResult) {
        capActivateResult = cap.activate();
      }
      resolveDispatched();
    },
  } as unknown as ExtensionAPI;

  try {
    process.env.PI_AGENT_WORKSPACE_ROLE = 'main';
    process.env.PI_AGENT_WORKSPACE_DB = dbPath;
    process.env.PI_AGENT_DELIVERY_DB = dbPath;
    // 故意设置 bridge: false，验证纯飞书环境（无 Telegram 桥接）即可激活可信 Relay
    rootGlobal[CORE_HANDSHAKE_KEY] = { session: true, agent: true, loop: true, bridge: false };

    await agentWorkspace(pi);
    for (const fn of [...(handlers.get('session_start') ?? [])]) {
      await fn({}, sessionCtx);
    }

    await Promise.race([
      dispatched,
      new Promise((_, reject) => setTimeout(() => reject(new Error('等待 Relay sendUserMessage 超时')), 3000)),
    ]);

    assert.equal(sendUserCalls, 1);
    assert.equal(capCheckResult, true, 'source=extension 的内部 input 事件绝不能自撤 controlEpoch 导致 cap.check() 失败');
    assert.equal(capActivateResult, true, '通过 check() 后必须能正常 activate() 进入内部控制回合');

    const verifyInbox = new RelayInbox(dbPath);
    try {
      const ev = verifyInbox.get(seededEventId);
      assert.equal(ev?.state, 'consumed', 'Relay 事件应被正常消费，绝不掉入 needs_attention');
    } finally {
      verifyInbox.close();
    }

    // 对照验证：真实前台用户输入（source='interactive'）仍必须正常触发抢占撤销
    for (const fn of [...(handlers.get('input') ?? [])]) {
      fn({ type: 'input', text: '用户插话', source: 'interactive' }, sessionCtx);
    }
    const portAfterUser = rootGlobal[CONTROL_PORT_KEY];
    assert.equal(portAfterUser?.internal?.('sess-p01'), false, '真实前台用户 input 必须立即撤销内部控制权');
  } finally {
    for (const fn of [...(handlers.get('session_shutdown') ?? [])]) {
      try { await fn({}, sessionCtx); } catch { /* ignore */ }
    }
    const wdSlot = rootGlobal[Symbol.for('pi-agent-workspace.delivery-watchdog')];
    try { await wdSlot?.active?.stop?.(); } catch { /* ignore */ }
    disposeAuthority();
    disposeSilence();
    if (prevHandshake === undefined) delete rootGlobal[CORE_HANDSHAKE_KEY];
    else rootGlobal[CORE_HANDSHAKE_KEY] = prevHandshake;
    if (prevRole === undefined) delete process.env.PI_AGENT_WORKSPACE_ROLE;
    else process.env.PI_AGENT_WORKSPACE_ROLE = prevRole;
    if (prevWorkDb === undefined) delete process.env.PI_AGENT_WORKSPACE_DB;
    else process.env.PI_AGENT_WORKSPACE_DB = prevWorkDb;
    if (prevDelDb === undefined) delete process.env.PI_AGENT_DELIVERY_DB;
    else process.env.PI_AGENT_DELIVERY_DB = prevDelDb;
    rmSync(root, { recursive: true, force: true });
  }
});
