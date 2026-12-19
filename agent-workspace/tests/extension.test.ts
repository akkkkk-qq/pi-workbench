import './helpers/isolated-environment.mjs';
import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { TelegramExtensionCommandRegistration } from '@llblab/pi-telegram/commands';
import {createHash} from 'node:crypto';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import agentWorkspace from "../src/index.ts";
import { DeliveryProtocol } from "../src/delivery-protocol.ts";
import { WorkStore } from "../src/store.ts";
import { DeliveryWatchdog } from "../src/watchdog.ts";
import { HerdrGoals } from '../src/herdr-goals.ts';
import { GoalOrchestrator } from '../src/goal-orchestrator.ts';
import {ExternalEventStore} from '../src/external-events.ts';
import {WORKBENCH_PUBLICATION_SOURCE} from '../src/webhook-signature.ts';
import {WORKBENCH_MENU} from '../src/telegram-menu.ts';
import {renderMobileReport} from '../src/mobile-report.mjs';

function telegramCommands() {
  return (globalThis as unknown as {
    __piTelegramCommandRegistry__: { commands: Map<string, TelegramExtensionCommandRegistration> };
  }).__piTelegramCommandRegistry__.commands;
}

test('目标和任务命令在每次扩展加载后可用，关闭时全部注销', async () => {
  const names = [
    'cancelgoal', 'recovergoal', 'delivergoal', 'goal', 'closegoal', 'terminategoal', 'startgoal', 'goalstatus',
    'work', 'use', 'say', 'to', 'task', 'blocked', 'reply', 'keys', 'cancel', 'agents', 'delegate',
  ];
  for (let load = 0; load < 2; load++) {
    await attemptLoad({ failOn: null }, async ({ handlers, caught }) => {
      assert.equal(caught, undefined);
      const commands = telegramCommands();
      try {
        for (const name of names) assert.ok(commands.has(name), name);
        for (const name of ['goalstatus', 'task']) {
          const replies: string[] = [];
          await commands.get(name)!.handler({
            name, args: '', reply: async text => { replies.push(text); },
            enqueuePrompt: async () => assert.fail('参数缺失时不应启动模型'),
          });
          assert.equal(replies.length, 1);
          assert.ok(replies[0].startsWith(`用法：/${name} `));
        }
      } finally {
        await handlers.get('session_shutdown')?.();
      }
      for (const name of names) assert.equal(telegramCommands().has(name), false, name);
    });
  }
});

test('recovergoal directly reconciles its registered Herdr source without model execution instructions',async()=>{
  const originalHerdr=HerdrGoals.prototype.reconcile,originalFinite=GoalOrchestrator.prototype.recover;
  const originalGet=DeliveryProtocol.prototype.getGoal,originalOwns=DeliveryProtocol.prototype.isHerdrGoal;
  const goal={id:'registered-herdr-test',status:'executed',activeRunId:'current-run',reviewPolicy:{strategy:'main-pi-review'}} as ReturnType<DeliveryProtocol['getGoal']>;
  let reconciles=0,finiteRecoveries=0;
  HerdrGoals.prototype.reconcile=async()=>{reconciles++;return goal;};
  GoalOrchestrator.prototype.recover=async()=>{finiteRecoveries++;throw Error('Wrong finite source');};
  DeliveryProtocol.prototype.getGoal=function(id){return id===goal.id?goal:originalGet.call(this,id);};
  DeliveryProtocol.prototype.isHerdrGoal=function(id){return id===goal.id||originalOwns.call(this,id);};
  try {
    await attemptLoad({failOn:null},async ({handlers})=>{
      const replies:string[]=[],prompts:string[]=[];
      await telegramCommands().get('recovergoal')!.handler({name:'recovergoal',args:goal.id,reply:async(text:string)=>{replies.push(text);},enqueuePrompt:async(text:string)=>{prompts.push(text);}});
      assert.equal(reconciles,1,'the actual slash command must reconcile the registered Herdr execution');
      assert.equal(finiteRecoveries,0);assert.deepEqual(prompts,[],'recovery does not ask the model to restart a Coder');
      assert.match(replies.join('\n'),/主.*验收/);
      await handlers.get('session_shutdown')?.();
    });
  } finally {
    HerdrGoals.prototype.reconcile=originalHerdr;GoalOrchestrator.prototype.recover=originalFinite;
    DeliveryProtocol.prototype.getGoal=originalGet;DeliveryProtocol.prototype.isHerdrGoal=originalOwns;
  }
});

interface WatchdogSlot { active?: { stop(): Promise<void> } }

function watchdogSlot(): WatchdogSlot | undefined {
  return (globalThis as unknown as Record<symbol, WatchdogSlot | undefined>)[
    Symbol.for("pi-agent-workspace.delivery-watchdog")
  ];
}

/**
 * A stray owner would make the next load's takeover wait on it, turning one failing test into
 * a hung file. This runs after the assertions, so it cleans up without masking a failure.
 */
test.afterEach(async () => {
  await watchdogSlot()?.active?.stop();
});

interface LoadAttempt {
  /** Every resource release, in the order it happened. */
  released: string[];
  /** What the shared log sink received, when it was allowed to work. */
  stderr: string[];
  handlers: Map<string, () => unknown>;
  /** Whatever the factory rejected with, or undefined if it resolved. */
  caught: unknown;
  /** The exact object the injected registration failure threw. */
  originalError: Error;
}

/**
 * Runs the factory with the databases in memory, every resource release recorded and every
 * prototype patch restored afterwards.
 *
 * - `failOn` names the tool registration that throws; `null` loads successfully.
 * - `breakCleanup` makes the watchdog's `stop()` throw, breaking one cleanup step.
 * - `logThrows` makes the shared log sink throw, the way a closed stderr would.
 */
async function attemptLoad(
  options: { failOn?: string | null; breakCleanup?: boolean; logThrows?: boolean; role?: string } = {},
  /**
   * Runs while the instrumentation is still installed. A shutdown driven from the test body
   * happens after the load settled, so it would otherwise be measured with the real
   * prototypes and record nothing.
   */
  during?: (attempt: LoadAttempt) => Promise<void>,
): Promise<LoadAttempt> {
  const failOn = options.failOn === undefined ? "mail_read" : options.failOn;
  const released: string[] = [];
  const stderr: string[] = [];
  const handlers = new Map<string, () => unknown>();
  const storeClose = WorkStore.prototype.close;
  const deliveryClose = DeliveryProtocol.prototype.close;
  const watchdogStop = DeliveryWatchdog.prototype.stop;
  const previousWrite = process.stderr.write;
  const previousPath = process.env.PI_AGENT_WORKSPACE_DB;
  const previousDeliveryPath = process.env.PI_AGENT_DELIVERY_DB;
  const previousRole = process.env.PI_AGENT_WORKSPACE_ROLE;
  if (options.role === 'interactive') delete process.env.PI_AGENT_WORKSPACE_ROLE;
  else process.env.PI_AGENT_WORKSPACE_ROLE = options.role ?? 'main';
  process.env.PI_AGENT_WORKSPACE_DB = ":memory:";
  process.env.PI_AGENT_DELIVERY_DB = ":memory:";
  WorkStore.prototype.close = function () { released.push("store"); return storeClose.call(this); };
  DeliveryProtocol.prototype.close = function () { released.push("delivery"); return deliveryClose.call(this); };
  DeliveryWatchdog.prototype.stop = function () {
    if (options.breakCleanup) throw new Error("injected cleanup failure");
    released.push("watchdog");
    return watchdogStop.call(this);
  };
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr.push(String(chunk));
    if (options.logThrows) throw new Error("stderr unavailable");
    return true;
  }) as typeof process.stderr.write;

  const originalError = new Error("injected registration failure");
  const pi = {
    registerTool(tool: { name: string }) {
      if (tool.name === failOn) throw originalError;
    },
    on(event: string, handler: () => unknown) { handlers.set(event, handler); },
  } as unknown as ExtensionAPI;

  const attempt: LoadAttempt = {
    released, stderr, handlers, caught: undefined, originalError,
  };
  try {
    try {
      await agentWorkspace(pi);
    } catch (error) {
      attempt.caught = error;
    }
    if (during) await during(attempt);
  } finally {
    WorkStore.prototype.close = storeClose;
    DeliveryProtocol.prototype.close = deliveryClose;
    DeliveryWatchdog.prototype.stop = watchdogStop;
    process.stderr.write = previousWrite;
    if (previousPath === undefined) delete process.env.PI_AGENT_WORKSPACE_DB;
    else process.env.PI_AGENT_WORKSPACE_DB = previousPath;
    if (previousDeliveryPath === undefined) delete process.env.PI_AGENT_DELIVERY_DB;
    else process.env.PI_AGENT_DELIVERY_DB = previousDeliveryPath;
    if (previousRole === undefined) delete process.env.PI_AGENT_WORKSPACE_ROLE;
    else process.env.PI_AGENT_WORKSPACE_ROLE = previousRole;
  }
  return attempt;
}

test("a factory failure after the watchdog started releases everything without session_shutdown", async () => {
  const { released, stderr, handlers, caught, originalError } = await attemptLoad();

  assert.equal(caught, originalError);
  // The Pi loader discards an extension whose factory threw, so this handler is registered
  // but never invoked — cleanup had to happen on the failure path itself.
  assert.ok(handlers.has("session_shutdown"));
  assert.ok(stderr.some(line => line.includes("dispose: complete")), stderr.join(""));
  assert.deepEqual(released, ["watchdog", "delivery", "store"],
    "every acquired resource must be released, and the watchdog before the connections it can still write to");
  assert.equal(watchdogSlot()?.active, undefined, "no watchdog may still own the process-wide slot");
});

test("a failing cleanup step neither masks the initialization error nor skips the other resources", async () => {
  const { released, stderr, caught, originalError } = await attemptLoad({ breakCleanup: true });

  assert.equal(caught, originalError);
  assert.deepEqual(released, ["delivery", "store"], "the steps after the broken one must still have run");
  assert.ok(stderr.some(line => line.includes('dispose step "watchdog" failed: injected cleanup failure')), stderr.join(""));
});

test("an initialization failure releases every resource even when the log sink itself fails", async () => {
  const { released, caught, originalError } = await attemptLoad({ logThrows: true });

  // The reported error must still be the original object, not the reporting failure.
  assert.equal(caught, originalError);
  assert.deepEqual(released, ["watchdog", "delivery", "store"],
    "a broken log sink must not skip releasing anything that was acquired");
  assert.equal(watchdogSlot()?.active, undefined);
});

test("a failing log sink does not skip the cleanup steps after a broken one", async () => {
  const { released, caught, originalError } = await attemptLoad({ breakCleanup: true, logThrows: true });

  assert.equal(caught, originalError);
  assert.deepEqual(released, ["delivery", "store"],
    "the steps after the broken one must still run even though reporting it failed");
});

test("a failing log sink does not stop the shutdown cleanup, and a repeated shutdown reuses it", async () => {
  const { released, caught } = await attemptLoad({ failOn: null, logThrows: true }, async ({ handlers }) => {
    const shutdown = handlers.get("session_shutdown")!;
    // Both calls must resolve to the one shared cleanup; a second close() would push a second
    // entry, and a throw from the handler would be swallowed by the event emitter.
    await Promise.all([shutdown(), shutdown()]);
  });

  assert.equal(caught, undefined, "the load itself must succeed");
  assert.deepEqual(released, ["watchdog", "delivery", "store"],
    "cleanup must run exactly once, even though reporting it failed");
  assert.equal(watchdogSlot()?.active, undefined);
});

test("registers Pi tools and replaces presentation safely across session starts", async () => {
  const tools: Array<{ name: string; parameters?: any; execute?: Function }> = [];
  const handlers = new Map<string, (ctx?: unknown) => unknown>();
  const previousPath = process.env.PI_AGENT_WORKSPACE_DB;
  const previousDeliveryPath = process.env.PI_AGENT_DELIVERY_DB;
  const previousRole = process.env.PI_AGENT_WORKSPACE_ROLE;
  const previousDispatchMode = process.env.PI_AGENT_DISPATCH_MODE;
  process.env.PI_AGENT_WORKSPACE_ROLE = 'main';
  process.env.PI_AGENT_WORKSPACE_DB = ":memory:";
  process.env.PI_AGENT_DELIVERY_DB = ":memory:";
  process.env.PI_AGENT_DISPATCH_MODE = "legacy";

  const pi = {
    registerTool(tool: { name: string }) {
      tools.push(tool);
    },
    on(event: string, handler: (ctx?: unknown) => unknown) {
      handlers.set(event, handler);
    },
  } as unknown as ExtensionAPI;
  // A minimal session context: the relay attaches to the live session on session_start and
  // registers its two tools there, so the surface is only complete once this has run.
  const sessionContext = {
    isIdle: () => true,
    hasPendingMessages: () => false,
    sessionManager: { getSessionId: () => "session-test" },
  };

  try {
    // The Pi loader awaits the factory (`await factory(load.api)` in its loader) before the
    // extension is considered loaded, so registrations made after an internal await are part
    // of the extension and a caller that does not await would test a half-built extension.
    await agentWorkspace(pi);
    assert.deepEqual(tools.map((tool) => tool.name), [
      "ego_task_binding", "coordination_anchor", "worker_list", "dispatch", "worker_tell", "task_status", "task_finish", "send_to_user",
      "followup_create",
      "followup_list",
      "followup_amend",
      "followup_pause",
      "followup_resume",
      "followup_close",
      "followup_execution_schedule",
      "followup_execution_authorize",
      "followup_execution_revoke",
      "followup_execution_status",
      "followup_check_execute",
      "followup_check_begin",
      "followup_check_finish",
      "goal_review_begin",
      "goal_review_submit",
      "goal_review_retry",
      "goal_review_revise",
      // 执行中断核查：领取证据与提交持久处置（continue/wait/escalate）。
      "goal_recovery_begin",
      "goal_recovery_submit",
      "delivery_goal_recover",
      "delivery_workspace_archive",
      "delivery_goal_execute",
      // 新后台任务的默认派活入口：任务文件 → 常驻 Herdr Worker。
      "delivery_task_dispatch",
      "task_run_record",
      "delivery_goal_amend",
      "delivery_goal_cancel",
      "delivery_goal_terminate",
      "delivery_goal_deliver",
      "delivery_goal_create",
      "delivery_goal_status",
      "work_history",
      "herdr_agents",
      "herdr_delegate",
      // Coordinator loop: async delegation, external observation, and relay inspection.
      "herdr_task_handoff",
      "herdr_delegate_async",
      "delegation_observe",
      "relay_status",
      "reminder_create",
      "reminder_list",
      "reminder_cancel",
      "task_schedule_list",
      "task_schedule_cancel",
      "mail_list",
      "mail_read",
      "mail_thread",
      "mail_draft_create",
      "mail_send",
      "mail_outbox_status",
      "mail_followup_create",
      "mail_followup_list",
      "mail_followup_cancel",
      "mail_status",
      // 外部事件入口：只读查询先注册，写操作只在主 Pi 注册。
      "external_event_status",
      "external_event_list",
      "external_event_get",
      "application_list",
      "application_get",
      "service_account_list",
      "external_event_ignore",
      "application_decide",
      "service_account_register",
      "service_account_rotate",
      "service_account_revoke",
      "computer_use_capabilities",
      "visual_qa_record",
    ]);
    assert.ok(handlers.has("session_shutdown"));
    const taskSnapshot=(handlers.get('before_agent_start') as Function)({systemPrompt:'base'});
    assert.deepEqual(JSON.parse(taskSnapshot.message.content.split('\n').slice(1).join('\n')),{anchor:null,goal:null,tasks:[],queue:[],interactions:[]},
      '实际主入口必须提供无任务快照，避免模型为确认无任务再查一轮');
    const create = tools.find(tool => tool.name === 'delivery_goal_create')!;
    assert.equal(tools.some(tool=>tool.name==='goal_review_upgrade'),false);
    assert.equal(create.parameters.properties.review_strategy.const,'main-pi-review');
    await assert.rejects(create.execute!('obsolete-reviewer',{
      title:'旧专审调用',instruction:'不应创建目标',acceptance:['实际检查'],review_strategy:'independent-reviewer',review_reason:'旧提示',
    }),/统一由主 Agent 验收/);
    const created = await create.execute!('test-create', {
      title: 'one rework', instruction: 'research', acceptance: ['sources checked'], max_reworks: 1,
    });
    assert.equal(created.details.goal.maxReworks, 1, 'explicit rework limit reaches persistence');
    assert.equal(created.details.goal.reviewPolicy.strategy,'main-pi-review','new formal tasks default to main acceptance');
    assert.equal(created.details.goal.acceptance[0].id,'item-1','criterion ID is persisted');
    const anchorTool=tools.find(tool=>tool.name==='coordination_anchor')!;
    await anchorTool.execute!('set',{action:'set',goal_id:created.details.goal.id,text:'仅修改已确认范围'});
    await anchorTool.execute!('note',{action:'note',text:'保留用户补充，不重新调查已确认事实'});
    const activeSnapshot=(handlers.get('before_agent_start') as Function)({systemPrompt:'base'});
    const active=JSON.parse(activeSnapshot.message.content.split('\n').slice(1).join('\n'));
    assert.equal(active.goal.id,created.details.goal.id);
    assert.equal(active.goal.status,'planning');
    assert.equal(active.anchor.notes[0].text,'保留用户补充，不重新调查已确认事实');
    assert.ok(!('instruction' in active.goal)&&!('acceptance' in active.goal)&&!('verification' in active.goal)&&!('delivery' in active.goal),
      '主入口实际注入精简快照，完整标准和证据仍从工具读取');
    const independent=await create.execute!('independent', {
      title:'独立任务',instruction:'不覆盖仍在规划中的目标',acceptance:['独立记录'],
    });
    assert.notEqual(independent.details.goal.id,created.details.goal.id);
    const cancel=tools.find(tool=>tool.name==='delivery_goal_cancel')!;
    await assert.rejects(cancel.execute!('cancel-before-run',{goal_id:created.details.goal.id}),/前台用户回合/);
    assert.equal(create.parameters.properties.max_reworks.type, 'integer');
    assert.equal(create.parameters.properties.delivery_file_name.type, 'string');
    const defaultGoal = await create.execute!('test-default', {
      title: 'default', instruction: 'research', acceptance: ['sources checked'],
    });
    assert.equal(defaultGoal.details.goal.maxReworks, 2);
    await anchorTool.execute!('set-next',{action:'set',goal_id:defaultGoal.details.goal.id,text:'下一目标'});
    await assert.rejects(cancel.execute!('cancel-next-before-run',{goal_id:defaultGoal.details.goal.id}),/前台用户回合/);
    const cancelledSnapshot=(handlers.get('before_agent_start') as Function)({systemPrompt:'base'});
    const retained=JSON.parse(cancelledSnapshot.message.content.split('\n').slice(1).join('\n'));
    assert.equal(retained.goal.id,defaultGoal.details.goal.id);
    assert.equal(retained.goal.status,'planning','未经用户授权的取消必须保留原任务及关联');
    assert.ok(handlers.has("session_start"));
    await (handlers.get("session_start") as Function)?.({}, sessionContext);
    assert.ok(!tools.some((tool) => tool.name === "task_event_finish"), "unverified production relay must remain inactive");
    const before = tools.length;
    await (handlers.get("session_start") as Function)?.({}, sessionContext);
    assert.equal(tools.length, before, "session reload does not activate an unverified relay");
    await handlers.get("session_shutdown")?.();
  } finally {
    await handlers.get("session_shutdown")?.();
    if (previousRole === undefined) delete process.env.PI_AGENT_WORKSPACE_ROLE;
    else process.env.PI_AGENT_WORKSPACE_ROLE = previousRole;
    if (previousDispatchMode === undefined) delete process.env.PI_AGENT_DISPATCH_MODE;
    else process.env.PI_AGENT_DISPATCH_MODE = previousDispatchMode;
    if (previousPath === undefined) delete process.env.PI_AGENT_WORKSPACE_DB;
    else process.env.PI_AGENT_WORKSPACE_DB = previousPath;
    if (previousDeliveryPath === undefined) delete process.env.PI_AGENT_DELIVERY_DB;
    else process.env.PI_AGENT_DELIVERY_DB = previousDeliveryPath;
  }
});

test("plain pi loads tools without starting any background interval", async () => {
  const original = globalThis.setInterval;
  let intervals = 0;
  globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
    intervals++;
    return original(...args);
  }) as typeof setInterval;
  try {
    const result = await attemptLoad({ failOn: null, role: 'interactive' }, async ({ handlers }) => {
      assert.equal(watchdogSlot()?.active, undefined);
      await handlers.get('session_shutdown')?.();
    });
    assert.equal(result.caught, undefined);
    assert.equal(intervals, 0, 'watchdog, recovery, scheduler, mail and delegation polling must all stay off');
  } finally { globalThis.setInterval = original; }
});

test("accepted page delivery reports its first verified publication through the real loopback webhook", async () => {
  const agentDir = process.env.PI_CODING_AGENT_DIR!;
  const deliveryPath = join(agentDir, 'wired-delivery.db');
  const eventsPath = join(agentDir, 'wired-events.db');
  const workspacePath = join(agentDir, 'wired-workspace.db');
  const pageRoot = mkdtempSync(join(tmpdir(), 'wired-page-'));
  const artifactPath = join(pageRoot, 'report.html');
  const pageHtml = renderMobileReport('# 已验收报告\n\n真实内容\n\n| 项目 | 证据 |\n| --- | --- |\n| A | 完成 |');
  writeFileSync(artifactPath, pageHtml);
  writeFileSync(join(agentDir, 'telegram.json'), JSON.stringify({profiles: {default: {botToken: 'fixture-token', allowedUserId: 123}}}));
  writeFileSync(join(agentDir, 'page-publishing.json'), JSON.stringify({destinations: [{
    destination: 'reports', visibility: 'public', authorized: true,
    uploadBaseUrl: 'https://upload.example.test/reports/', viewBaseUrl: 'https://reports.example.test/reports/',
  }]}));

  const savedEnv = new Map<string, string | undefined>();
  const env: Record<string, string> = {
    PI_AGENT_WORKSPACE_ROLE: 'main',
    PI_AGENT_DISPATCH_MODE: 'legacy',
    PI_AGENT_WORKSPACE_DB: workspacePath,
    PI_AGENT_DELIVERY_DB: deliveryPath,
    PI_AGENT_EVENTS_DB: eventsPath,
    PI_AGENT_WEBHOOK_ENABLED: '1',
    PI_AGENT_WEBHOOK_SECRET: `fixture-${'w'.repeat(48)}`,
    PI_AGENT_WEBHOOK_PORT: '0',
    PI_AGENT_EXTERNAL_EVENT_INTERVAL_MS: '200',
  };
  for (const [key, value] of Object.entries(env)) {
    savedEnv.set(key, process.env[key]);
    process.env[key] = value;
  }

  // 只拦截测试需要的三个端点；其余地址一律拒绝，证明真实运行不会在这里出网。
  const sent: Array<{chatId: number; text: string}> = [];
  const previousFetch = globalThis.fetch;
  globalThis.fetch = (async (input: unknown, init?: {method?: string; body?: unknown}) => {
    const url = typeof input === 'string' ? input : String((input as {url?: unknown}).url);
    const method = String(init?.method ?? 'GET').toUpperCase();
    if (url.startsWith('https://upload.example.test/') && method === 'PUT') return new Response('', {status: 201});
    if (url.startsWith('https://reports.example.test/')) return new Response(pageHtml, {headers: {'content-type': 'text/html; charset=utf-8'}});
    if (url.startsWith('https://api.telegram.org/')) {
      const endpoint = url.slice('https://api.telegram.org/'.length);
      if (endpoint.endsWith('/getMyCommands')) return Response.json({ok: true, result: WORKBENCH_MENU.map(item => ({command: item.command}))});
      if (endpoint.endsWith('/sendMessage')) {
        const body = JSON.parse(String(init?.body)) as {chat_id: number; text: string};
        sent.push({chatId: body.chat_id, text: body.text});
        return Response.json({ok: true, result: {message_id: 9001, chat: {id: body.chat_id}, text: body.text}});
      }
      return Response.json({ok: true, result: true});
    }
    throw Error(`测试环境不允许真实出网：${url}`);
  }) as typeof fetch;

  type ToolResult = {content: Array<{text: string}>; details?: unknown; isError?: boolean};
  const tools: Array<{name: string; execute?: (id: string, params: Record<string, unknown>) => Promise<ToolResult>}> = [];
  const handlers = new Map<string, (ctx?: unknown) => unknown>();
  const pi = {
    registerTool(tool: {name: string}) { tools.push(tool as (typeof tools)[number]); },
    on(event: string, handler: (ctx?: unknown) => unknown) { handlers.set(event, handler); },
  } as unknown as ExtensionAPI;

  try {
    await agentWorkspace(pi);
    // 目标在加载之后创建，避免与监控器启动时的首个 tick 竞争自动投递。
    const setup = new DeliveryProtocol(deliveryPath);
    let goalId = '', runId = '';
    try {
      const goal = setup.createGoal({title: '公开报告', instruction: '生成报告', acceptance: [{text: '可读'}], deliveryFileName: 'report.html', pageDelivery: {destination: 'reports', visibility: 'public'}});
      goalId = goal.id;
      const run = setup.startRun(goal.id, 'wired', pageRoot);
      runId = run.activeRunId!;
      setup.submitRun(goal.id, runId, {summary: '报告', artifacts: [artifactPath]});
      setup.recordAcceptanceForFixture(goal.id, true, '读取最终 HTML', runId);
    } finally { setup.close(); }

    const deliver = tools.find(tool => tool.name === 'delivery_goal_deliver')!;
    const result = await deliver.execute!('wired-delivery', {goal_id: goalId});
    assert.equal(result.isError, undefined, JSON.stringify(result.details));
    assert.match(result.content[0]!.text, /报告链接已发送/);

    const digest = createHash('sha256').update(readFileSync(artifactPath)).digest('hex');
    const publicationId = `${goalId}:${runId}:${digest}`;
    const check = new DeliveryProtocol(deliveryPath);
    try {
      const delivered = check.getGoal(goalId);
      assert.equal(delivered.status, 'delivered');
      const receipt = delivered.delivery as {messageId: string; publicationId: string; verificationId: string};
      assert.equal(receipt.messageId, '9001');
      assert.equal(receipt.publicationId, publicationId);
      assert.ok(receipt.verificationId, '交付回执必须引用一份已核对的页面证明');
    } finally { check.close(); }

    // 生产投递入口应把首份核验交给上报队列；没有回填，也不经过测试之外的通知通道。
    const events = new ExternalEventStore(eventsPath);
    try {
      const deadline = Date.now() + 10_000;
      let event = events.listEvents()[0];
      while ((!event || event.state !== 'handled') && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 100));
        event = events.listEvents()[0];
      }
      assert.equal(event?.state, 'handled');
      assert.equal(event?.source, WORKBENCH_PUBLICATION_SOURCE);
      assert.equal(event?.idempotencyKey, publicationId);
      assert.equal(events.listEvents().length, 1);
    } finally { events.close(); }

    assert.equal(sent.length, 1, '页面链接只发送一条 Telegram 消息，本机事件处理器不再通知');
    assert.match(sent[0]!.text, /reports\.example\.test/);
  } finally {
    await handlers.get('session_shutdown')?.();
    globalThis.fetch = previousFetch;
    for (const [key, value] of savedEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    for (const name of ['telegram.json', 'page-publishing.json']) rmSync(join(agentDir, name), {force: true});
    for (const name of ['wired-delivery.db', 'wired-delivery.db-wal', 'wired-delivery.db-shm',
      'wired-events.db', 'wired-events.db-wal', 'wired-events.db-shm',
      'wired-workspace.db', 'wired-workspace.db-wal', 'wired-workspace.db-shm']) {
      rmSync(join(agentDir, name), {force: true});
    }
    rmSync(pageRoot, {recursive: true, force: true});
  }
});

test("default simple dispatch mode exposes 5 dispatch tools, keeps read-only legacy queries, and hides legacy dispatch writes", async () => {
  const tools: Array<{ name: string }> = [];
  const handlers = new Map<string, (ctx?: unknown) => unknown>();
  const saved = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries({
    PI_AGENT_WORKSPACE_ROLE: "main",
    PI_AGENT_WORKSPACE_DB: ":memory:",
    PI_AGENT_DELIVERY_DB: ":memory:",
    PI_AGENT_DISPATCH_MODE: "simple",
  })) {
    saved.set(k, process.env[k]);
    process.env[k] = v;
  }
  const pi = {
    registerTool(tool: { name: string }) { tools.push(tool); },
    on(event: string, handler: (ctx?: unknown) => unknown) { handlers.set(event, handler); },
  } as unknown as ExtensionAPI;
  try {
    await agentWorkspace(pi);
    const names = new Set(tools.map((t) => t.name));
    for (const required of ["worker_list", "dispatch", "worker_tell", "task_status", "task_finish", "delivery_goal_status", "work_history", "mail_list", "reminder_create", "send_to_user"]) {
      assert.ok(names.has(required), `simple 模式应注册 ${required}`);
    }
    for (const hidden of ["delivery_task_dispatch", "delivery_goal_create", "delivery_goal_execute", "delivery_goal_amend", "goal_review_begin", "herdr_delegate_async", "coordination_anchor"]) {
      assert.equal(names.has(hidden), false, `simple(readonly) 模式应隐藏旧派活写工具 ${hidden}`);
    }
    const before = (handlers.get("before_agent_start") as Function)({ systemPrompt: "base" }) as {
      systemPrompt: string;
      message: { content: string };
    };
    assert.match(before.systemPrompt, /极简 Herdr 模式/);
    assert.deepEqual(JSON.parse(before.message.content.split("\n").slice(1).join("\n")), {
      activeTasks: [],
      interactions: [],
    });
  } finally {
    await handlers.get("session_shutdown")?.();
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test("TUI 会话启动后后台诊断写入工作区日志而不是裸 stderr，避免终端花屏", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "agent-workspace-tui-log-"));
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const saved = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries({
    PI_AGENT_WORKSPACE_ROLE: "interactive",
    PI_AGENT_WORKSPACE_DB: ":memory:",
    PI_AGENT_DELIVERY_DB: ":memory:",
    PI_AGENT_WORKSPACE_ROOT: tempRoot,
    PI_AGENT_LOG_FILE: "tui-test.log",
  })) {
    saved.set(k, process.env[k]);
    process.env[k] = v;
  }
  const stderrAfterUi: string[] = [];
  let captureStderr = false;
  const previousWrite = process.stderr.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    if (captureStderr) stderrAfterUi.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;

  const pi = {
    registerTool() {},
    on(event: string, handler: (...args: unknown[]) => unknown) { handlers.set(event, handler); },
  } as unknown as ExtensionAPI;

  try {
    await agentWorkspace(pi);
    captureStderr = true;
    await handlers.get("session_start")?.({}, {
      hasUI: true,
      isIdle: () => true,
      hasPendingMessages: () => false,
      sessionManager: { getSessionId: () => "tui-session-1" },
      ui: { setStatus() {} },
    });
    await handlers.get("session_shutdown")?.();

    assert.deepEqual(stderrAfterUi, [], "TUI 激活后不应再直接写裸 stderr");
    const logContent = readFileSync(join(tempRoot, ".runtime", "logs", "tui-test.log"), "utf8");
    assert.match(logContent, /session_shutdown: releasing watchdog/);
    assert.match(logContent, /dispose: complete/);
  } finally {
    process.stderr.write = previousWrite;
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
