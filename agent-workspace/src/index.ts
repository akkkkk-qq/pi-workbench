/**
 * Pi Agent Workspace 扩展总入口：
 * 负责扩展生命周期（健康回执、异常兜底与反序清理栈）、核心存储初始化与 `session_start` 装配；
 * 具体子域接线拆分在 `src/bootstrap/` 目录：
 * - `bootstrap/types.ts`                ：公共类型、诊断日志出口与环境解析
 * - `bootstrap/channels.ts`             ：多渠道路由（Telegram + 飞书）与内嵌飞书桥接
 * - `bootstrap/simple-dispatch-wire.ts` ：极简派活协调器、卡片钩子与 /workbench 摘要
 * - `bootstrap/legacy-tools.ts`         ：旧交付目标、旧 Herdr 委派与旧定时工具注册
 * - `bootstrap/relay-wire.ts`           ：统一 Relay 有效性校验、工具白名单与事件渲染
 * - `bootstrap/external-services.ts`    ：邮件、外部事件/Webhook、电脑操作、视觉验收与账号巡检
 */
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { sendTelegramView } from "@llblab/pi-telegram/delivery";
import { BackgroundGoals } from "./background-goals.ts";
import { setupChannelRouter, setupFeishuBridge } from "./bootstrap/channels.ts";
import { setupExternalEventsAndWebhooks, setupMailService } from "./bootstrap/external-services.ts";
import { evaluateLegacyBackgroundServices } from "./bootstrap/legacy-idle-gate.ts";
import {
  registerCoordinationAnchorTool,
  registerLegacyGoalWriteTools,
  registerLegacyHerdrTools,
  registerLegacyScheduleTools,
} from "./bootstrap/legacy-tools.ts";
import { createRelayCallbacks } from "./bootstrap/relay-wire.ts";
import { formatSimpleWorkbenchPrepend, setupSimpleDispatch } from "./bootstrap/simple-dispatch-wire.ts";
import {
  envPositiveNumber,
  formatWatchdogNotification,
  watchdogInterval,
  writeDiagnostic,
  type BootstrapPaths,
  type CleanupRegistrar,
  type CleanupStep,
  type DiagnosticReporter,
  type HealthContext,
  type HealthSession,
} from "./bootstrap/types.ts";
import { registerGoalCommands, resolveGoalId } from "./channels/telegram/goal-commands.ts";
import { registerTaskCommands } from "./channels/telegram/task-commands.ts";
import { CoordinationAnchorStore } from "./coordination-anchor.ts";
import { registerCoordinationPolicy } from "./coordination-policy.ts";
import { observeDelegation } from "./coordinator.ts";
import { DelegationLedger } from "./delegation.ts";
import { registerDeleteApproval } from "./delete-approval-bridge.ts";
import { DeliveryProtocol } from "./delivery-protocol.ts";
import { readInheritedModel, readTelegramStatus, registerDoctorCommand } from "./doctor.ts";
import { egoBrowserPolicy } from "./ego-browser-policy.ts";
import { createEgoCleanupPort } from "./ego-cleanup-port.ts";
import { EgoLifecycle } from "./ego-lifecycle.ts";
import { egoReturnSubject, egoReturnToken } from "./ego-return.ts";
import { EgoTaskRegistry, type EgoBinding } from "./ego-task-registry.mjs";
import { registerEgoTaskTools } from "./ego-task-tools.ts";
import { resolvePiCli, workspaceRoot } from "./evidence-runner.ts";
import { readExecutionPolicy } from "./execution-policy.ts";
import type { ExternalEventStore } from "./external-events.ts";
import { readFeishuStatus, type FeishuBridge, type FeishuDeleteApprovalManager } from "./feishu/index.ts";
import { FollowupEvents, registerFollowupCheckTools } from "./followup-events.ts";
import { assertAuthorizationQuote, FollowupExecution, registerFollowupExecutionTools } from "./followup-execution.ts";
import { FollowupStore, registerFollowupTools } from "./followups.ts";
import { deliverGoal } from "./goal-delivery.ts";
import { GoalEvents } from "./goal-events.ts";
import { goalInformation } from "./goal-information.ts";
import { GoalMonitor } from "./goal-monitor.ts";
import { GoalOrchestrator } from "./goal-orchestrator.ts";
import { recoverGoal } from "./goal-recovery.ts";
import { GoalReviewRelay } from "./goal-review-relay.ts";
import { registerGoalReviewTools } from "./goal-review-tools.ts";
import { HerdrGoals } from "./herdr-goals.ts";
import { HerdrClient } from "./herdr.ts";
import { getActiveTurnOrigin, installForeignChannelPort, internalTurnActive, relayControlReady } from "./internal-control.ts";
import { recordPagePublication, type PagePublicationWebhook } from "./page-publication-webhook.ts";
import { registerPiControl, resolveWorkspaceRoot } from "./pi-control.ts";
import { GoalRecoveryRelay } from "./recovery-relay.ts";
import { registerRecoveryTools } from "./recovery-tools.ts";
import { executeReviewReport } from "./relay-actions.ts";
import { RelayInbox, type RelayEvent } from "./relay-inbox.ts";
import { registerRelay, type RelayHandle } from "./relay.ts";
import { registerReminderTools } from "./reminders.ts";
import { registerResponseTiming } from "./response-timing.ts";
import { registerReviewArtifactGuard } from "./review-artifact-guard.ts";
import { GoalScheduler } from "./scheduler.ts";
import { readSimpleDispatchPolicy } from "./simple-dispatch-policy.ts";
import type { SimpleDispatcher } from "./simple-dispatch.ts";
import { registerStatusCommand, type StatusSources } from "./status.ts";
import { WorkStore } from "./store.ts";
import { TaskCoordinator } from "./tasks.ts";
import { goalView, registerGoalActions, type GoalActionsSurface } from "./telegram-goal-actions.ts";
import { startWorkbenchMenuSync } from "./telegram-menu.ts";
import { recordTelegramModelUsage, registerDensityCommand, registerPresentation } from "./telegram-presentation.ts";
import { registerBlockedTaskReplies } from "./telegram-task-reply.ts";
import {
  interactionOverview,
  registerUserInteractionSurface,
  userInteractionPolicy,
} from "./user-interaction-surface.ts";
import { UserInteractions } from "./user-interactions.ts";
import { DeliveryWatchdog } from "./watchdog.ts";
import { registerWorkbenchGoalTools, type WorkbenchGoalToolDeps } from "./workbench-goal-tools.ts";
import {
  createWorkbenchHealthReporter,
  observeTelegramOwnership,
  type FeishuHealthObservation,
} from "./workbench-health.ts";

const PI_DIR = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
const DEFAULT_DB_PATH = join(PI_DIR, "agent-workspace.db");
const DEFAULT_GOAL_WORKSPACE_ROOT = process.env.PI_AGENT_GOAL_WORKSPACE_ROOT
  || join(process.cwd(), "goal-workspaces");

export default async function agentWorkspace(pi: ExtensionAPI): Promise<void> {
  registerEgoTaskTools(pi, join(PI_DIR, "ego-task-bindings.db"), () => createEgoCleanupPort(PI_DIR).list());
  const cleanups: CleanupStep[] = [];
  let disposal: Promise<void> | undefined;
  let session: HealthContext | undefined;
  let relayActive = false;
  let initialized = false;
  let uiActive = false;
  // TUI 激活后将后台诊断改写到 .runtime/logs/workbench.log，避免裸 stderr 与 Pi 光标重绘冲突导致花屏。
  const report: DiagnosticReporter = (message, error) => writeDiagnostic(message, error, uiActive);
  let feishuHealthProvider: (() => FeishuHealthObservation) | undefined;
  const health = createWorkbenchHealthReporter(() => {
    const sid = session?.sessionManager.getSessionId();
    const telegram = {
      configured: readTelegramStatus(PI_DIR).configured,
      ownership: observeTelegramOwnership(sid),
      transport: "unverified" as const,
    };
    const feishu = feishuHealthProvider?.();
    return {
      sessionReady: !!session,
      activity: session ? (session.isIdle() && !session.hasPendingMessages() ? "idle" : "busy") : "unknown",
      controlRuntime: relayControlReady(),
      relayActive,
      telegram,
      ...(feishu ? { channels: { telegram, feishu } } : {}),
    };
  }, () => report("[agent-workspace] health receipt unavailable; launcher must keep readiness unknown."));
  const healthSession: HealthSession = {
    canResume() { return Boolean(session?.isIdle() && !session?.hasPendingMessages()); },
    sessionId() { return session?.sessionManager.getSessionId(); },
    setFeishuHealth(provider) { feishuHealthProvider = provider; },
    reset() { session = undefined; relayActive = false; health?.publish(); },
    ready(ctx, relay) { session = ctx; relayActive = relay; if (initialized) health?.ready(); else health?.publish(); },
    failed() { session = undefined; relayActive = false; health?.failed(); },
  };
  /**
   * The one teardown of this extension instance. `session_shutdown` and a failed
   * initialization both funnel through this promise, so a repeated call waits for the same
   * cleanup instead of closing the same handle twice. Every step is isolated: one failure
   * must not skip the steps that release the remaining handles, and the dispose log must
   * never replace the original cause the caller is already reporting.
   */
  const dispose = (): Promise<void> => (disposal ??= (async () => {
    health?.dispose();
    // Reverse acquisition order: a resource is released before anything acquired earlier.
    for (let index = cleanups.length - 1; index >= 0; index -= 1) {
      const step = cleanups[index];
      const diagnostic = setTimeout(() => report(`[agent-workspace] waiting for cleanup: ${step.label}`), 5000);
      diagnostic.unref();
      try { await step.run(); }
      catch (error) {
        report(`[agent-workspace] dispose step "${step.label}" failed`, error);
      }
      finally { clearTimeout(diagnostic); }
    }
    report("[agent-workspace] dispose: complete");
  })());
  // Registered before anything is acquired, so a throw anywhere below still has a way out.
  pi.on("session_shutdown", () => {
    report("[agent-workspace] session_shutdown: releasing watchdog, timers and database connections");
    return dispose();
  });
  try {
    health?.start();
    await initialize(pi, (label, run) => cleanups.push({ label, run }), healthSession, report, (active) => {
      uiActive = active;
    });
    initialized = true;
    health?.ready();
  } catch (error) {
    report("[agent-workspace] initialization failed; releasing acquired resources", error);
    health?.failed();
    await dispose();
    throw error;
  }
}

/**
 * Builds and starts the extension. `onCleanup` is handed every resource as it is acquired,
 * in acquisition order. Kept out of the factory so the failure handling above stays small
 * enough to be read in one piece.
 */
async function initialize(
  pi: ExtensionAPI,
  onCleanup: CleanupRegistrar,
  healthSession: HealthSession,
  report: DiagnosticReporter,
  setUiActive: (active: boolean) => void,
): Promise<void> {
  let stopRelay: (() => void) | undefined;
  let relayInput: (() => void) | undefined;
  let relayPreempt: (() => void) | undefined;
  let reviewRelayHandle: RelayHandle | undefined;
  let externalEvents: ExternalEventStore | undefined;
  let pagePublicationWebhook: PagePublicationWebhook | undefined;
  let simpleDispatcher: SimpleDispatcher | undefined;
  let feishuBridge: FeishuBridge | undefined;
  let feishuDeleteApproval: FeishuDeleteApprovalManager | undefined;

  const background = process.env.PI_AGENT_WORKSPACE_ROLE === "main";
  const deliveryDbPath = process.env.PI_AGENT_DELIVERY_DB || DEFAULT_DB_PATH;
  const paths: BootstrapPaths = {
    piDir: PI_DIR,
    defaultDbPath: DEFAULT_DB_PATH,
    defaultGoalWorkspaceRoot: DEFAULT_GOAL_WORKSPACE_ROOT,
    deliveryDbPath,
    workbenchConfigPath: join(workspaceRoot(), "config", "workbench.json"),
  };

  // 安装外来通道回合隔离端口（仅主实例，供飞书与 Pi 核心防串台握手；重载按引用安全恢复）。
  const foreignChannelPort = background ? installForeignChannelPort() : undefined;
  if (foreignChannelPort) onCleanup("foreign-channel-port", () => foreignChannelPort.dispose());
  if (background) onCleanup("response-timing", registerResponseTiming(pi, join(PI_DIR, "tmp", "response-timing.json")));
  pi.on("before_agent_start", (event) => ({ systemPrompt: `${event.systemPrompt}${egoBrowserPolicy}\n${userInteractionPolicy}` }));

  // 1. 多渠道路由（Telegram + 飞书适配器独立注册，渠道故障互不连坐）
  const channels = setupChannelRouter({ paths, healthSession, report });
  const { feishuConfig, channelRouter, feishuClient } = channels;

  // 2. 基础存储、执行策略与协调组件
  const store = new WorkStore(process.env.PI_AGENT_WORKSPACE_DB || DEFAULT_DB_PATH);
  onCleanup("store", () => store.close());
  const herdr = new HerdrClient();
  const tasks = new TaskCoordinator(store, herdr);
  const delivery = new DeliveryProtocol(deliveryDbPath);
  onCleanup("delivery", () => delivery.close());

  const executionPolicy = background
    ? readExecutionPolicy(paths.workbenchConfigPath)
    : { maxConcurrent: 2, defaultDispatchMode: "finite" as const };
  const simpleDispatchPolicy = readSimpleDispatchPolicy(paths.workbenchConfigPath);
  const registerLegacyWriteTools = !simpleDispatchPolicy.enabled || simpleDispatchPolicy.legacyTools === "all";
  const registerLegacyReadTools = !simpleDispatchPolicy.enabled || simpleDispatchPolicy.legacyTools !== "none";
  if (background) delivery.setExecutionLimit({ maxConcurrent: executionPolicy.maxConcurrent });

  const browserLifecycle = new EgoLifecycle(
    join(PI_DIR, "ego-task-bindings.db"),
    createEgoCleanupPort(PI_DIR),
    (message) => report(message),
    undefined,
    30_000,
    () => healthSession.sessionId(),
  );
  onCleanup("ego-lifecycle", () => { browserLifecycle.onReturn = undefined; browserLifecycle.stop(); });
  // 接回事件和普通 Relay 事件共用同一登记库；只读查询，不在这里改变任务状态。
  const egoBindingForEvent = (event: RelayEvent): EgoBinding | undefined => {
    const token = egoReturnToken(event.subject);
    if (token === undefined) return undefined;
    try {
      const registry = new EgoTaskRegistry(join(PI_DIR, "ego-task-bindings.db"));
      try { return registry.list().find((row) => row.token === token); }
      finally { registry.close(); }
    } catch { return undefined; }
  };

  const anchors = new CoordinationAnchorStore(deliveryDbPath);
  onCleanup("coordination-anchor", () => anchors.close());
  if (background && registerLegacyWriteTools) {
    registerCoordinationAnchorTool(pi, delivery, anchors);
  }

  const orchestrator = new GoalOrchestrator(delivery, herdr, process.cwd(), join(PI_DIR, "delivery-goals"));
  const watchdog = new DeliveryWatchdog(tasks, {
    async send(task, state) {
      const result = await sendTelegramView(
        { text: formatWatchdogNotification(task, state), parseMode: "plain" },
        { scope: { kind: "aggregate" } },
      );
      return result.ok ? { ok: true } : { ok: false, error: result.message };
    },
  }, watchdogInterval(), (message) => report(message));
  onCleanup("watchdog", () => watchdog.stop());

  const disposers: Array<() => void> = [];
  onCleanup("disposers", async () => {
    for (const dispose of disposers) {
      try { await dispose(); }
      catch (error) { report("[agent-workspace] disposer failed", error); }
    }
  });
  disposers.push(registerDensityCommand(join(PI_DIR, "telegram-presentation.json")));

  const piControlTiming = {
    ...(envPositiveNumber("PI_AGENT_PI_POLL_MS") !== undefined ? { pollIntervalMs: envPositiveNumber("PI_AGENT_PI_POLL_MS") } : {}),
    ...(envPositiveNumber("PI_AGENT_PI_APPROVAL_TIMEOUT_MS") !== undefined ? { approvalTimeoutMs: envPositiveNumber("PI_AGENT_PI_APPROVAL_TIMEOUT_MS") } : {}),
    ...(envPositiveNumber("PI_AGENT_PI_READY_BRIDGE_WAIT_MS") !== undefined ? { readyBridgeWaitMs: envPositiveNumber("PI_AGENT_PI_READY_BRIDGE_WAIT_MS") } : {}),
  };
  const piControl = registerPiControl(pi, {
    agentDir: PI_DIR,
    background,
    channelRouter,
    workspaceRoot: resolveWorkspaceRoot(),
    ...piControlTiming,
    log: (message, error) => report(message, error),
  });
  onCleanup("pi-control", () => piControl.dispose());

  // 3. 只读健康检查与 /workbench 总览命令
  disposers.push(registerDoctorCommand({
    name: "doctor",
    sources: () => ({
      resolveCli: () => resolvePiCli(),
      workerModel: () => ({ inherited: readInheritedModel(PI_DIR) }),
      agentDir: PI_DIR,
      dbPath: deliveryDbPath,
      goalStateRoot: join(PI_DIR, "delivery-goals"),
      goalWorkspaceRoot: DEFAULT_GOAL_WORKSPACE_ROOT,
      telegram: () => readTelegramStatus(PI_DIR),
      ...(feishuConfig.policy.mode === "embedded" || feishuConfig.configured
        ? {
            feishu: () => {
              const status = readFeishuStatus({ workbenchConfigPath: paths.workbenchConfigPath, agentDir: PI_DIR });
              return {
                configured: status.configured,
                mode: status.mode,
                ...(feishuBridge ? { connected: feishuBridge.isConnected } : {}),
                detail: status.detail,
              };
            },
          }
        : {}),
      herdr: async () => {
        const agents = await herdr.listAgents();
        if (!agents.length) return "Herdr 在线，但当前没有识别到 agent";
        return `Herdr 在线，${agents.length} 个 agent：${agents.map((agent) => `${agent.name ?? agent.paneId ?? "unnamed"} [${agent.state ?? "unknown"}]`).join("、")}`;
      },
    }),
    onError: (message) => report(`doctor: ${message}`),
  }));

  const statusSources = (): StatusSources => ({
    agents: async () => (await herdr.listAgents()).map((agent) => ({ name: agent.name ?? agent.paneId ?? "unnamed", state: agent.state ?? "unknown", paneId: agent.paneId })),
    goals: () => delivery.recentGoals(50).map((goal) => {
      const queued = delivery.queuedExecutions().find((q) => q.goal_id === goal.id);
      return { ...goalView(delivery, goal), ...(queued ? { executionQueue: { error: queued.error } } : {}) };
    }),
    tasks: () => store.recentTasks(20).map((task) => ({
      id: task.id, title: task.title, status: task.status, target: task.target, updatedAt: task.updatedAt,
    })),
    schedules: () => delivery.schedules().map((schedule) => ({
      id: schedule.id, goalId: schedule.goal_id, dueMs: schedule.due_ms, state: schedule.state, timezone: schedule.timezone,
    })),
    events: () => delivery.recentEvents(40),
    goalTitle: (id) => { try { return delivery.getGoal(id).title; } catch { return undefined; } },
    requests: () => [
      ...interactionOverview(interactions, healthSession.sessionId(), (id) => delivery.getGoal(id)).map((row) => ({
        goalId: row.source.taskId, title: row.title, reason: `${row.status}：${row.reason || row.question}`,
      })),
      ...delivery.queuedExecutions().filter((row) => row.error).map((row) => ({
        goalId: row.goal_id, title: delivery.getGoal(row.goal_id).title, reason: `排队接续待核对：${row.error}`,
      })),
    ],
  });

  let goalActions: GoalActionsSurface | undefined;
  let stopGoalActions: (() => Promise<void>) | undefined;
  disposers.push(registerStatusCommand({
    name: "workbench",
    sources: statusSources,
    prependText: () => formatSimpleWorkbenchPrepend(simpleDispatchPolicy, simpleDispatcher),
    interactive: async (ctx, view, text) => (await goalActions?.replyOverview(ctx, text, view)) ?? false,
    onError: (message) => report(`status: ${message}`),
  }));

  let stopPresentation: (() => Promise<void>) | undefined;
  let stopDeleteApproval: (() => Promise<void>) | undefined;
  pi.on("message_end", (event) => recordTelegramModelUsage(event.message));

  // 4. 会话级桥接表面与可信 Relay 生命周期绑定
  pi.on("session_start", async (_event, ctx) => {
    setUiActive(Boolean(ctx.hasUI));
    healthSession.reset();
    try {
      await stopPresentation?.();
      stopPresentation = registerPresentation(join(PI_DIR, "telegram-presentation.json"), (message) => report(message));
      await stopDeleteApproval?.();
      stopDeleteApproval = await registerDeleteApproval({
        onError: (message) => report(message),
        onLog: (message, error) => report(message, error),
        ...(feishuDeleteApproval ? { feishuApproval: (ask) => feishuDeleteApproval!.request(ask) } : {}),
      });
      await stopGoalActions?.();
      stopGoalActions = undefined;
      goalActions = undefined;
      const goalActionSurface = await registerGoalActions({
        sources: statusSources,
        delivery,
        startExecution: async (goalId, workspace) => {
          ensureGoalMonitorStarted();
          if (background && delivery.getGoal(goalId).dispatchMode === "herdr-direct") return herdrGoals.createDirectRun({ goalId, workspace });
          if (!background) return orchestrator.execute(goalId, 900_000, workspace);
          return delivery.isHerdrGoal(goalId) ? herdrGoals.execute(goalId, workspace) : backgroundGoals.submit(goalId, workspace, 900_000);
        },
        defaultWorkspace: (goalId) => join(DEFAULT_GOAL_WORKSPACE_ROOT, goalId),
        resolveGoalId: (raw) => resolveGoalId(delivery, raw),
        onError: (message) => report(message),
        onLog: (message, error) => report(message, error),
      });
      goalActions = goalActionSurface;
      stopGoalActions = goalActionSurface ? () => goalActionSurface.stop() : undefined;

      await followupChecks.stop();
      stopRelay?.();
      relayInput = undefined;
      relayPreempt = undefined;
      if (!background) { healthSession.ready(ctx, false); return; }

      // 内嵌飞书桥接必须在 registerRelay() 之前挂载，以便登记 BRIDGE_SILENCE_KEY 与 RelayChannelAuthority('feishu')。
      if (feishuBridge) {
        feishuBridge.attachSession(ctx);
        await feishuBridge.start();
      }
      if (!relayControlReady()) {
        report("[agent-workspace] Relay 未激活：可信控制运行时能力不完整（需 Pi 核心握手 + 至少一处静默通道权威）。");
        healthSession.ready(ctx, false);
        return;
      }

      const relay = registerRelay({
        pi,
        inbox: relayInbox,
        generation: randomUUID(),
        isStillValid: relayCallbacks.isStillValid,
        isStillValidAsync: relayCallbacks.isStillValidAsync,
        onStatus: (text) => { try { ctx.ui.setStatus("workbench-relay", text); } catch { /* UI cannot change event authority. */ } },
        executeAction: (actionId) => executeReviewReport(relayInbox, delegations, join(PI_DIR, "relay-reviews"), actionId, relayCallbacks.isStillValid),
        allowManualDisposition: relayCallbacks.allowManualDisposition,
        allowTool: relayCallbacks.allowTool,
        render: relayCallbacks.render,
        onLog: (message, error) => report(message, error),
      });
      relay.poller.attach({
        isIdle: () => ctx.isIdle(),
        hasPendingMessages: () => ctx.hasPendingMessages(),
        sessionId: () => ctx.sessionManager.getSessionId(),
      });
      relayPreempt = () => relay.preemptForUserInput();
      relayInput = () => relay.poller.noteUserInput();
      reviewRelayHandle = relay;
      stopRelay = () => { reviewRelayHandle = undefined; relayPreempt = undefined; relay.dispose(); };
      followupChecks.start();
      report("[agent-workspace] 可信 Relay 已激活。");
      healthSession.ready(ctx, true);
      interactionSurface?.attach();
      interactions.flush();
      externalEvents?.flushApprovalRelays((draft) => relayInbox.enqueue(draft));
    } catch (error) {
      healthSession.failed();
      throw error;
    }
  });
  // 仅非扩展来源的前台输入进入静默窗；Pi 内部 Relay 注入触发的 source='extension' 绝不自撤控制权，
  // 飞书前台入站与 /abort 由 FeishuBridge 显式调用 relayPreempt() 抢占。
  pi.on("input", (event) => {
    if (event?.source === "extension") return;
    relayInput?.();
  });
  disposers.push(() => stopPresentation?.());
  disposers.push(() => stopDeleteApproval?.());
  disposers.push(() => stopGoalActions?.());
  disposers.push(() => stopRelay?.());

  // 5. Relay 队列、极简派活、用户交互与内嵌飞书桥接
  const goalEvents = new GoalEvents(deliveryDbPath);
  onCleanup("goal-events", () => goalEvents.close());
  const relayInbox = new RelayInbox(deliveryDbPath);
  if (background) {
    browserLifecycle.onReturn = (binding, returnAt) => relayInbox.enqueue({
      kind: "result", subject: egoReturnSubject(binding.token), runId: binding.owner_session_id, revision: returnAt,
    });
  }
  onCleanup("relay-inbox", () => {
    browserLifecycle.onReturn = undefined;
    browserLifecycle.stop();
    stopRelay?.();
    stopRelay = undefined;
    relayInbox.close();
  });

  const simpleSetup = setupSimpleDispatch({
    pi,
    background,
    paths,
    herdr,
    policy: simpleDispatchPolicy,
    relayInbox,
    channelRouter,
    feishuClient,
    healthSession,
    onCleanup,
    report,
  });
  const simpleStore = simpleSetup.simpleStore;
  simpleDispatcher = simpleSetup.simpleDispatcher;

  const interactions = new UserInteractions(deliveryDbPath, relayInbox, (source) => {
    if (source.sessionId !== healthSession.sessionId()) return false;
    if (!source.goal) return true;
    try {
      const goal = delivery.getGoal(source.taskId);
      return goal.activeRunId === source.runId && !["accepted", "delivered", "cancelled", "abandoned", "cancelling"].includes(goal.status);
    } catch { return false; }
  });
  onCleanup("user-interactions", () => interactions.close());
  const interactionSurface = background ? registerUserInteractionSurface(pi, interactions, PI_DIR, {
    ready: () => relayControlReady() && !!reviewRelayHandle,
    session: () => healthSession.sessionId(),
    goal: (id) => delivery.getGoal(id),
    error: (message) => report(message),
    channelRouter,
    resolveOrigin: (taskId, sid) => {
      const task = simpleStore.get(taskId);
      if (task) return { channel: task.originChannel, ...(task.originTarget ? { target: task.originTarget } : {}) };
      return getActiveTurnOrigin(sid);
    },
  }) : undefined;
  onCleanup("user-interaction-surface", () => interactionSurface?.dispose());

  const feishuSetup = setupFeishuBridge({
    pi,
    background,
    paths,
    feishuConfig,
    feishuClient,
    simpleStore,
    getDispatcher: () => simpleDispatcher,
    piControl,
    interactionSurface,
    getRelayPreempt: () => relayPreempt,
    onCleanup,
    report,
  });
  feishuBridge = feishuSetup.feishuBridge;
  feishuDeleteApproval = feishuSetup.feishuDeleteApproval;
  channels.setFeishuBridge(feishuBridge);

  // 6. 旧交付目标、跟进授权、Relay 回调与协调策略
  const backgroundGoals = new BackgroundGoals(deliveryDbPath, delivery, orchestrator, relayInbox);
  onCleanup("background-goals", () => backgroundGoals.close());
  const delegations = new DelegationLedger(deliveryDbPath);
  onCleanup("delegations", () => delegations.close());
  const herdrGoals = new HerdrGoals(deliveryDbPath, delivery, delegations, herdr, orchestrator.stateRoot, orchestrator.runner);
  onCleanup("herdr-goals", () => herdrGoals.close());
  const followups = new FollowupStore(deliveryDbPath, delivery);
  onCleanup("followups", () => followups.close());
  const followupChecks = new FollowupEvents(followups, relayInbox, async (text) => {
    const result = await sendTelegramView({ text, parseMode: "plain" }, { scope: { kind: "aggregate" } });
    if (!result.ok || !result.value.messageIds.length) throw Error("跟进通知回执未知");
    return { target: result.value.target, messageIds: result.value.messageIds };
  }, Date.now, (message, error) => report(message, error), (id) => delivery.assertArtifacts(id));
  onCleanup("followup-checks", () => followupChecks.stop());
  registerFollowupTools(pi, followups, {
    automaticChecks: () => background && !!reviewRelayHandle,
    onCreated: (id) => followupChecks.track(id),
  });

  const informationAdmission = goalInformation(interactions, delivery, backgroundGoals);
  const goalReviewRelay = new GoalReviewRelay(delivery, relayInbox, (id) => informationAdmission.prepare(id));
  const recoveryRelay = new GoalRecoveryRelay(
    delivery,
    relayInbox,
    (id) => orchestrator.recoveryForRelay(id),
    (id) => orchestrator.recoveryAsync(id),
  );
  const followupExecution = new FollowupExecution(followupChecks, {
    preflight: (id) => {
      if (delivery.executionOwned(id) || delivery.isHerdrGoal(id) || delivery.scheduleForGoal(id) || backgroundGoals.get(id)) {
        throw Error("目标已有执行、Herdr 或定时登记，不能再授权首次启动");
      }
    },
    launch: async (id, workspace, timeout) => {
      const current = delivery.getGoal(id);
      const goal = current.dispatchMode === "herdr-direct"
        ? (await herdrGoals.createDirectRun({ goalId: id, workspace, timeoutMs: timeout }), delivery.getGoal(id))
        : delivery.isHerdrGoal(id)
          ? await herdrGoals.execute(id, workspace)
          : backgroundGoals.get(id)
            ? await backgroundGoals.submit(id, workspace, timeout)
            : await orchestrator.dispatch(id, timeout, workspace);
      if (!goal.activeRunId) throw Error("未取得当前 run 的提交回执");
      return { goalId: goal.id, runId: goal.activeRunId, status: goal.status };
    },
    verifySource: (id) => delivery.assertArtifacts(id),
    requirements: (id) => {
      const setting = backgroundGoals.get(id);
      return setting && (setting.revision > 0 || setting.notes.length) ? { revision: setting.revision, notes: setting.notes } : null;
    },
  }, { forbiddenDirectory: PI_DIR });
  followupChecks.execution = followupExecution;
  orchestrator.initialStartGuard = (id) => followupExecution.assertStartAllowed(id);
  herdrGoals.initialStartGuard = (id) => followupExecution.assertStartAllowed(id);
  onCleanup("followup-execution", () => followupExecution.stop());

  registerFollowupExecutionTools(pi, followupExecution, {
    requireUser: (ctx, quote) => {
      if (!background || !relayControlReady() || !reviewRelayHandle || internalTurnActive(ctx.sessionManager.getSessionId())) {
        throw Error("执行授权只能由已就绪主 Pi 的前台用户回合登记或撤销");
      }
      if (quote) {
        const entry = ctx.sessionManager.getBranch().filter((e) => e.type === "message" && e.message.role === "user").at(-1);
        const content = entry?.type === "message" && entry.message.role === "user" ? entry.message.content : undefined;
        const userText = typeof content === "string"
          ? content
          : Array.isArray(content)
            ? content.filter((c) => c.type === "text").map((c) => (c as { text: string }).text).join("\n")
            : "";
        assertAuthorizationQuote(userText, quote);
      }
    },
    owner: (eventId) => {
      if (!background || !relayControlReady() || !reviewRelayHandle) throw Error("可信跟进执行入口未激活");
      return reviewRelayHandle.poller.activeOwner(eventId);
    },
  });
  registerFollowupCheckTools(pi, followupChecks, (eventId) => {
    if (!background || !relayControlReady() || !reviewRelayHandle) throw Error("主 Pi 可信跟进检查未激活");
    return reviewRelayHandle.poller.activeOwner(eventId);
  });
  if (background) registerReviewArtifactGuard(pi, () => delivery.protectedArtifactPaths());
  if (registerLegacyWriteTools) {
    registerGoalReviewTools(pi, {
      protocol: delivery,
      inbox: relayInbox,
      relay: goalReviewRelay,
      stateRoot: orchestrator.stateRoot,
      information: informationAdmission,
      requireMain() { if (!background || !relayControlReady() || !reviewRelayHandle) throw Error("主 Pi 可信验收入口未激活"); },
      owner(eventId) {
        if (!background || !relayControlReady() || !reviewRelayHandle) throw Error("主 Pi 可信验收入口未激活");
        return reviewRelayHandle.poller.activeOwner(eventId);
      },
    });
    registerRecoveryTools(pi, {
      protocol: delivery,
      inbox: relayInbox,
      relay: recoveryRelay,
      orchestrator,
      requireMain() { if (!background || !relayControlReady() || !reviewRelayHandle) throw Error("主 Pi 执行中断核查入口未激活"); },
      owner(eventId) {
        if (!background || !relayControlReady() || !reviewRelayHandle) throw Error("主 Pi 执行中断核查入口未激活");
        return reviewRelayHandle.poller.activeOwner(eventId);
      },
    });
  }

  const relayCallbacks = createRelayCallbacks({
    delivery,
    backgroundGoals,
    delegations,
    herdrGoals,
    interactions,
    followupChecks,
    goalReviewRelay,
    recoveryRelay,
    healthSession,
    egoBindingForEvent,
    getSimpleDispatcher: () => simpleDispatcher,
    getExternalEvents: () => externalEvents,
    getReviewRelayHandle: () => reviewRelayHandle,
  });

  onCleanup("coordination-policy", registerCoordinationPolicy(pi, {
    enabled: background,
    // 极简模式只注入当前活跃派活任务和待确认交互，大幅减少每轮上下文噪音。
    currentTask: () => {
      if (simpleDispatchPolicy.enabled) {
        return {
          activeTasks: simpleStore.listActive().map((t) => ({
            id: t.id, title: t.title, status: t.status,
            worker: `${t.workerName} (${t.workerKind} · ${t.paneId})`,
            cwd: t.cwd, rework: `${t.reworkCount}/${t.maxReworks}`,
          })),
          interactions: interactionOverview(interactions, healthSession.sessionId(), (id) => delivery.getGoal(id)),
        };
      }
      anchors.releaseResolved(delivery);
      return {
        ...anchors.context(delivery),
        queue: delivery.queuedExecutions(),
        interactions: interactionOverview(interactions, healthSession.sessionId(), (id) => delivery.getGoal(id)),
      };
    },
    capabilities: () => ({
      asyncRelay: !!reviewRelayHandle,
      reviewReportAction: !!reviewRelayHandle,
      externalDelivery: true,
      mainAcceptance: !!reviewRelayHandle,
      backgroundExecution: background,
      simpleDispatch: simpleDispatchPolicy.enabled,
      // 任务文件派活可在 Herdr 外运行，仍要求主实例和可信验收回流就绪。
      taskFileDispatch: background && executionPolicy.defaultDispatchMode === "herdr-direct"
        && relayControlReady() && !!reviewRelayHandle,
    }),
    onLog: (message, error) => report(message, error),
  }));

  // 7. 监控、委派对账、旧工具与 Telegram 命令
  const goalToolDeps: WorkbenchGoalToolDeps = {
    delivery,
    goalEvents,
    store,
    backgroundGoals,
    transport: {
      agentDir: PI_DIR,
      get publicationDb() { return process.env.PI_AGENT_DELIVERY_DB || DEFAULT_DB_PATH; },
      get fetch() { return globalThis.fetch; },
      sendText: (text) => sendTelegramView({ text, parseMode: "plain" }, { scope: { kind: "aggregate" } }),
    },
    recordPublication: () => (pagePublicationWebhook ? recordPagePublication : undefined),
  };
  const monitor = new GoalMonitor(
    delivery,
    orchestrator,
    goalEvents,
    (id) => deliverGoal(goalToolDeps, id, true),
    async (text) => {
      const result = await sendTelegramView({ text, parseMode: "plain" }, { scope: { kind: "aggregate" } });
      if (!result.ok || !result.value.messageIds.length) throw Error("通知回执未知");
      return { target: result.value.target, messageIds: result.value.messageIds };
    },
    undefined,
    backgroundGoals,
    goalReviewRelay,
    herdrGoals,
    recoveryRelay,
  );
  onCleanup("monitor", () => monitor.stop());

  const legacyBg = evaluateLegacyBackgroundServices({
    background,
    policy: simpleDispatchPolicy,
    delivery,
    store,
    delegations,
  });
  let goalMonitorStarted = false;
  const ensureGoalMonitorStarted = (): void => {
    if (!background || goalMonitorStarted) return;
    goalMonitorStarted = true;
    monitor.start();
  };

  let observing = false;
  const observeDelegations = async (): Promise<void> => {
    if (observing) return;
    observing = true;
    try {
      interactions.flush();
      for (const record of delegations.unresolved()) {
        try {
          if (herdrGoals.ownsDelegation(record.id)) await herdrGoals.reconcile(record.goalId!);
          else await observeDelegation(herdr, delegations, relayInbox, record.id);
        } catch (error) { report(`[agent-workspace] 核对委派 ${record.id} 失败`, error); }
      }
    } catch (error) { report("[agent-workspace] 委派对账失败", error); }
    finally { observing = false; }
  };
  const delegationTimer = legacyBg.startDelegationObserver
    ? setInterval(() => void observeDelegations(), 10_000)
    : undefined;
  delegationTimer?.unref?.();
  onCleanup("delegation-observer", () => { if (delegationTimer) clearInterval(delegationTimer); });

  const reviewReady = () => relayControlReady() && !!reviewRelayHandle;
  const recover = (goalId: string) => recoverGoal(goalId, {
    protocol: delivery,
    orchestrator,
    herdrGoals,
    reviewRelay: goalReviewRelay,
    mainReviewActive: background && reviewReady(),
    assess: (id) => orchestrator.recovery(id),
    handoff: (id, assessment) => background && reviewReady() && recoveryRelay.wake(id, assessment),
  });

  const legacyToolDeps = {
    pi,
    piDir: PI_DIR,
    background,
    delivery,
    anchors,
    orchestrator,
    backgroundGoals,
    herdr,
    herdrGoals,
    delegations,
    relayInbox,
    browserLifecycle,
    goalToolDeps,
    getReviewRelayHandle: () => reviewRelayHandle,
    recover,
    report,
  };
  if (registerLegacyWriteTools) registerLegacyGoalWriteTools(legacyToolDeps);
  if (registerLegacyReadTools) registerWorkbenchGoalTools(pi, goalToolDeps, "queries");
  if (registerLegacyWriteTools) registerLegacyHerdrTools(legacyToolDeps);

  registerGoalCommands(disposers, {
    delivery,
    herdrGoals,
    orchestrator,
    goalEvents,
    browserLifecycle,
    recover,
    simpleDispatch: simpleDispatchPolicy.enabled,
    defaultWorkspace: DEFAULT_GOAL_WORKSPACE_ROOT,
    taskFiles: () => join(workspaceRoot(), "agent-workspace", "delegation-results", "task-files"),
    getGoalActions: () => goalActions,
    deliver: (id) => deliverGoal(goalToolDeps, id),
  });
  registerTaskCommands(disposers, {
    delivery,
    store,
    tasks,
    herdr,
    herdrGoals,
    simpleDispatcher,
    browserLifecycle,
    reviewReady,
    simpleDispatch: simpleDispatchPolicy.enabled,
  });

  // 8. 调度/纯提醒、邮件、外部事件与后台服务启动
  const scheduler = new GoalScheduler(delivery, orchestrator, async (text) => {
    const result = await sendTelegramView({ text, parseMode: "plain" }, { scope: { kind: "aggregate" } });
    if (!result.ok || !result.value.messageIds.length) throw Error("通知回执未知");
    return { target: result.value.target, messageIds: result.value.messageIds };
  });
  onCleanup("scheduler", () => scheduler.stop());
  registerReminderTools(pi, delivery, (ctx) => {
    if (!background || !relayControlReady() || internalTurnActive(ctx.sessionManager.getSessionId())) {
      throw Error("纯提醒只能由已就绪主 Pi 的前台用户回合登记或取消");
    }
  });
  if (registerLegacyWriteTools) registerLegacyScheduleTools(pi, delivery, goalEvents);

  if (legacyBg.startTaskWatchdog) await watchdog.start();
  setupMailService({
    pi,
    background,
    paths,
    delivery,
    disposers,
    getExternalEvents: () => externalEvents,
    onCleanup,
  });
  await setupExternalEventsAndWebhooks({
    pi,
    background,
    paths,
    relayInbox,
    disposers,
    onCleanup,
    report,
    onExternalEventsReady: (storeInstance) => { externalEvents = storeInstance; },
    onPagePublicationWebhookReady: (publisher) => { pagePublicationWebhook = publisher; },
  });

  if (background) {
    onCleanup("blocked-task-replies", registerBlockedTaskReplies(PI_DIR, tasks, (message) => report(`[agent-workspace] ${message}`)));
    if (simpleDispatchPolicy.enabled) simpleDispatcher.start();
    if (legacyBg.startGoalMonitor) ensureGoalMonitorStarted();
    browserLifecycle.start();
    scheduler.start();
    onCleanup("telegram-menu", startWorkbenchMenuSync(PI_DIR, (message) => report(`[agent-workspace] ${message}`)));
    if (legacyBg.gated) report(`[agent-workspace] ${legacyBg.reason}`);
  }
  report(`[agent-workspace] extension ready: ${background ? "main background services started" : "interactive tools only; background services disabled"}`);
}
