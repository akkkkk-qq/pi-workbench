import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { DeliveryProtocol, DeliveryGoal } from './delivery-protocol.ts';
import type { GoalOrchestrator } from './goal-orchestrator.ts';
import type { ConvergenceInput, ConvergenceIssue } from './convergence.ts';
import { GoalEvents } from './goal-events.ts';
import type { BackgroundGoals } from './background-goals.ts';
import type { GoalReviewRelay } from './goal-review-relay.ts';
import type { GoalRecoveryRelay } from './recovery-relay.ts';
import type { RecoveryAssessment } from './recovery-assessment.ts';
import type { HerdrGoals } from './herdr-goals.ts';

/** The 30-minute granularity of the age gate that delays a first failure notice. */
const FAILURE_BUCKET_MS = 1800000;

/** 观察持续无法分类多久后升级为提醒（对齐上游 review_timeout 的默认 30 分钟）。 */
const OBSERVATION_TIMEOUT_MS = 1800000;

/**
 * A notification is awaited inside the shared tick promise, so one that never settles would stop
 * every later tick from re-checking any goal — silently, because the failure log is throttled.
 * 60s is far past a real Telegram round trip, and a false timeout is not silent either: the
 * durable row is finished as `unknown`, which the operator can read from the outbox.
 */
const NOTIFY_TIMEOUT_MS = 60_000;

/** `String()` and `toString()` can themselves throw; logging must never be the failure. */
function safeString(value: unknown): string {
  try { return String(value); } catch { return '<unprintable>'; }
}

/** Best-effort stack/message for the operator log. */
function describe(error: unknown): string {
  try { return error instanceof Error ? (error.stack ?? error.message) : String(error); }
  catch { return '<unprintable error>'; }
}

/**
 * Age is bucketed in 30-minute steps. SQLite timestamps are UTC without a T/Z, so they need
 * the same fix-up `Date.parse` already required. Unparseable timestamps fall into bucket 0 and
 * therefore never pass the age gate, matching the old `Date.now() - NaN >= ...` behaviour.
 */
function ageBucket(updatedAt: string, now = Date.now()): number {
  const since = Date.parse(updatedAt.includes('T') ? updatedAt : `${updatedAt.replace(' ', 'T')}Z`);
  return Number.isFinite(since) ? Math.floor((now - since) / FAILURE_BUCKET_MS) : 0;
}

type FailureTag = 'no_receipt' | 'recover_rejected' | 'classify_failed' | 'storage_unavailable' | 'receipt_invalid' | 'unexpected';

function humanFailureReason(tag: FailureTag): string {
  switch (tag) {
    case 'no_receipt': return '尚未取得所需退出收据，当前不能自动恢复';
    case 'recover_rejected': return '运行状态已经变化，原恢复操作不再适用';
    case 'classify_failed': return '无法读取当前目标或运行记录';
    case 'storage_unavailable': return '状态存储暂时不可用，后台会继续重试检查';
    case 'receipt_invalid': return '已有收据无法通过身份或退出证据校验';
    default: return '后台检查遇到未预期异常，详细错误已保留在诊断记录中';
  }
}

/** Commands are mentioned only when current evidence satisfies that command's own guard. */
function guidance(goal: DeliveryGoal, input?: ConvergenceInput, issue?: ConvergenceIssue | string, blockedDetail?: string,
  assessment?: RecoveryAssessment): string {
  if (goal.status === 'blocked') {
    // 旧版本首次正式提交可能仅被 Coder 自检阻塞；只提示核对，不承诺符合恢复门禁。
    if(goal.reviewPolicy&&goal.reworkCount===0&&!goal.verification) {
      return `${blockedDetail ?? '执行方报阻塞，需核对原提交'}。若首次正式提交仅因执行助手自检未通过而阻塞，可显式使用 /recovergoal ${goal.id} 核对原收据与退出证据；执行错误、验收或取消记录不适用，不能绕过正式验收。`;
    }
    return `${blockedDetail ?? '执行方报阻塞，但没有可读的失败检查明细'}。blocked 不支持 /recovergoal（恢复会被拒绝），返工上限也已用尽；需要人工决定下一步：修复后新开目标重跑验收，或保留现状并记录结论。`;
  }
  if (goal.status === 'rework' || goal.status === 'planning') {
    return `目标处于 ${goal.status}，/recovergoal 不适用（只对 running / verifying / needs_reconciliation / cancelling 有效）。`;
  }
  if (goal.status !== 'cancelling') {
    // 恢复指引来自只读恢复评估：只有证据确实支持时才推荐对应动作，不再用“有收据即可继续”推断。
    if (assessment) {
      switch (assessment.action) {
        case 'submit-success':
          return `已有可核验的成功收据，可使用 /recovergoal ${goal.id} 恢复提交并继续原验收协议。`;
        case 'preflight-retry':
          return `已证实启动前失败（没有 worker 进程）。可使用 /recovergoal ${goal.id} 走原启动前恢复路径；新 run 从零开始。`;
        case 'handoff-check':
          return `执行超时，退出收据有效且已核实旧执行停止；阶段文件已保留。正在交可信主 Agent 核查部分成果与缺项，核查后由协议登记同一目标的新 run，不需要手工重启。`;
        case 'await-stop-proof':
          return `已写入超时退出收据，但旧执行停止尚未核实：${assessment.blockers.join('；') || '缺少停止证据'}。当前不能登记续作，也不会据此重跑。`;
        case 'blocked-evidence':
          return `已有收据不能作为成功证据：${assessment.summary}${assessment.blockers.length ? `（${assessment.blockers.join('；')}）` : ''}。${assessment.nextAction}`;
        case 'await-evidence':
          return `主 Agent 已核查过这份证据，当前等待指定证据：${assessment.nextAction}`;
        case 'escalated':
          return `主 Agent 已核查并升级给用户决定：${assessment.nextAction}`;
        case 'budget-exhausted':
          return `执行超时且停止已核实，但${assessment.nextAction}`;
        case 'continuation-pending':
          return '已登记基础设施续作，等待执行容量启动同一目标的新 run；不要重复派单。';
        case 'continuation-running':
          return '续作 run 已启动，等待其退出收据；不要重复启动。';
        case 'cancelling':
        case 'terminal':
          return assessment.nextAction;
        default:
          break;
      }
    }
    if (input?.hasRunnerReceipt) {
      return `已有执行收据，可使用 /recovergoal ${goal.id} 重新核对并继续现有协议。`;
    }
    return '当前证据尚不足以保证恢复或关闭可以推进；请先核查运行状态、启动记录和阶段收据。';
  }
  const receiptsComplete = input && (!input.hasLaunchEvidence || input.hasRunnerReceipt);
  if (issue === 'cancellation_receipts_ready' || receiptsComplete) {
    return `退出收据已齐全，可使用 /recovergoal ${goal.id} 继续现有取消确认协议。`;
  }
  if (issue === 'cancellation_missing_receipts_terminable' && input?.terminationEligible) {
    return `进程已核实停止且没有任何退出收据；可选择 /terminategoal ${goal.id} <检查结论>。`;
  }
  if (issue === 'cancellation_partial_receipts' || input?.hasRunnerReceipt || input?.hasStoredRunEvidence) {
    return '已有部分退出收据，/terminategoal 会拒绝；后台将继续检查尚缺的迟到收据。';
  }
  if (issue === 'cancellation_worker_alive' || input?.cancellationProcessState === 'alive') {
    return '记录中的 worker 仍在运行；需先核查其停止状态，当前不能确认取消或推荐人工终止。';
  }
  return 'worker 身份或停止状态尚未核实；后台会继续检查迟到收据，当前不能确认取消或推荐人工终止。';
}

/**
 * A closed set of labels. The raw message is never used as an identity: it drifts between
 * "database is locked" and "database table is locked", carries timestamps and row ids, and
 * would make the outbox id new on every tick. A closed label keeps one identity per reason.
 */
function failureTag(error: unknown): FailureTag {
  const message = error instanceof Error ? error.message : safeString(error);
  if (message.includes('尚无退出收据') || message.includes('尚未确认进程退出')) return 'no_receipt';
  if (message.includes('运行已变化') || message.includes('不能恢复')) return 'recover_rejected';
  if (message.includes('不存在') || message.includes('没有活动运行')) return 'classify_failed';
  if (/locked|busy|SQLITE_/iu.test(message)) return 'storage_unavailable';
  if (/receipt mismatch|退出证据|收据/iu.test(message)) return 'receipt_invalid';
  return 'unexpected';
}

export class GoalMonitor {
  private timer?: NodeJS.Timeout;
  private stopped = false;
  private disposal?: Promise<void>;
  /** The guarded in-flight tick. Never rejects; `tick()` and `stop()` both await this one. */
  private inflight?: Promise<void>;
  /**
   * Log throttle only: `${goalId}:failure` / `${goalId}:escalation` → the last marker already
   * printed. Deliberately *not* part of the delivery decision — the durable outbox row owns
   * that, so a locked enqueue or claim must stay retryable on the next tick.
   */
  private readonly loggedFailures = new Map<string, string>();
  constructor(readonly protocol: DeliveryProtocol, readonly orchestrator: GoalOrchestrator, readonly events: GoalEvents,
    readonly deliver: (id: string) => Promise<unknown>, readonly notify: (text: string) => Promise<unknown>,
    readonly notifyTimeoutMs: number = NOTIFY_TIMEOUT_MS, readonly backgroundGoals?: BackgroundGoals, readonly reviewRelay?: GoalReviewRelay, readonly herdrGoals?: HerdrGoals,
    readonly recoveryRelay?: GoalRecoveryRelay) {}
  start(): void {
    if (this.stopped || this.timer) return;
    this.timer = setInterval(() => void this.tick(), 10000); this.timer.unref(); void this.tick();
  }
  /**
   * Idempotent and reliable. Resolves once the in-flight tick is done, so the pipeline
   * closes after it; repeated calls await the same teardown instead of racing it. It awaits
   * the *guarded* promise, not the raw run: awaiting `#run` would reject here, and an
   * unawaited `stop()` would then surface as an unhandled rejection.
   */
  stop(): Promise<void> { return (this.disposal ??= this.#teardown()); }
  async #teardown(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await this.inflight;
  }
  /**
   * Never rejects: this runs from a bare setInterval, so a throw would end the process.
   * Concurrent calls return the same in-flight task instead of starting a duplicate pass.
   */
  tick(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    return (this.inflight ??= this.#guard(this.#run()));
  }
  async #guard(run: Promise<void>): Promise<void> {
    try { await run; }
    catch (error) {
      // Unknown errors stay observable; they must not reach the process as uncaught, and
      // logging them must not reject the promise `stop()` is waiting on either.
      try {
        console.error(`[goal-monitor] tick failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
      } catch { /* logging is not a failure path */ }
    }
    finally { this.inflight = undefined; }
  }
  async #run(): Promise<void> {
    this.events.discardStale(id => this.protocol.getGoal(id));
    const queuedEntries = this.protocol.queuedExecutions();
    const attempted = new Set(queuedEntries.map(entry => entry.goal_id));
    // 三种来源共用持久队列顺序；直接派发仍可能竞争空位，不承诺全局 FIFO。
    for (const queued of queuedEntries) {
      if (queued.error || this.protocol.executionOwned(queued.goal_id)) continue;
      try {
        if (queued.mode === 'background') await this.advanceBackground(queued.goal_id);
        else if (queued.mode === 'herdr') await this.herdrGoals?.resumeQueued(queued.goal_id);
        else void this.orchestrator.dispatch(queued.goal_id, queued.timeout_ms, queued.workspace)
          .catch(error => this.queueAttention(queued.goal_id,error))
          .catch(error => this.#logOnce(queued.goal_id,'failure','queue-attention',describe(error)));
      } catch (error) { await this.queueAttention(queued.goal_id, error); }
    }
    for (const goal of this.backgroundGoals?.goals() ?? []) {
      if (!attempted.has(goal.id)) {
        try { await this.advanceBackground(goal.id); } catch (error) { await this.queueAttention(goal.id,error); }
      }
    }
    for (const goal of this.protocol.pendingGoals()) {
      if (attempted.has(goal.id) || this.backgroundGoals?.get(goal.id)) continue;
      if(this.protocol.queuedExecutions().some(q=>q.goal_id===goal.id&&q.error))continue;
      // A throwing goal must not block the others, and must not fail open either: it is
      // logged with a stable throttle marker and raised once per durable anomaly identity.
      try { await this.check(goal); } catch (error) { await this.escalate(goal, error); }
    }
  }
  private async advanceBackground(goalId: string): Promise<void> {
    if (!this.backgroundGoals) throw Error('后台执行接续入口未加载');
    try {
      const goal = this.protocol.getGoal(goalId);
      if (goal.status === 'needs_reconciliation' || ['executed', 'verifying'].includes(goal.status)) {
        await this.check(goal);
        return;
      }
      const current = await this.backgroundGoals.advance(goalId);
      this.reviewRelay?.wakeFollowup(goalId);
      if (current.status === 'accepted') await this.deliver(goalId);
      this.backgroundGoals.publish(this.protocol.getGoal(goalId));
      if (['blocked', 'needs_reconciliation'].includes(current.status)) await this.check(current);
    } catch (error) {
      if (this.protocol.queuedExecutions().some(q => q.goal_id === goalId)) throw error;
      const current = this.protocol.getGoal(goalId);
      if (current.activeRunId && ['running', 'verifying'].includes(current.status)) {
        this.protocol.recordRunIssue(goalId, current.activeRunId, safeString(error));
      }
      const interrupted = this.protocol.getGoal(goalId);
      if (interrupted.status === 'needs_reconciliation') {
        try { await this.check(interrupted); } catch (recoveryError) { await this.escalate(interrupted, recoveryError); }
      } else {
        this.backgroundGoals.publish(interrupted);
        await this.escalate(interrupted, error);
      }
    }
  }
  private async queueAttention(goalId:string,error:unknown):Promise<void> {
    this.protocol.recordQueueIssue(goalId,safeString(error));
    const goal=this.protocol.getGoal(goalId);
    const notice=this.events.claimAttention(goalId,`queue:${goal.activeRunId??'initial'}`,'planning','queue_failed');
    if(!notice)return;
    try {const receipt=await this.#notifyBounded(`任务排队接续需要核查：${goal.title}\n原因：${safeString(error)}\n原队列与产物保留，未自动重派；修复后可显式重试此任务。`);this.events.finish(notice,'success',receipt);}
    catch(error){this.events.finish(notice,'unknown',{error:safeString(error)});}
  }
  /** Turns an otherwise silent per-goal exception into one diagnostic and one stable notice. */
  private async escalate(goal: DeliveryGoal, error: unknown): Promise<void> {
    const tag = failureTag(error);
    const marker = `${goal.activeRunId ?? '-'}:${goal.status}:${tag}`;
    this.#logOnce(goal.id, 'failure', marker,
      `[goal-monitor] goal ${goal.id} check failed (${tag}): ${describe(error)}`);
    await this.#emitAttention(goal, `failure:${tag}`, humanFailureReason(tag), undefined, [tag, 'default']);
  }

  /**
   * Writes at most one line per slot and marker. Never throws, so it cannot fail a caller that
   * is already handling a failure; `console.error` has been observed to throw on a closed
   * stream, which must not escape into the guarded tick.
   */
  #logOnce(goalId: string, slot: "failure" | "escalation", marker: string, message: string): void {
    try {
      const key = `${goalId}:${slot}`;
      if (this.loggedFailures.get(key) === marker) return;
      this.loggedFailures.set(key, marker);
      console.error(message);
    } catch { /* logging is not a failure path */ }
  }
  /**
   * `notify` with a bounded wait. Every caller already treats a throw as "not delivered" and
   * finishes the durable row as `unknown`, which is terminal by design — so a hung transport
   * cannot turn into a duplicate send either. Without this bound the async send would keep the
   * shared tick promise alive forever, and `tick()` reuses that promise: no goal would ever be
   * re-checked again. `Promise.race` also attaches a handler to the losing promise, so a late
   * rejection from the abandoned send cannot surface as an unhandled rejection.
   */
  async #notifyBounded(text: string): Promise<unknown> {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        this.notify(text),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error(`通知在 ${this.notifyTimeoutMs}ms 内没有返回`)), this.notifyTimeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally { if (timer) clearTimeout(timer); }
  }

  /**
   * The only attention-send path. Its identity is exactly goal/run/status/stable issue: no
   * timestamp, bucket, raw error or retry counter. Queue failures are logged separately and
   * retried on the next tick; they never open a second "escalation about escalation" notice.
   */
  async #emitAttention(goal: DeliveryGoal, issue: ConvergenceIssue | string, reason: string,
    input?: ConvergenceInput, legacyTags: string[] = [], immediate = false, agedSince?: string): Promise<void> {
    // agedSince 用于与状态转换无关的等待（例如观察持续未知）；缺省仍按状态更新时间计龄。
    if (!goal.activeRunId || (!immediate && goal.status !== 'blocked' && ageBucket(agedSince ?? goal.updatedAt) < 1)) return;
    const marker = `${goal.activeRunId}:${goal.status}:${issue}`;
    try {
      const notice = this.events.claimAttention(goal.id, goal.activeRunId, goal.status, issue, legacyTags);
      if (!notice) return;
      const fresh = this.protocol.getGoal(goal.id);
      if (fresh.activeRunId !== goal.activeRunId || fresh.status !== goal.status ||
        ['accepted', 'delivered', 'cancelled', 'abandoned'].includes(fresh.status)) {
        this.events.finish(notice, 'superseded', {});
        return;
      }
      try {
        const detail = fresh.status === 'blocked' ? this.blockedDetail(fresh) : undefined;
        const assessment = await this.#assessment(fresh.id);
        const afterAssessment = this.protocol.getGoal(fresh.id);
        if (afterAssessment.activeRunId !== fresh.activeRunId || afterAssessment.status !== fresh.status || afterAssessment.updatedAt !== fresh.updatedAt) {
          this.events.finish(notice, 'superseded', {}); return;
        }
        const receipt = await this.#notifyBounded(
          `目标需要关注：${fresh.title}\n目标：${fresh.id}\nRun：${fresh.activeRunId}\n状态：${fresh.status}\n原因：${reason}\n${guidance(fresh, input, issue, detail, assessment)}`,
        );
        this.events.finish(notice, 'success', receipt);
      } catch (error) {
        this.events.finish(notice, 'unknown', { error: describe(error) });
      }
    } catch (error) {
      this.#logOnce(goal.id, 'escalation', `${marker}:${failureTag(error)}`,
        `[goal-monitor] goal ${goal.id} attention deferred (${failureTag(error)}): ${describe(error)}`);
    }
  }

  /**
   * Failed checks of the run that reported the blocker. Only recorded evidence is quoted:
   * when nothing readable exists, the notice says so instead of inventing a reason.
   */
  private blockedDetail(goal: DeliveryGoal): string {
    try {
      const review = goal.verification as {passed?:boolean;evidence?:string} | null;
      if (review?.passed === false && review.evidence?.trim()) return `验收未通过：${review.evidence.trim().slice(0,200)}`;
      const evidence = this.protocol.getActiveRunEvidence(goal.id) as
        { checks?: Array<{ name?: string; passed?: boolean }>; error?: unknown };
      const failed = (Array.isArray(evidence.checks) ? evidence.checks : [])
        .filter(check => check?.passed === false)
        .map(check => (typeof check.name === 'string' && check.name.trim() ? check.name.trim() : '未命名检查'));
      if (failed.length) return `未通过的检查：${failed.join('、')}`;
      if (evidence.error !== undefined && evidence.error !== null && String(evidence.error).trim()) {
        return `执行方报告的阻塞：${String(evidence.error).trim().slice(0, 200)}`;
      }
      return '执行方报阻塞，但没有可读的失败检查明细';
    } catch {
      return '执行方报阻塞，但当前运行没有已提交的检查证据';
    }
  }

  private async attention(goal: DeliveryGoal, input: ConvergenceInput,
    verdict: { issue: ConvergenceIssue; reason: string }): Promise<void> {
    const legacy = goal.status === 'cancelling' ? ['no_receipt', 'default'] : [];
    await this.#emitAttention(goal, verdict.issue, verdict.reason, input, legacy);
  }

  /** 只读恢复评估；测试或无恢复模块的调用方没有该方法时按“无评估”处理。 */
  async #assessment(goalId: string): Promise<RecoveryAssessment | undefined> {
    const goal = this.protocol.getGoal(goalId);
    if (!['running','verifying','needs_reconciliation'].includes(goal.status)) return undefined;
    const fn: ((id: string) => RecoveryAssessment | Promise<RecoveryAssessment>) | undefined = (this.orchestrator as { recoveryAsync?: (id: string) => Promise<RecoveryAssessment> }).recoveryAsync ??
      (this.orchestrator as { recovery?: (id: string) => RecoveryAssessment }).recovery;
    if (typeof fn !== 'function') return undefined;
    try { return await fn.call(this.orchestrator, goalId); } catch { return undefined; }
  }

  /**
   * 一次性 runner 进入待核对后的统一去向。
   *
   * 交主 Agent 核查的前提是评估给出 `handoff-check`：超时收据有效、worker 与监督器均已证实
   * 退出。评估不通过时只说明缺项或等待用户决定，不把它写成已安排，也不自动重跑。
   * 主 Agent 核查后登记续作意图，目标转回 rework，下一 tick 由既有续作分支启动新 run。
   */
  async #recoveryHandoff(goal: DeliveryGoal): Promise<void> {
    if (typeof this.orchestrator.recoveryAsync === 'function') await this.orchestrator.recoveryAsync(goal.id);
    const assessment = await this.#assessment(goal.id);
    if (assessment?.action === 'escalated') {
      await this.#emitAttention(goal, `recovery-decision:${assessment.fingerprint}`,
        `${assessment.summary}。${assessment.nextAction}`, undefined, [], true);
      return;
    }
    if (assessment?.action === 'handoff-check' && assessment.executable && this.recoveryRelay) {
      this.recoveryRelay.wake(goal.id, assessment);
      await this.#emitAttention(goal, 'execution_recovery_handoff',
        '执行超时，退出收据有效且旧执行停止已核实；阶段文件已保留，正在交主 Agent 核查');
      return;
    }
    await this.#emitAttention(goal, 'herdr_execution_uncertain',
      assessment ? `${assessment.summary}。${assessment.nextAction}` : '后台任务等待本轮收据、退出证据或人工核对；不自动重发');
  }

  /** 已登记的基础设施续作：消费唯一意图，产生同一目标的新 run。 */
  #pendingContinuation(goalId: string): boolean {
    try {
      const fn = (this.protocol as { pendingContinuation?: (id: string) => unknown }).pendingContinuation;
      return typeof fn === 'function' && Boolean(fn.call(this.protocol, goalId));
    } catch { return false; }
  }

  private async check(goal: DeliveryGoal): Promise<void> {
    if (!goal.activeRunId) return;
    this.recoveryRelay?.reconcile?.(goal.id);
    // 验收提交后崩溃仍可重建同一收尾事件；观察器不替主 Agent 决定返工内容或上线。
    this.reviewRelay?.wakeFollowup(goal.id);
    if (this.protocol.executionOwned(goal.id)) return;
    // 新 herdr-direct 目标没有常驻 Agent 绑定，按一次性 runner 收据对账；
    // 只有 executed/verifying/rework 继续走下方主验收或返工分支，其余状态不自动重发。
    if (goal.dispatchMode === 'herdr-direct' && this.protocol.getActiveRun(goal.id).agent === 'pi-runner') {
      if (!this.herdrGoals) throw Error('已登记 Herdr 执行的恢复入口未加载');
      goal = await this.herdrGoals.reconcile(goal.id);
      if (goal.status === 'accepted') { await this.deliver(goal.id); return; }
      if (goal.status === 'needs_reconciliation') {
        // 中断核查与有限 Coder 共用同一只读评估：只有退出收据有效且旧执行停止已核实时，
        // 才交可信主 Agent 核查并登记续作；证据不足仍说明缺项，不自动重跑。
        await this.#recoveryHandoff(goal);
        return;
      }
      if (!['executed', 'verifying', 'rework'].includes(goal.status)) {
        if (['blocked', 'cancelling'].includes(goal.status)) {
          await this.#emitAttention(goal, 'herdr_execution_uncertain', '后台任务等待本轮收据、退出证据或人工核对；不自动重发');
        }
        return;
      }
    }
    if (this.protocol.isHerdrGoal(goal.id)) {
      if (!this.herdrGoals) throw Error('已登记 Herdr 执行的恢复入口未加载');
      goal = await this.herdrGoals.reconcile(goal.id);
      if (goal.status==='accepted') { await this.deliver(goal.id); return; }
      // pane 停在审批/提问界面：目标保持 blocked，保留进程与 run；提醒一次，不重派、不算返工。
      if (goal.status==='blocked' && goal.blockOrigin==='herdr') {
        await this.#emitAttention(goal,'herdr_pane_blocked',
          '常驻助手停在等待输入或审批的界面；目标保持 blocked，不自动重派。处理完该轮后可恢复为 running。');
        return;
      }
      // 观察持续无法分类（pane 状态 unknown）同样不能静默：超过阈值提醒一次，状态不变。
      if (goal.status==='running' && goal.observationSince) {
        const since = Date.parse(goal.observationSince.includes('T') ? goal.observationSince : `${goal.observationSince.replace(' ','T')}Z`);
        if (Number.isFinite(since) && Date.now()-since >= OBSERVATION_TIMEOUT_MS) {
          await this.#emitAttention(goal,'observation_overdue',
            '常驻助手所在 pane 持续无法分类，尚无 runner 收据；保留当前 run，不重派，请核对 pane 状态。',
            undefined, [], false, goal.observationSince);
        }
      }
      if (!['executed','verifying'].includes(goal.status)) {
        if (['blocked','needs_reconciliation','cancelling'].includes(goal.status)) {
          await this.#emitAttention(goal,'herdr_execution_uncertain','Herdr 委派等待当前结果、停止凭据或人工核对；不自动重发');
        }
        return;
      }
    }
    this.reviewRelay?.reconcile(goal.id);
    if (!goal.activeRunId) return;
    if (this.protocol.hasPendingRework(goal.id)) {
      // 业务失败只唤醒主 Agent，由其组织具体返工并显式启动下一轮；不消费基础设施续作意图。
      this.reviewRelay?.wakeFollowup(goal.id);
      return;
    }
    if (goal.status === 'rework' && this.#pendingContinuation(goal.id)) {
      // 续作意图只能换出一个新 run；重复 tick、崩溃重启都不会启动第二次。
      const continuation = this.protocol.pendingContinuation(goal.id)!;
      if (goal.dispatchMode === 'herdr-direct' && this.herdrGoals) {
        // 一次性任务只提交启动，不在监控回合里同步等待整轮执行；收据仍由下一 tick 对账。
        void this.herdrGoals.recordExternalRun({goalId: goal.id, prompt: goal.instruction, timeoutMs: continuation.timeoutMs})
          .catch(error => this.#logOnce(goal.id, 'failure', `continuation:${continuation.intentId}`,
            `[goal-monitor] 续作启动失败：${describe(error)}`));
        return;
      }
      void this.orchestrator.dispatch(goal.id,continuation.timeoutMs,this.protocol.getActiveRun(goal.id).workspace!).catch(() => {});
      return;
    }
    if (['executed','verifying'].includes(goal.status)) {
      if (this.reviewRelay) this.reviewRelay.wake(goal.id);
      else this.protocol.recoverMainReview(goal.id);
      const current = this.protocol.getGoal(goal.id);
      if (['executed','verifying'].includes(current.status)) {
        await this.#emitAttention(current,'main_review_overdue','等待主 Pi 实际验收或证据核对；不会重新执行 Coder');
      }
      return;
    }
    // 待核对任务先异步刷新停止证明；仅释放名额，仍按原协议处理任务。
    if(goal.status==='needs_reconciliation' && typeof this.orchestrator.recoveryAsync==='function')await this.orchestrator.recoveryAsync(goal.id);
    // One classification decides what this status means; the monitor only executes it.
    const { input, verdict } = await (this.orchestrator.convergenceAsync?.(goal.id) ?? this.orchestrator.convergence(goal.id));
    const afterConvergence = this.protocol.getGoal(goal.id);
    if (afterConvergence.activeRunId !== goal.activeRunId || afterConvergence.status !== goal.status || afterConvergence.updatedAt !== goal.updatedAt) return;
    if (verdict.action === 'dead') return;
    if (this.protocol.executionOwned(goal.id)) return;
    const assessment = await this.#assessment(goal.id);
    // 异步探针等待期间取消、改指令或换 run，当前 tick 不消费旧评估。
    const currentAfterProbe = this.protocol.getGoal(goal.id);
    if (currentAfterProbe.activeRunId !== goal.activeRunId || currentAfterProbe.status !== goal.status || currentAfterProbe.updatedAt !== goal.updatedAt) return;
    if (assessment?.action === 'escalated') {
      // 明确的用户决策请求独立于旧异常提醒，按核查指纹持久去重；unknown 发送仍不重放。
      await this.#emitAttention(goal, `recovery-decision:${assessment.fingerprint}`,
        `${assessment.summary}。${assessment.nextAction}`, input, [], true);
      return;
    }
    // 执行中断先交可信主 Agent 核查；评估不通过时不冒充已安排，仍按证据缺项通知。
    if (verdict.action === 'needs_human' && this.recoveryRelay) {
      if (assessment?.action === 'handoff-check' && assessment.executable) {
        this.recoveryRelay.wake(goal.id, assessment);
        await this.attention(goal, input, { issue: 'execution_recovery_handoff',
          reason: '执行超时，退出收据有效且旧执行停止已核实；阶段文件已保留，正在交主 Agent 核查' });
        return;
      }
    }
    if (verdict.action === 'needs_human') { await this.attention(goal, input, verdict); return; }
    // Use the classified evidence snapshot, not a second lease read, to decide cancellation
    // recovery. A lease can expire between convergence() and executionOwned(); that race must
    // not turn `cancellation_waiting` (receipts still missing) into a known-failing recover().
    if (goal.status === 'cancelling' && verdict.issue === 'cancellation_waiting') return;
    if (goal.status === 'accepted') { await this.deliver(goal.id); return; }
    const receipt = join(this.orchestrator.stateRoot, goal.id, goal.activeRunId, 'coder', 'result.json');
    const id = this.events.enqueue(goal.id, goal.activeRunId, goal.status, 'reconcile', `${goal.status}:${goal.updatedAt}:coder`);
    const event = this.events.claim(id);
    if (!event) return;
    const current = this.protocol.getGoal(goal.id);
    if (current.activeRunId !== event.runId || current.status !== event.status) { this.events.finish(event, 'superseded', {}); return; }
    try {
      if (goal.status === 'cancelling' || existsSync(receipt)) {
        await this.orchestrator.recover(goal.id);
      } else throw Error('尚无退出收据；不能推断执行成功或自动重启');
      this.events.finish(event, 'success', { status: this.protocol.getGoal(goal.id).status });
    } catch (error) {
      this.events.finish(event, 'pending', { error: String(error) });
      if (existsSync(receipt) && ['running','verifying'].includes(this.protocol.getGoal(goal.id).status)) {
        this.protocol.recordRunIssue(goal.id, goal.activeRunId, String(error));
      }
      const tag = failureTag(error);
      // The raw error remains in the reconcile receipt/run diagnostic above. Human notices use
      // a stable class and readable reason, so changing row ids or stack text cannot re-notify.
      await this.#emitAttention(goal, `failure:${tag}`, humanFailureReason(tag), input, [tag, 'default']);
    }
  }
}
