/**
 * 极简 Herdr 派活核心门面：「极简交互层（5 工具）+ 无感可信内核（Trust Kernel）」。
 *
 * 内部按职责拆分为 `src/simple-dispatch/` 子域模块：
 * - `types.ts`     ：公开类型、事件主题协议与内部共享上下文
 * - `helpers.ts`   ：纯辅助函数、目录安全校验、Git worktree 与 Prompt 构造
 * - `launch.ts`    ：listWorkers / dispatch / tell / inspect
 * - `delivery.ts`  ：主 Agent 验收、新鲜产物防篡改复核、HTML 发布核验与多渠道投递
 * - `lifecycle.ts` ：resume / cancel / rework 与无头进程退出/回执对账
 * - `monitor.ts`   ：DB-only 租约心跳、单任务事件 watcher、低频对账与自动唤醒
 * - `format.ts`    ：Relay 事件判定/渲染与任务列表/详情格式化
 * - `tools.ts`     ：5 个 Pi 工具注册（worker_list / dispatch / worker_tell / task_status / task_finish）
 *
 * 本文件保持原有全部公开导出签名不变，作为唯一对外入口。
 */
import { randomUUID } from "node:crypto";
import { SystemHeadlessExecutor, type HeadlessExecutor } from "./headless-runner.ts";
import type { RelayEvent } from "./relay-inbox.ts";
import { computeFreshArtifacts, type FreshArtifactsReport } from "./simple-dispatch-artifacts.ts";
import type { SimpleDispatchPolicy } from "./simple-dispatch-policy.ts";
import type { SimpleDispatchStore, SimpleDispatchTask } from "./simple-dispatch-store.ts";
import { acceptSimpleTask } from "./simple-dispatch/delivery.ts";
import { isSimpleRelayEventValid, renderSimpleRelayEvent } from "./simple-dispatch/format.ts";
import { parseBaseline, taskOrigin } from "./simple-dispatch/helpers.ts";
import {
  dispatchSimpleTask,
  inspectSimpleTask,
  listSimpleWorkers,
  tellSimpleWorker,
} from "./simple-dispatch/launch.ts";
import { cancelSimpleTask, resumeSimpleTask, reworkSimpleTask } from "./simple-dispatch/lifecycle.ts";
import { SimpleDispatchMonitor } from "./simple-dispatch/monitor.ts";
import {
  simpleBlockedSubject,
  simpleReviewSubject,
  type DispatchInput,
  type FinishInput,
  type FinishResult,
  type SimpleDispatchContext,
  type SimpleDispatchDeps,
  type TellInput,
} from "./simple-dispatch/types.ts";

export {
  SIMPLE_BLOCKED_PREFIX,
  SIMPLE_REVIEW_PREFIX,
  simpleBlockedSubject,
  simpleReviewSubject,
  simpleTaskIdFromEvent,
  simpleTaskStageLabel,
  type DispatchInput,
  type FinishInput,
  type SimpleDispatchDeps,
  type SimpleNotifyResult,
  type TellInput,
} from "./simple-dispatch/types.ts";
export { formatSimpleTaskDetail, formatSimpleTasksList } from "./simple-dispatch/format.ts";
export { registerSimpleDispatchTools } from "./simple-dispatch/tools.ts";

/** 极简派活协调器：集中管理选人、契约与幂等派发、基线/新鲜产物核验、租约、传话、收口与事件监听监控。 */
export class SimpleDispatcher {
  readonly #deps: SimpleDispatchDeps;
  readonly #headless: HeadlessExecutor;
  readonly #now: () => number;
  readonly #ownerId: string;
  readonly #leaseTtlMs: number;
  readonly #monitor: SimpleDispatchMonitor;
  readonly #ctx: SimpleDispatchContext;

  constructor(deps: SimpleDispatchDeps) {
    this.#deps = deps;
    this.#headless = deps.headless ?? new SystemHeadlessExecutor();
    this.#now = deps.now ?? (() => Date.now());
    this.#ownerId = deps.ownerId ?? `pid:${process.pid}:${randomUUID().slice(0, 8)}`;
    this.#leaseTtlMs = deps.leaseTtlMs ?? 60_000;

    // 通过闭包延迟绑定 #monitor，使 SimpleDispatchContext 与 SimpleDispatchMonitor 共享唯一运行态实例。
    this.#ctx = {
      deps: this.#deps,
      store: this.#deps.store,
      policy: this.#deps.policy,
      headless: this.#headless,
      ownerId: this.#ownerId,
      leaseTtlMs: this.#leaseTtlMs,
      now: () => this.#now(),
      log: (message, error) => this.#log(message, error),
      isStopped: () => this.#monitor.isStopped,
      headlessTimeoutMs: () => this.#monitor.headlessTimeoutMs(),
      canUseWatchers: () => this.#monitor.canUseWatchers(),
      ensureWatcher: (task) => this.#monitor.ensureWatcher(task),
      cancelWatcher: (taskId) => this.#monitor.cancelWatcher(taskId),
      getHeadlessHandle: (taskId) => this.#monitor.getHeadlessHandle(taskId),
      deleteHeadlessHandle: (taskId) => this.#monitor.deleteHeadlessHandle(taskId),
      launchHeadlessRun: (task, runId, prompt) => this.#monitor.launchHeadlessRun(task, runId, prompt),
      computeAndSaveArtifacts: (task, now) => this.#computeAndSaveArtifacts(task, now),
      ensureReviewWoken: (task, now, wakeRetryMs) => this.#monitor.ensureReviewWoken(task, now, wakeRetryMs),
      enqueueRelay: (task, subject, runId, revision) => this.#enqueueRelay(task, subject, runId, revision),
      expireRelayEvents: (taskId, reason) => this.#expireRelayEvents(taskId, reason),
      notifySafe: (task, text) => this.#notifySafe(task, text),
    };
    this.#monitor = new SimpleDispatchMonitor(this.#ctx);
  }

  get store(): SimpleDispatchStore {
    return this.#deps.store;
  }

  get policy(): SimpleDispatchPolicy {
    return this.#deps.policy;
  }

  get ownerId(): string {
    return this.#ownerId;
  }

  /** 当前存活的单任务事件 watcher 数量（供测试与运行态观测）。 */
  get activeWatcherCount(): number {
    return this.#monitor.activeWatcherCount;
  }

  #log(message: string, error?: unknown): void {
    try { this.#deps.onLog?.(message, error); } catch { /* 日志不能中断主流程 */ }
  }

  #computeAndSaveArtifacts(task: SimpleDispatchTask, now: number): FreshArtifactsReport | undefined {
    const run = this.store.activeRun(task.id);
    const baseline = parseBaseline(run);
    if (!run || !baseline) return undefined;
    try {
      const report = computeFreshArtifacts(baseline, now);
      this.store.saveRunFreshArtifacts(task.id, run.id, report, now);
      return report;
    } catch (error) {
      this.#log(`[simple-dispatch] compute fresh artifacts failed for ${task.id}/${run.id}`, error);
      return undefined;
    }
  }

  #enqueueRelay(task: SimpleDispatchTask, subject: string, runId: string, revision: string): void {
    try {
      this.#deps.relayInbox?.enqueue({
        kind: "result",
        subject,
        runId,
        revision,
        originChannel: task.originChannel,
        ...(task.originTarget ? { originTarget: task.originTarget } : {}),
      });
    } catch (error) {
      this.#log(`[simple-dispatch] relay enqueue failed for ${subject}`, error);
    }
  }

  /** 任务已收口或进入新轮次时直接在 SQL 层按 subject 失效旧 Relay 事件，杜绝 recent(50) 漏清。 */
  #expireRelayEvents(taskId: string, reason: string): void {
    if (!this.#deps.relayInbox) return;
    try {
      this.#deps.relayInbox.expireBySubject(simpleReviewSubject(taskId), reason);
      this.#deps.relayInbox.expireBySubject(simpleBlockedSubject(taskId), reason);
    } catch (error) {
      this.#log(`[simple-dispatch] expire relay events failed for ${taskId}`, error);
    }
  }

  async #notifySafe(task: SimpleDispatchTask, text: string): Promise<void> {
    if (this.#deps.channelRouter) {
      try { await this.#deps.channelRouter.notifyText(taskOrigin(task), text); }
      catch (error) { this.#log("[simple-dispatch] channel notify failed", error); }
      return;
    }
    if (!this.#deps.notifyText) return;
    try { await this.#deps.notifyText(text); }
    catch (error) { this.#log("[simple-dispatch] notify failed", error); }
  }

  /** 列出 Herdr 实时 Agent 与每个窗格关联的活跃派活任务。 */
  listWorkers() {
    return listSimpleWorkers(this.#ctx);
  }

  /** 统一派活入口：直接传参数即可完成结构化契约、幂等去重、基线快照、选窗格派发与租约认领。 */
  dispatch(input: DispatchInput) {
    return dispatchSimpleTask(this.#ctx, input);
  }

  /** 给运行中、弹窗受阻或待验收的 Worker 传话、按键或打断改方向。 */
  tell(input: TellInput) {
    return tellSimpleWorker(this.#ctx, input);
  }

  /** 查看任务详情、Run 与新鲜产物哈希清单，并按需抓屏；不传 taskId 时返回最近任务清单。 */
  inspect(taskId?: string, readScreen = true, lines = 80) {
    return inspectSimpleTask(this.#ctx, taskId, readScreen, lines);
  }

  /** 统一收口：accept（核对新鲜产物哈希、验收并按需真实投递）/ rework（新建独立子 Run）/ cancel / resume（一键解卡并刷新快照）。 */
  finish(input: FinishInput): Promise<FinishResult> {
    const task = this.store.require(input.taskId);
    if (input.action === "resume") {
      return resumeSimpleTask(this.#ctx, task);
    }
    if (input.action === "cancel") {
      return cancelSimpleTask(this.#ctx, task, input.closePane === true, input.summary);
    }
    if (input.action === "rework") {
      return reworkSimpleTask(this.#ctx, task, input.feedback ?? "", input.force === true);
    }
    return acceptSimpleTask(this.#ctx, task, input);
  }

  /** 启动后台三层监控（DB-only 租约心跳 + 单任务事件 watcher + 低频兜底对账）。 */
  start(): void {
    this.#monitor.start();
  }

  /** 同步停止所有定时器并中止全部活跃 watcher 与无头进程（供同步清理入口与测试使用）。 */
  stop(): void {
    this.#monitor.stop();
  }

  /** 停止监控并在有界时间内排空在途异步任务，避免随后关闭 SQLite 出现 database is not open。 */
  dispose(drainTimeoutMs = 2_000): Promise<void> {
    return this.#monitor.dispose(drainTimeoutMs);
  }

  /** 执行一次 DB-only 租约心跳与 waiting_review 唤醒维护（不调用任何 Herdr CLI）。 */
  renewLeases(): Promise<void> {
    return this.#monitor.renewLeases();
  }

  tick(): Promise<void> {
    return this.#monitor.tick();
  }

  /** 判断一条极简派活 Relay 事件是否仍然有效（任务已流转走就自动失效）。 */
  isRelayEventValid(event: RelayEvent): boolean {
    return isSimpleRelayEventValid(this.store, event);
  }

  /** 生成唤醒主 Agent 的简短、清晰指令（附带当前 runId 与自动算出的新鲜产物哈希清单）。 */
  renderRelayEvent(event: RelayEvent): string {
    return renderSimpleRelayEvent(this.store, event);
  }
}
