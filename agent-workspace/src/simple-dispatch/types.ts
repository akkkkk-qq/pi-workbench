/**
 * 极简派活子域公共类型、事件主题协议与内部协作上下文。
 *
 * 所有对外公开的类型与 subject 工具函数均由顶层门面 `../simple-dispatch.ts` 重新导出，
 * 保持外部引用路径零变化。
 */
import type { ChannelRouter } from "../channel-router.ts";
import type { HeadlessExecutor, HeadlessRunHandle } from "../headless-runner.ts";
import type { HerdrClient } from "../herdr.ts";
import type { ChannelOrigin } from "../internal-control.ts";
import type { RelayEvent, RelayInbox } from "../relay-inbox.ts";
import type { FreshArtifactsReport } from "../simple-dispatch-artifacts.ts";
import type { SimpleDispatchPolicy, SimpleExecutionMode } from "../simple-dispatch-policy.ts";
import type {
  SimpleDeliverMode,
  SimpleDispatchRun,
  SimpleDispatchStore,
  SimpleDispatchTask,
  SimpleTaskKind,
  SimpleTaskOriginChannel,
  SimpleTaskOriginTarget,
} from "../simple-dispatch-store.ts";

export const SIMPLE_REVIEW_PREFIX = "simple-review:";
export const SIMPLE_BLOCKED_PREFIX = "simple-blocked:";

export function simpleReviewSubject(taskId: string): string {
  return `${SIMPLE_REVIEW_PREFIX}${taskId}`;
}

export function simpleBlockedSubject(taskId: string): string {
  return `${SIMPLE_BLOCKED_PREFIX}${taskId}`;
}

export function simpleTaskIdFromEvent(event: Pick<RelayEvent, "subject">): {
  kind: "review" | "blocked";
  taskId: string;
} | undefined {
  if (event.subject.startsWith(SIMPLE_REVIEW_PREFIX)) {
    return { kind: "review", taskId: event.subject.slice(SIMPLE_REVIEW_PREFIX.length) };
  }
  if (event.subject.startsWith(SIMPLE_BLOCKED_PREFIX)) {
    return { kind: "blocked", taskId: event.subject.slice(SIMPLE_BLOCKED_PREFIX.length) };
  }
  return undefined;
}

export interface SimpleNotifyResult {
  readonly messageId?: string;
  readonly target?: unknown;
}

export interface SimpleDispatchDeps {
  readonly store: SimpleDispatchStore;
  readonly herdr: HerdrClient;
  readonly policy: SimpleDispatchPolicy;
  readonly stateRoot: string;
  readonly agentDir: string;
  readonly defaultCwd: () => string;
  readonly relayInbox?: RelayInbox;
  readonly isInternalTurn?: () => boolean;
  /** 多渠道路由器：按任务 originChannel / originTarget 原路回源投递通知、验收卡、文件与页面。 */
  readonly channelRouter?: ChannelRouter;
  /** 读取当前活跃回合来源；缺省直接查询全局 ACTIVE_TURN_ORIGIN_KEY / ForeignChannelPort。 */
  readonly getActiveTurnOrigin?: () => ChannelOrigin | undefined;
  readonly notifyText?: (text: string) => Promise<SimpleNotifyResult | void>;
  /** 可选钩子：新任务派发落库后发送初始交互卡（如飞书「查看进度 / 中止」卡），可返回新绑定的 rootMessageId。 */
  readonly onTaskDispatched?: (task: SimpleDispatchTask) => Promise<{ readonly rootMessageId?: string } | void>;
  /** 可选钩子：任务进入 blocked 时发送富交互阻塞卡（返回 true 时跳过普通纯文本通知）。 */
  readonly onTaskBlocked?: (task: SimpleDispatchTask, snapshot: string, hint: string) => Promise<boolean | void>;
  readonly fetch?: typeof fetch;
  readonly onLog?: (message: string, error?: unknown) => void;
  readonly now?: () => number;
  /** 本进程租约持有者身份；测试可注入不同值模拟多进程互斥与接管。 */
  readonly ownerId?: string;
  /** 执行租约有效期（毫秒，默认 60 秒）。 */
  readonly leaseTtlMs?: number;
  /** 极快完成任务的兜底屏幕哈希比对门槛（毫秒），测试可注入较小值。 */
  readonly quickFinishMinMs?: number;
  /** 自动唤醒无响应后的重试间隔（毫秒）。 */
  readonly wakeRetryMs?: number;
  /** DB-only 租约心跳续期间隔（毫秒），默认按 leaseTtlMs/3 计算且不超过 20s。 */
  readonly leaseRenewMs?: number;
  /** 事件监听模式下的低频兜底对账间隔（毫秒），默认 60s。 */
  readonly reconcileMs?: number;
  /** 单次 herdr agent wait 切片超时（毫秒），默认 60s。 */
  readonly waitTimeoutMs?: number;
  /** 瞬时错误退避基准间隔（毫秒），默认 2s。 */
  readonly waitRetryBaseMs?: number;
  /** 瞬时错误退避上限（毫秒），默认 30s。 */
  readonly waitRetryMaxMs?: number;
  /** 可注入的可中止 sleep，供确定性测试验证瞬时错误指数退避。 */
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** 可注入的无头执行器（默认 SystemHeadlessExecutor；测试可注入确定性 mock）。 */
  readonly headless?: HeadlessExecutor;
  /** 单轮无头执行超时（毫秒；覆盖 policy.headlessTimeoutMs）。 */
  readonly headlessTimeoutMs?: number;
}

export function simpleTaskStageLabel(task: SimpleDispatchTask): string {
  switch (task.status) {
    case "running": return task.reworkCount > 0 ? `返工中（第 ${task.reworkCount} 轮）` : "执行中";
    case "blocked": return "等待确认（弹窗/提问）";
    case "waiting_review": return "已停下 · 待主 Agent 验收";
    case "done": {
      if (task.deliveryState === "delivered") return "已验收 · 已送达";
      if (task.deliveryState === "unknown") return "已验收 · 送达未知";
      if (task.deliverMode !== "text") return "已验收 · 未送达";
      return "已验收完成";
    }
    case "cancelled": return "已取消";
    case "failed": return "执行异常（非业务返工）";
  }
}

export interface DispatchInput {
  readonly task: string;
  readonly title?: string;
  readonly kind?: SimpleTaskKind;
  readonly worker?: string;
  /** 执行模式：headless（用完即毁无头进程，零 Herdr Tab）或 interactive（Herdr 可见常驻窗格）。 */
  readonly mode?: SimpleExecutionMode;
  readonly cwd?: string;
  readonly worktree?: boolean;
  readonly acceptance?: readonly string[];
  readonly idempotencyKey?: string;
  readonly deliver?: SimpleDeliverMode;
  readonly deliverFile?: string;
  readonly deliverDestination?: string;
  readonly maxReworks?: number;
  /** 显式指定发起渠道与路由目标；省略时自动继承当前活跃回合来源，缺省为 telegram。 */
  readonly originChannel?: SimpleTaskOriginChannel;
  readonly originTarget?: SimpleTaskOriginTarget | null;
}

export interface TellInput {
  readonly taskId?: string;
  readonly worker?: string;
  readonly message?: string;
  readonly keys?: readonly string[];
  readonly interrupt?: boolean;
}

export interface FinishInput {
  readonly taskId: string;
  readonly action: "accept" | "rework" | "cancel" | "resume";
  readonly summary?: string;
  readonly checks?: string;
  readonly feedback?: string;
  readonly artifactPath?: string;
  readonly notifyUser?: boolean;
  readonly closePane?: boolean;
  readonly force?: boolean;
}

export interface TaskWatcher {
  readonly taskId: string;
  readonly runId: string | null;
  readonly round: number;
  readonly generation: number;
  readonly controller: AbortController;
  done: Promise<void>;
}

export interface FinishResult {
  task: SimpleDispatchTask;
  run?: SimpleDispatchRun;
  message: string;
  screen?: string;
}

/**
 * 内部共享上下文：由 SimpleDispatcher 唯一装配并传给各子域模块，
 * 收拢日志、时钟、租约、监控围栏、无头句柄与 Relay 副作用，避免子模块间循环依赖。
 */
export interface SimpleDispatchContext {
  readonly deps: SimpleDispatchDeps;
  readonly store: SimpleDispatchStore;
  readonly policy: SimpleDispatchPolicy;
  readonly headless: HeadlessExecutor;
  readonly ownerId: string;
  readonly leaseTtlMs: number;
  now(): number;
  log(message: string, error?: unknown): void;
  isStopped(): boolean;
  headlessTimeoutMs(): number;
  canUseWatchers(): boolean;
  ensureWatcher(task: SimpleDispatchTask): void;
  cancelWatcher(taskId: string): void;
  getHeadlessHandle(taskId: string): HeadlessRunHandle | undefined;
  deleteHeadlessHandle(taskId: string): void;
  launchHeadlessRun(task: SimpleDispatchTask, runId: string, prompt: string): void;
  computeAndSaveArtifacts(task: SimpleDispatchTask, now: number): FreshArtifactsReport | undefined;
  ensureReviewWoken(task: SimpleDispatchTask, now: number, wakeRetryMs: number): Promise<void>;
  enqueueRelay(task: SimpleDispatchTask, subject: string, runId: string, revision: string): void;
  expireRelayEvents(taskId: string, reason: string): void;
  notifySafe(task: SimpleDispatchTask, text: string): Promise<void>;
}
