import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { checkDeliveryArtifacts, deliveryTarget } from './delivery-contract.mjs';
import { EvidenceRunner, type WorkerLaunch } from './evidence-runner.ts';
import type { ExecutionStopProof } from './execution-stop.ts';
import type { GoalVerdict, MainGoalReview, ReviewClaim, ReviewOwner, ReviewPolicy } from './goal-review.ts';
import { readHerdrExecution } from './herdr-execution-evidence.ts';
import type { ProcessObservation } from './process-identity.ts';
import { gitSourceSnapshot } from './run-files.mjs';
import { taskFileHash, type TaskFile } from './task-file.ts';
import { inspectTaskSource } from './task-workspace.ts';
import * as capacity from './delivery/capacity.ts';
import type { CreateGoalInput, DeliveryContext } from './delivery/context.ts';
import * as evidence from './delivery/evidence.ts';
import * as recovery from './delivery/recovery.ts';
import * as review from './delivery/review.ts';
import * as schedules from './delivery/schedules.ts';
import { initDeliverySchema } from './delivery/schema.ts';
import {
  ExecutionCapacityWait,
  mapGoal,
  type AcceptanceCriterion,
  type ActiveRun,
  type ArtifactEvidence,
  type ContinuationReport,
  type DeliveryGoal,
  type DeliveryReceipt,
  type DeliveryStatus,
  type ExecutionCapacity,
  type GoalRequirement,
  type GoalRow,
  type PendingContinuation,
  type QueuedExecution,
  type RecoverySupport,
  type RunEvidence,
  type RunOrigin,
  type RunRow,
  type ScheduledGoal,
  type ScheduledReminder,
  type StoredRunEvidence,
} from './delivery/types.ts';

export {
  ExecutionCapacityWait,
  type AcceptanceCriterion,
  type ActiveRun,
  type ArtifactEvidence,
  type ContinuationReport,
  type DeliveryGoal,
  type DeliveryStatus,
  type ExecutionCapacity,
  type GoalRequirement,
  type PendingContinuation,
  type QueuedExecution,
  type RecoverySupport,
  type RunEvidence,
  type RunOrigin,
  type ScheduledGoal,
  type ScheduledReminder,
  type StoredRunEvidence,
};

/**
 * 交付协议统一门面：唯一持有 SQLite 连接与 BEGIN IMMEDIATE 事务边界，
 * 具体子域（定时/提醒、执行容量、证据核验、主验收、恢复与取消）拆分在 `./delivery/` 下协作。
 */
export class DeliveryProtocol {
  readonly #db: DatabaseSync;
  readonly #ctx: DeliveryContext;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.#db = new DatabaseSync(path);
    initDeliverySchema(this.#db, operation => this.#transaction(operation));
    this.#ctx = {
      db: this.#db,
      transaction: operation => this.#transaction(operation),
      run: id => this.#run(id),
      event: (goalId, runId, type, details) => this.#event(goalId, runId, type, details),
      getGoal: id => this.getGoal(id),
      getActiveRun: goalId => this.getActiveRun(goalId),
      getActiveRunEvidence: goalId => this.getActiveRunEvidence(goalId),
      isHerdrGoal: goalId => this.isHerdrGoal(goalId),
      createGoal: input => this.createGoal(input),
      assertArtifacts: goalId => this.assertArtifacts(goalId),
      assertArtifactsAsync: goalId => this.assertArtifactsAsync(goalId),
      assertExecutionCapacity: (goalId, workspace) => this.assertExecutionCapacity(goalId, workspace),
      executionOwned: goalId => this.executionOwned(goalId),
      assertInformationCurrent: goalId => this.assertInformationCurrent(goalId),
      continuationForRun: (goalId, runId) => this.continuationForRun(goalId, runId),
    };
  }

  // ── 提醒与定时目标 ──────────────────────────────────────────

  scheduleReminder(input: { requestId: string; text: string; dueAt: string; timezone: string; graceMs?: number }, now = Date.now()): ScheduledReminder {
    return schedules.scheduleReminder(this.#ctx, input, now);
  }
  reminders(): ScheduledReminder[] { return schedules.reminders(this.#ctx); }
  claimDueReminders(now = Date.now()): ScheduledReminder[] { return schedules.claimDueReminders(this.#ctx, now); }
  finishReminder(id: string, receipt: unknown): void { schedules.finishReminder(this.#ctx, id, receipt); }
  cancelReminder(id: string): ScheduledReminder { return schedules.cancelReminder(this.#ctx, id); }
  scheduleGoal(input: { title: string; instruction: string; acceptance: AcceptanceCriterion[];
    dueAt: string; timezone: string; workspace: string; latePolicy: 'run_once' | 'skip';
    notification: 'always' | 'failure_only'; graceMs?: number }, now = Date.now()): ScheduledGoal {
    return schedules.scheduleGoal(this.#ctx, input, now);
  }
  schedules(): ScheduledGoal[] { return schedules.schedules(this.#ctx); }
  /** Read-only view of the goal event log, newest first, for operational status reports. */
  recentEvents(limit = 20): Array<{ goalId: string; runId: string | null; type: string; details: string; createdAt: string }> {
    return (this.#db.prepare('SELECT goal_id,run_id,type,details_json,created_at FROM delivery_events ORDER BY id DESC LIMIT ?')
      .all(Math.max(1, Math.min(200, Math.floor(limit)))) as Array<Record<string, unknown>>)
      .map(row => ({ goalId: String(row.goal_id), runId: row.run_id === null ? null : String(row.run_id),
        type: String(row.type), details: String(row.details_json), createdAt: String(row.created_at) }));
  }
  scheduleForGoal(id: string): ScheduledGoal | undefined { return schedules.scheduleForGoal(this.#ctx, id); }
  dueSchedules(now = Date.now()): ScheduledGoal[] { return schedules.dueSchedules(this.#ctx, now); }
  cancelSchedule(id: string): ScheduledGoal { return schedules.cancelSchedule(this.#ctx, id); }
  scheduleIssue(id: string, error: string): void { schedules.scheduleIssue(this.#ctx, id, error); }
  claimScheduleNotice(id: string): boolean { return schedules.claimScheduleNotice(this.#ctx, id); }
  finishScheduleNotice(id: string, receipt: unknown): void { schedules.finishScheduleNotice(this.#ctx, id, receipt); }

  // ── 目标创建、任务文件与运行生命周期 ────────────────────────

  createGoal(input: CreateGoalInput): DeliveryGoal {
    // 新目标一律生成稳定标准 ID；主验收按 ID 对账，历史标准缺 ID 时也在这里补齐。
    const acceptance = input.acceptance.map((item, index) => ({ ...item, text: item.text.trim(),
      id: item.id ?? `item-${index + 1}`,
      method: item.method?.trim() || '实际读取产物并执行适用检查',
      required: item.required !== false,
    })).filter((item) => item.text);
    if (input.reviewStrategy && input.reviewStrategy !== 'main-pi-review') throw Error('验收策略无效：新任务统一由主 Agent 验收');
    if (new Set(acceptance.map(c => c.id)).size !== acceptance.length || acceptance.some(c => !c.id?.trim()) || !acceptance.some(c => c.required)) throw Error('验收标准 ID 必须唯一，且至少一项必选');
    const policy: ReviewPolicy = { strategy: 'main-pi-review', version: 1, standardsVersion: 1,
      reason: input.reviewReason?.trim() || '默认由主 Pi 检查执行助手产物' };
    if (!input.title.trim() || !input.instruction.trim()) throw new Error("目标标题和任务说明不能为空");
    if (acceptance.length === 0) throw new Error("至少需要一条可核验的验收标准");
    const id = randomUUID();
    const maxReworks = input.maxReworks ?? 2;
    if (!Number.isInteger(maxReworks) || maxReworks < 0 || maxReworks > 5) throw new Error("返工次数必须在 0 到 5 之间");
    const maxRecoveries = input.maxRecoveries ?? 2;
    if (!Number.isInteger(maxRecoveries) || maxRecoveries < 0 || maxRecoveries > 3) throw new Error('基础设施续作次数必须在 0 到 3 之间');
    const dispatchMode = input.dispatchMode ?? 'finite';
    if (dispatchMode !== 'finite' && dispatchMode !== 'herdr-direct') throw Error('dispatchMode 必须是 finite 或 herdr-direct');
    const deliveryFileName = input.deliveryFileName?.trim() || null;
    if (input.pageDelivery && (!input.pageDelivery.destination.trim() || !['private', 'public'].includes(input.pageDelivery.visibility) || !deliveryFileName?.toLowerCase().endsWith('.html'))) throw Error('页面交付需要明确渠道、访问范围和单个 HTML 交付文件名');
    if (deliveryFileName && (deliveryFileName === '.' || deliveryFileName === '..' || /[\\/\x00-\x1f]/.test(deliveryFileName))) throw Error('交付文件名必须是单个普通文件名');
    this.#db.prepare(`
      INSERT INTO delivery_goals(id,title,instruction,acceptance_json,status,max_reworks,max_recoveries,dispatch_mode,delivery_file_name,review_policy_json,page_delivery_json)
      VALUES(?,?,?,?,'planning',?,?,?,?,?,?)
    `).run(id, input.title.trim(), input.instruction.trim(), JSON.stringify(acceptance), maxReworks, maxRecoveries, dispatchMode, deliveryFileName, JSON.stringify(policy), input.pageDelivery ? JSON.stringify(input.pageDelivery) : null);
    this.#event(id, null, "goal_created", { acceptance });
    return this.getGoal(id);
  }

  /** 在首次派发前保存任务命令，排队、重启和返工沿用；已有运行不替换命令。 */
  setWorkerLaunch(goalId: string, launch: WorkerLaunch): void {
    this.#transaction(() => {
      const goal = this.getGoal(goalId), previous = this.workerLaunch(goalId);
      if (JSON.stringify(previous) === JSON.stringify(launch)) return;
      if (goal.status !== 'planning' || goal.activeRunId) throw Error('已有运行不能替换执行命令');
      this.#db.prepare('UPDATE delivery_goals SET worker_launch_json=? WHERE id=?').run(JSON.stringify(launch), goalId);
    });
  }
  workerLaunch(goalId: string): WorkerLaunch | undefined {
    const row = this.#db.prepare('SELECT worker_launch_json FROM delivery_goals WHERE id=?').get(goalId);
    return row?.worker_launch_json ? JSON.parse(String(row.worker_launch_json)) : undefined;
  }

  setPlanningReworkLimit(goalId: string, maxReworks: number, reason: string): DeliveryGoal {
    if (!Number.isInteger(maxReworks) || maxReworks < 0 || maxReworks > 5) throw new Error("返工次数必须在 0 到 5 之间");
    if (!reason.trim()) throw new Error('必须记录调整返工上限的原因');
    return this.#transaction(() => {
      const goal = this.getGoal(goalId);
      const priorRun = this.#db.prepare('SELECT 1 FROM delivery_runs WHERE goal_id=? LIMIT 1').get(goalId);
      if (goal.status !== 'planning' || goal.activeRunId || priorRun || goal.reworkCount !== 0) {
        throw new Error('只能调整尚未启动的 planning 目标');
      }
      if (goal.maxReworks === maxReworks) return goal;
      this.#db.prepare('UPDATE delivery_goals SET max_reworks=?,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(maxReworks, goalId);
      this.#event(goalId, null, 'rework_limit_updated', { previous: goal.maxReworks, maxReworks, reason: reason.trim() });
      return this.getGoal(goalId);
    });
  }

  /**
   * 任务文件、目标与派发身份在同一事务内登记。
   *
   * 同一个 task_id 只建一个目标：相同内容重复提交返回已有目标（回执丢失不等于再派一次），
   * 内容变化直接拒绝，需求变化走补存与验收标准协议。派发本身由 HerdrGoals 负责，
   * 这里只保证「任务身份与任务包在提交前已经落盘」。
   */
  registerTaskFile(spec: TaskFile, sourcePath: string): DeliveryGoal {
    if (spec.review_strategy !== 'main-pi-review') throw Error('review_strategy 仅支持 main-pi-review：验收统一由主 Agent 完成');
    if (!isAbsolute(sourcePath)) throw Error('任务文件须使用绝对路径');
    const hash = taskFileHash(spec);
    return this.#transaction(() => {
      const existing = this.#db.prepare('SELECT * FROM delivery_task_files WHERE task_id=?').get(spec.task_id) as
        { goal_id: string; spec_hash: string } | undefined;
      if (existing && existing.spec_hash !== hash) throw Error('同一 task_id 的任务包已固定；需求变化请使用补充或验收标准协议，不能覆盖或重复派单');
      if (existing) return this.getGoal(existing.goal_id);
      // 可确定的目录、脏工作树与基线错误先拒绝，避免锁定一份无法补齐 base_ref 的任务包。
      // 启动时 prepare 仍复核；检查后的并发变化不会绕过工作树身份门禁。
      inspectTaskSource(spec.workspace, spec.base_ref);
      const goal = this.createGoal({
        title: spec.title, instruction: spec.instruction,
        acceptance: spec.acceptance, reviewStrategy: spec.review_strategy,
        ...(spec.review_reason ? { reviewReason: spec.review_reason } : {}),
        maxReworks: spec.max_reworks, deliveryFileName: spec.delivery_file_name,
        // 页面渠道随任务包一起固定；没有 page_delivery 的报告仍按 HTML 附件投递。
        ...(spec.page_delivery ? { pageDelivery: spec.page_delivery } : {}),
        // 保留任务文件派发的存储标识，实际宿主由 worker_kind 和 runner 配置决定。
        dispatchMode: 'herdr-direct',
      });
      this.#db.prepare('INSERT INTO delivery_task_files(task_id,goal_id,spec_json,spec_hash,source_path) VALUES(?,?,?,?,?)')
        .run(spec.task_id, goal.id, JSON.stringify(spec), hash, resolve(sourcePath));
      this.#event(goal.id, null, 'task_file_registered', { taskId: spec.task_id, specHash: hash, sourcePath: resolve(sourcePath) });
      return this.getGoal(goal.id);
    });
  }
  /** 已登记的任务包；历史目标与其他入口创建的目标没有记录。 */
  taskFileForGoal(goalId: string): TaskFile | undefined {
    const row = this.#db.prepare('SELECT spec_json FROM delivery_task_files WHERE goal_id=?').get(goalId) as { spec_json: string } | undefined;
    return row ? JSON.parse(String(row.spec_json)) as TaskFile : undefined;
  }
  taskFileRecord(taskId: string) {
    const row = this.#db.prepare('SELECT * FROM delivery_task_files WHERE task_id=?').get(taskId) as
      { goal_id: string; spec_json: string; spec_hash: string; source_path: string; created_at: string } | undefined;
    if (!row) throw Error('任务文件尚未登记');
    return { taskId, goalId: String(row.goal_id), spec: JSON.parse(String(row.spec_json)) as TaskFile,
      specHash: String(row.spec_hash), sourcePath: String(row.source_path), createdAt: String(row.created_at) };
  }

  /**
   * 开启一次 run。
   *
   * `claim.launchCommandHash` 是调用方声明要执行的命令指纹；它与 `runner_started_at` 一起
   * 在同一事务内落库，**早于**任何进程启动（对齐作者 `task_protocol.py:296` 先记账、`:304` 再执行）。
   * 这样即使进程启动阶段整个进程崩掉，重启后也能凭 `runner_started_at` 判定「已认领、结果未知」，
   * 而不会误判为「从未启动」并重复派发。
   */
  startRun(goalId: string, agent: string, workspace?: string, artifactPaths: string[] = [], suppliedRunId?: string,
    options: { origin?: RunOrigin; budgetMs?: number; claim?: { launchCommandHash: string };
      herdrDispatch?: { parentRunId: string | null; prompt: string };
      revalidateContinuation?: () => { fingerprint: string; executable: boolean; blockers: string[] } } = {}): DeliveryGoal {
    if (!agent.trim()) throw new Error("Agent 名称不能为空");
    const runId = suppliedRunId ?? randomUUID();
    const baseline = artifactPaths.map((path) => evidence.snapshot(path));
    return this.#transaction(() => {
      const goal = this.getGoal(goalId);
      if (!["planning", "rework"].includes(goal.status)) throw new Error(`目标 ${goalId} 当前不能开始新运行`);
      if (options.herdrDispatch) {
        const { parentRunId, prompt } = options.herdrDispatch;
        if (goal.activeRunId !== parentRunId) throw Error('目标运行已变化，请重新核对后派发');
        const queued = this.queuedHerdrExecution(goalId);
        if (queued && (queued.workspace !== workspace || queued.timeout_ms !== options.budgetMs ||
            (queued.run_prompt !== null && queued.run_prompt !== prompt))) {
          throw Error('排队参数已固定，不能覆盖');
        }
      }
      this.assertInformationCurrent(goalId);
      this.assertExecutionCapacity(goalId, workspace);
      // 续作意图在启动事务内消费：登记的意图只能换出一个新 run，不能重复执行。
      const continuation = recovery.continuationRow(this.#ctx, goalId, goal.activeRunId);
      const origin: RunOrigin = options.origin ?? (continuation ? 'infrastructure' : goal.status === 'rework' ? 'rework' : 'initial');
      if (origin === 'infrastructure' && !continuation) throw new Error('没有已核查登记的基础设施续作意图');
      if (continuation && origin !== 'infrastructure') throw new Error('已登记的续作意图必须以基础设施续作启动');
      if (continuation) {
        const report = JSON.parse(continuation.report_json) as ContinuationReport;
        const check = options.revalidateContinuation?.();
        if (!check?.executable || check.fingerprint !== continuation.fingerprint) {
          throw new Error(`续作启动前证据已变化或停止尚未核实，必须重新核查：${check?.blockers.join('；') || '缺少有效的启动前评估'}`);
        }
        if (agent !== 'pi-runner' || workspace !== report.workspace) throw Error('续作执行来源或工作区与核查记录不一致');
        evidence.assertInheritance(report.inheritance, report.workspace);
        const support = this.recoverySupport(goalId);
        if (support.count >= support.max || continuation.timeout_ms > support.budgetMs ||
          support.spentMs + continuation.timeout_ms > support.cumulativeLimitMs) throw Error('续作启动前预算已不再有效');
      }
      this.#db.prepare(`
        INSERT INTO delivery_runs(id,goal_id,agent,workspace,status,baseline_json,origin,parent_run_id,runner_started_at,launch_command_hash)
        VALUES(?,?,?,?,'running',?,?,?,?,?)
      `).run(runId, goalId, agent.trim(), workspace ?? null, JSON.stringify(baseline), origin,
        origin === 'initial' ? null : goal.activeRunId,
        // 认领时间与命令指纹在此一次性写入：此刻进程还没启动，崩溃后仍能读到「已认领」。
        options.claim ? new Date().toISOString() : null,
        options.claim?.launchCommandHash ?? null);
      this.#db.prepare(`UPDATE delivery_goals SET status='running',active_run_id=?,block_origin=NULL,observation_at=NULL,observation_state=NULL,observation_since=NULL,updated_at=CURRENT_TIMESTAMP WHERE id=?`)
        .run(runId, goalId);
      if (origin === 'initial') {
        const budget = Number.isFinite(options.budgetMs) && Number(options.budgetMs) > 0 ? Math.trunc(Number(options.budgetMs)) : null;
        if (budget) this.#db.prepare('UPDATE delivery_goals SET execution_budget_ms=? WHERE id=? AND execution_budget_ms IS NULL').run(budget, goalId);
      }
      if (continuation) {
        const consumed = this.#db.prepare("UPDATE delivery_continuations SET state='started',new_run_id=?,started_at=CURRENT_TIMESTAMP WHERE intent_id=? AND state='intent'").run(runId, continuation.intent_id);
        if (consumed.changes !== 1) throw new Error('续作意图已被其他启动消费');
        this.#db.prepare('UPDATE delivery_goals SET recovery_count=recovery_count+1,recovery_spent_ms=recovery_spent_ms+? WHERE id=?')
          .run(continuation.timeout_ms, goalId);
      }
      this.#event(goalId, runId, "run_started", { agent, workspace, baseline, origin, ...(continuation ? { parentRunId: goal.activeRunId, intentId: continuation.intent_id } : {}) });
      this.#db.prepare('DELETE FROM delivery_execution_queue WHERE goal_id=?').run(goalId);
      if (goal.activeRunId) this.#db.prepare("UPDATE delivery_followups SET state='started',next_run_id=? WHERE goal_id=? AND run_id=? AND kind IN ('rework','continuation') AND state='pending'").run(runId, goalId, goal.activeRunId);
      return this.getGoal(goalId);
    });
  }

  submitRun(goalId: string, runId: string, runEvidence: RunEvidence): DeliveryGoal {
    const goal = this.getGoal(goalId);
    if (!["running", "needs_reconciliation"].includes(goal.status) || goal.activeRunId !== runId) throw new Error("只能提交当前正在运行的 run");
    const run = this.#run(runId);
    if (run.status !== 'running') throw new Error('当前 run 已进入验收或结束，不能重复提交');
    if (run.agent === 'pi-runner') {
      if (!runEvidence.runnerReceipt) throw new Error('Runner receipt required');
      // 提交前再核对一遍本轮认领时间；旧格式收据没有该字段时只保留原身份校验。
      const receipt = new EvidenceRunner().read({ dir: dirname(runEvidence.runnerReceipt), taskId: goalId, runId, phase: 'coder',
        ...(run.runner_started_at ? { startedAt: run.runner_started_at } : {}) });
      if (JSON.stringify(runEvidence.artifacts) !== JSON.stringify(receipt.artifacts.map(a => a.path))) throw new Error('Runner artifacts mismatch');
      if (JSON.stringify(runEvidence.checks) !== JSON.stringify(receipt.business.checks) || runEvidence.summary !== receipt.business.summary) throw new Error('Runner business evidence mismatch');
    }
    if (run.agent === 'herdr-agent') {
      if (!this.isHerdrGoal(goalId)) throw Error('Herdr 执行尚未登记到统一目标');
      if (!runEvidence.herdrReceipt || runEvidence.runnerReceipt) throw Error('Registered Herdr result evidence required');
      const result = readHerdrExecution(this.#db, runEvidence.herdrReceipt, goalId, runId);
      const checks = result.checks.map(c => ({ name: c.name, passed: c.passed, details: c.evidence }));
      if (JSON.stringify(runEvidence.artifacts) !== JSON.stringify(result.artifacts.map(a => a.path)) ||
        runEvidence.summary !== result.summary || JSON.stringify(runEvidence.checks) !== JSON.stringify(checks)) throw Error('Herdr result evidence mismatch');
    }
    const artifacts = runEvidence.artifacts.map((path) => evidence.evidenceFor(path, run.baseline_json));
    if (artifacts.length === 0) throw new Error("执行结果必须包含至少一个产物");
    if (artifacts.some((item) => item.size === 0)) throw new Error("产物不能为空文件");
    if ((run.origin ?? 'initial') === 'infrastructure') evidence.assertContinuationArtifacts(this.#ctx, goalId, runId, artifacts);
    const checks = runEvidence.checks ?? [];
    const sourceSnapshot = run.workspace ? gitSourceSnapshot(run.workspace) : undefined;
    const payload = { ...runEvidence, artifacts, checks, sourceSnapshot };
    return this.#transaction(() => {
      const current = this.getGoal(goalId);
      if (!["running", "needs_reconciliation"].includes(current.status) || current.activeRunId !== runId) throw new Error("只能提交当前正在运行的 run");
      if (this.#run(runId).status !== 'running') throw new Error('当前 run 已进入验收或结束，不能重复提交');
      // 接手标记与结果状态在同一写事务中检查，防止另一实例在接手期间推进验收。
      if (run.agent === 'herdr-agent' && this.#db.prepare('PRAGMA table_info(herdr_goal_bindings)').all()
        .some(column => column.name === 'user_handoff_run_id') &&
        this.#db.prepare('SELECT 1 FROM herdr_goal_bindings WHERE goal_id=? AND user_handoff_run_id=?').get(goalId, runId)) {
        throw Error('当前 Herdr 会话由用户接手，请先交回主 Pi');
      }
      // 正式目标的自检只作为验收证据，不能由执行者代替主验收判定终局。
      // 明确执行错误保持阻塞；自检未通过仍进入 executed，由主 Agent 实际检查后决定。
      const status = runEvidence.error ? "blocked" : "executed";
      this.#db.prepare(`UPDATE delivery_runs SET status=?,evidence_json=?,finished_at=CURRENT_TIMESTAMP WHERE id=?`)
        .run(status, JSON.stringify(payload), runId);
      this.#db.prepare(`UPDATE delivery_goals SET status=?,updated_at=CURRENT_TIMESTAMP WHERE id=?`).run(status, goalId);
      this.#event(goalId, runId, "run_submitted", payload);
      return this.getGoal(goalId);
    });
  }

  // ── 验收、证据核验与需求补充 ────────────────────────────────

  recordAcceptanceForFixture(goalId: string, passed: boolean, evidenceText: string, expectedRunId?: string): DeliveryGoal {
    return review.recordAcceptanceForFixture(this.#ctx, goalId, passed, evidenceText, expectedRunId);
  }
  isHerdrGoal(goalId: string): boolean {
    if (!this.#db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='herdr_goal_bindings'").get()) return false;
    return !!this.#db.prepare('SELECT 1 FROM herdr_goal_bindings WHERE goal_id=?').get(goalId);
  }
  assertArtifacts(goalId: string): void { evidence.assertArtifacts(this.#ctx, goalId); }
  async assertArtifactsAsync(goalId: string): Promise<void> { await evidence.assertArtifactsAsync(this.#ctx, goalId); }
  reviewRevision(goalId: string): string { return review.reviewRevision(this.#ctx, goalId); }
  hasPendingRework(goalId: string): boolean { return review.hasPendingRework(this.#ctx, goalId); }
  mainReviewDisposition(goalId: string, runId: string): string | undefined { return review.mainReviewDisposition(this.#ctx, goalId, runId); }
  recoverMainReview(goalId: string, now = Date.now()): DeliveryGoal { return review.recoverMainReview(this.#ctx, goalId, now); }
  mainReviewWaiting(goalId: string): boolean { return review.mainReviewWaiting(this.#ctx, goalId); }
  mainReviewInspectionReady(goalId: string, owner: ReviewOwner, now = Date.now()): boolean {
    return review.mainReviewInspectionReady(this.#ctx, goalId, owner, now);
  }
  beginMainReview(goalId: string, runId: string, owner: ReviewOwner, stateRoot: string, now = Date.now()): ReviewClaim & { criteria: AcceptanceCriterion[]; execution: StoredRunEvidence; workspace: string | null } {
    return review.beginMainReview(this.#ctx, goalId, runId, owner, stateRoot, now);
  }
  mainReviewVerdict(token: string, passed: boolean, evidenceText: string): GoalVerdict {
    return review.mainReviewVerdict(this.#ctx, token, passed, evidenceText);
  }
  submitMainReview(token: string, mainReview: MainGoalReview, owner: ReviewOwner, now = Date.now(), recovering = false): DeliveryGoal {
    return review.submitMainReview(this.#ctx, token, mainReview, owner, now, recovering);
  }
  assertInformationCurrent(goalId: string): void { review.assertInformationCurrent(this.#ctx, goalId); }
  rememberRequirement(input: GoalRequirement): DeliveryGoal { return review.rememberRequirement(this.#ctx, input); }
  applyRequirements(goalId: string): DeliveryGoal { return review.applyRequirements(this.#ctx, goalId); }
  retryMainReview(goalId: string, reason: string): DeliveryGoal { return review.retryMainReview(this.#ctx, goalId, reason); }
  reviseReviewCriteria(goalId: string, acceptance: AcceptanceCriterion[], reason: string): DeliveryGoal {
    return review.reviseReviewCriteria(this.#ctx, goalId, acceptance, reason);
  }

  // ── 确认送达与基础查询 ──────────────────────────────────────

  #commitDelivery(goalId: string, expectedRunId: string | null, receipt: DeliveryReceipt): DeliveryGoal {
    return this.#transaction(() => {
      const goal = this.getGoal(goalId);
      if (goal.status !== "accepted") throw new Error("只有验收通过的目标才能确认送达");
      if (goal.activeRunId !== expectedRunId) throw new Error("目标运行已变化，不能确认旧送达");
      if (goal.pageDelivery) {
        if (!this.#db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='page_publications'").get()) throw Error('缺少页面发布证明');
        const published = this.#db.prepare('SELECT * FROM page_publications WHERE goal_id=? AND run_id=?').get(goalId, goal.activeRunId!);
        const proof = receipt.verificationId && this.#db.prepare('SELECT * FROM page_verifications WHERE id=? AND publication_id=?').get(receipt.verificationId, receipt.publicationId ?? '');
        if (!published || !proof || proof.sha256 !== receipt.sha256 || proof.size !== receipt.fileSize || proof.url !== receipt.pageUrl || published.id !== receipt.publicationId || published.url !== receipt.pageUrl || published.destination !== goal.pageDelivery.destination || published.visibility !== goal.pageDelivery.visibility || published.sha256 !== receipt.sha256 || published.size !== receipt.fileSize || receipt.channel !== 'telegram') throw Error('页面交付缺少当前已核对页面及 Telegram 回执');
      }
      if (!receipt.channel || !receipt.target || !receipt.messageId) throw new Error("投递凭据必须包含 channel、target 和 messageId");
      if (goal.deliveryFileName) {
        const stored = this.getActiveRunEvidence(goalId);
        const dRun = this.getActiveRun(goalId);
        // Same structured rule as the acceptance gate and the worker self-check: the receipt can
        // only be accepted for the one artifact the goal declared.
        const check = checkDeliveryArtifacts(deliveryTarget({ deliveryFileName: goal.deliveryFileName,
          workspace: dRun.workspace ?? '', runId: goal.activeRunId ?? '' }), stored.artifacts);
        const files = stored.artifacts.filter(a => basename(a.path) === goal.deliveryFileName);
        if (!check.ok || receipt.fileName !== goal.deliveryFileName || receipt.sha256 !== files[0].sha256 || receipt.fileSize !== files[0].size) {
          throw Error('文件投递回执必须匹配当前 Run 的验收产物');
        }
      }
      const delivery = { ...receipt, runId: goal.activeRunId, deliveredAt: new Date().toISOString() };
      this.#db.prepare(`UPDATE delivery_goals SET status='delivered',delivery_json=?,updated_at=CURRENT_TIMESTAMP WHERE id=?`)
        .run(JSON.stringify(delivery), goalId);
      this.#event(goalId, goal.activeRunId, "delivered", delivery);
      return this.getGoal(goalId);
    });
  }

  confirmDelivery(goalId: string, receipt: DeliveryReceipt): DeliveryGoal {
    // 将耗时的产物/Git 快照校验移出 BEGIN IMMEDIATE 写事务；进入写事务后复核 status/activeRunId 未并发变化。
    const preGoal = this.getGoal(goalId);
    if (preGoal.status !== "accepted") throw new Error("只有验收通过的目标才能确认送达");
    this.assertArtifacts(goalId);
    return this.#commitDelivery(goalId, preGoal.activeRunId, receipt);
  }

  /**
   * 异步版确认送达：发网后使用非阻塞异步产物与源码快照核验（移出写事务），并在写事务内原子落库。
   * 注意：此处抛出的任何异常绝不能转为 DeliveryNotSentError，以守住发网后落 unknown 的防重边界。
   */
  async confirmDeliveryAsync(goalId: string, receipt: DeliveryReceipt): Promise<DeliveryGoal> {
    const preGoal = this.getGoal(goalId);
    if (preGoal.status !== "accepted") throw new Error("只有验收通过的目标才能确认送达");
    await this.assertArtifactsAsync(goalId);
    return this.#commitDelivery(goalId, preGoal.activeRunId, receipt);
  }

  getGoal(id: string): DeliveryGoal {
    const row = this.#db.prepare("SELECT * FROM delivery_goals WHERE id=?").get(id) as GoalRow | undefined;
    if (!row) throw new Error(`目标 ${id} 不存在`);
    const goal = mapGoal(row);
    if (['executed', 'verifying'].includes(goal.status)) {
      const reviewRow = this.#db.prepare("SELECT state FROM delivery_reviews WHERE goal_id=? AND run_id=? AND state IN ('checking','unknown') ORDER BY rowid DESC LIMIT 1").get(id, goal.activeRunId!) as { state: 'checking' | 'unknown' } | undefined;
      goal.reviewState = reviewRow?.state ?? 'pending';
    }
    return goal;
  }

  recentGoals(limit = 10): DeliveryGoal[] {
    return (this.#db.prepare("SELECT * FROM delivery_goals ORDER BY created_at DESC LIMIT ?")
      .all(Math.max(1, Math.min(50, Math.trunc(limit)))) as unknown as GoalRow[]).map(mapGoal);
  }

  protectedArtifactPaths(): string[] {
    const rows = this.#db.prepare("SELECT r.evidence_json FROM delivery_goals g JOIN delivery_runs r ON r.id=g.active_run_id WHERE r.evidence_json IS NOT NULL").all();
    return rows.flatMap(row => (JSON.parse(String(row.evidence_json)) as StoredRunEvidence).artifacts.map(a => a.path));
  }

  pendingGoals(): DeliveryGoal[] {
    return (this.#db.prepare("SELECT * FROM delivery_goals WHERE active_run_id IS NOT NULL AND status NOT IN ('delivered','cancelled','planning') ORDER BY updated_at").all() as unknown as GoalRow[]).map(row => this.getGoal(row.id));
  }

  /** 只识别显式后台登记；历史任务没有该表或记录时保持原行为。 */
  isBackgroundGoal(goalId: string): boolean {
    return !!this.#db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='background_goals'").get() &&
      !!this.#db.prepare('SELECT 1 FROM background_goals WHERE goal_id=?').get(goalId);
  }

  getActiveRunEvidence(goalId: string): StoredRunEvidence {
    const goal = this.getGoal(goalId);
    if (!goal.activeRunId) throw new Error("目标还没有运行记录");
    const run = this.#run(goal.activeRunId);
    if (!run.evidence_json) throw new Error("当前运行还没有提交产物证据");
    return JSON.parse(run.evidence_json) as StoredRunEvidence;
  }

  getActiveRun(goalId: string): ActiveRun {
    const goal = this.getGoal(goalId);
    if (!goal.activeRunId) throw new Error("目标还没有活动运行");
    const run = this.#run(goal.activeRunId);
    return {
      id: run.id,
      agent: run.agent,
      status: run.status,
      hasEvidence: Boolean(run.evidence_json),
      startedAt: run.started_at,
      workspace: run.workspace,
      origin: (run.origin ?? 'initial') as RunOrigin,
      parentRunId: run.parent_run_id ?? null,
      runnerStartedAt: run.runner_started_at ?? null,
      launchCommandHash: run.launch_command_hash ?? null,
    };
  }

  recordRunIssue(goalId: string, runId: string, message: string): void {
    this.#transaction(() => {
      const goal = this.getGoal(goalId);
      if (goal.activeRunId !== runId) throw new Error("不能记录过期 run 的错误");
      this.#event(goalId, runId, "run_attention_required", { message, status: goal.status });
      if (['running', 'executed', 'verifying'].includes(goal.status)) {
        this.#db.prepare("UPDATE delivery_runs SET status=? WHERE id=?").run(goal.status, runId);
        this.#db.prepare("UPDATE delivery_goals SET status='needs_reconciliation',updated_at=CURRENT_TIMESTAMP WHERE id=?").run(goalId);
      }
    });
  }

  // ── 执行容量、排队与租约 ────────────────────────────────────

  setExecutionLimit(input: { maxConcurrent: number }): void { capacity.setExecutionLimit(this.#ctx, input); }
  recordStoppedExecution(proof: ExecutionStopProof): boolean { return capacity.recordStoppedExecution(this.#ctx, proof); }
  executionCapacity(): ExecutionCapacity { return capacity.executionCapacity(this.#ctx); }
  assertExecutionCapacity(goalId: string, workspace?: string): void { capacity.assertExecutionCapacity(this.#ctx, goalId, workspace); }
  queueExecution(goalId: string, workspace: string, timeoutMs: number, mode: QueuedExecution['mode'],
    dispatch?: { parentRunId: string | null; prompt: string }): void {
    capacity.queueExecution(this.#ctx, goalId, workspace, timeoutMs, mode, dispatch);
  }
  queuedHerdrExecution(goalId: string): (QueuedExecution & { run_prompt: string | null }) | undefined {
    return capacity.queuedHerdrExecution(this.#ctx, goalId);
  }
  recordQueueIssue(goalId: string, error: string): void { capacity.recordQueueIssue(this.#ctx, goalId, error); }
  queuedExecutions(): QueuedExecution[] { return capacity.queuedExecutions(this.#ctx); }
  acquireExecution(goalId: string, token: string, now = Date.now()): boolean { return capacity.acquireExecution(this.#ctx, goalId, token, now); }
  renewExecution(goalId: string, token: string): void { capacity.renewExecution(this.#ctx, goalId, token); }
  releaseExecution(goalId: string, token: string): void { capacity.releaseExecution(this.#ctx, goalId, token); }
  executionOwned(goalId: string): boolean { return capacity.executionOwned(this.#ctx, goalId); }
  executionOwnedBy(goalId: string, token: string): boolean { return capacity.executionOwnedBy(this.#ctx, goalId, token); }

  // ── 恢复、续作与取消 ────────────────────────────────────────

  recoverySupport(goalId: string): RecoverySupport { return recovery.recoverySupport(this.#ctx, goalId); }
  pendingContinuation(goalId: string): PendingContinuation | null { return recovery.pendingContinuation(this.#ctx, goalId); }
  continuationForRun(goalId: string, runId: string): PendingContinuation | null { return recovery.continuationForRun(this.#ctx, goalId, runId); }
  recoveryRecord(goalId: string, runId: string): { fingerprint: string; disposition: string; report: ContinuationReport } | undefined {
    return recovery.recoveryRecord(this.#ctx, goalId, runId);
  }
  recoveryCheckRevision(goalId: string, runId: string): number { return recovery.recoveryCheckRevision(this.#ctx, goalId, runId); }
  recoveryDisposition(goalId: string, runId: string, fingerprint?: string): string | undefined {
    return recovery.recoveryDisposition(this.#ctx, goalId, runId, fingerprint);
  }
  recordRecoveryCheck(goalId: string, runId: string, input: {
    fingerprint: string; disposition: 'continue' | 'wait' | 'escalate' | 'accept-path';
    report: ContinuationReport; decidedBy?: string;
  }): void {
    recovery.recordRecoveryCheck(this.#ctx, goalId, runId, input);
  }
  recordRecoveryDisposition(goalId: string, runId: string, input: {
    fingerprint: string; disposition: 'wait' | 'escalate'; report: ContinuationReport; decidedBy?: string; authorize: () => void;
  }): void {
    recovery.recordRecoveryDisposition(this.#ctx, goalId, runId, input);
  }
  registerContinuation(goalId: string, parentRunId: string, input: {
    fingerprint: string; report: ContinuationReport; timeoutMs: number; decidedBy?: string;
    revalidate: () => { fingerprint: string; executable: boolean; blockers: string[] };
    authorize?: () => void;
  }): { goal: DeliveryGoal; intentId: string } {
    return recovery.registerContinuation(this.#ctx, goalId, parentRunId, input);
  }
  invalidateContinuation(goalId: string, intentId: string, reason: string): void {
    recovery.invalidateContinuation(this.#ctx, goalId, intentId, reason);
  }
  /**
   * 记录一次观察（Herdr pane 状态）。只写观察字段，不动 updated_at：它是状态转换时间，
   * 监控的提醒年龄门禁依赖它。持续无法分类时保留首次出现时间，能分类后立即清除。
   */
  recordObservation(goalId: string, runId: string, state: string): void {
    const goal = this.getGoal(goalId);
    if (goal.activeRunId !== runId) return; // 迟到的观察不能写到新 run 上
    const uncertain = state === 'unknown';
    const since = uncertain
      ? (goal.observationState === 'unknown' && goal.observationSince ? goal.observationSince : new Date().toISOString())
      : null;
    this.#db.prepare('UPDATE delivery_goals SET observation_at=CURRENT_TIMESTAMP,observation_state=?,observation_since=? WHERE id=? AND active_run_id=?')
      .run(state, since, goalId, runId);
  }

  /**
   * pane 主动阻塞（等待审批或回答）：保留 run、进程和 pane，不消耗业务返工，也不重派。
   * 只有运行中的目标会被改为 blocked；重复观察是幂等的。
   */
  markBlocked(goalId: string, runId: string, origin: 'herdr', message: string): DeliveryGoal {
    return this.#transaction(() => {
      const goal = this.getGoal(goalId);
      if (goal.activeRunId !== runId) throw new Error('不能阻塞过期 run');
      if (goal.status !== 'running') return goal;
      this.#db.prepare("UPDATE delivery_goals SET status='blocked',block_origin=?,updated_at=CURRENT_TIMESTAMP WHERE id=?").run(origin, goalId);
      this.#db.prepare("UPDATE delivery_runs SET status='blocked' WHERE id=?").run(runId);
      this.#event(goalId, runId, 'goal_blocked', { origin, message });
      return this.getGoal(goalId);
    });
  }

  /**
   * 阻塞解除：只认可同一 run、同一来源的 blocked，回到 running 继续等待收据。
   * 不推断执行成功，也不补写任何证据；未匹配时原样返回。
   */
  clearBlocked(goalId: string, runId: string, origin: 'herdr'): DeliveryGoal {
    return this.#transaction(() => {
      const goal = this.getGoal(goalId);
      if (goal.activeRunId !== runId) throw new Error('不能解除过期 run 的阻塞');
      if (goal.status !== 'blocked' || goal.blockOrigin !== origin) return goal;
      this.#db.prepare("UPDATE delivery_goals SET status='running',block_origin=NULL,updated_at=CURRENT_TIMESTAMP WHERE id=?").run(goalId);
      this.#db.prepare("UPDATE delivery_runs SET status='running' WHERE id=?").run(runId);
      this.#event(goalId, runId, 'goal_unblocked', { origin });
      return this.getGoal(goalId);
    });
  }

  requestCancellation(goalId: string): DeliveryGoal { return recovery.requestCancellation(this.#ctx, goalId); }
  confirmCancellation(goalId: string, runId: string): DeliveryGoal { return recovery.confirmCancellation(this.#ctx, goalId, runId); }
  closeUnprovenRun(goalId: string, runId: string, findings: string): DeliveryGoal {
    return recovery.closeUnprovenRun(this.#ctx, goalId, runId, findings);
  }
  terminateUnprovenRun(goalId: string, runId: string, input: { findings: string; identity: ProcessObservation[] }): DeliveryGoal {
    return recovery.terminateUnprovenRun(this.#ctx, goalId, runId, input);
  }
  recoverInterruptedRun(goalId: string, evidenceText: string, expectedRunId?: string): DeliveryGoal {
    return recovery.recoverInterruptedRun(this.#ctx, goalId, evidenceText, expectedRunId);
  }
  reconcileCoderChecks(goalId: string, runId: string, observation: ProcessObservation): DeliveryGoal {
    return recovery.reconcileCoderChecks(this.#ctx, goalId, runId, observation);
  }
  recoverInvalidatedReview(goalId: string, evidenceText: string, expectedRunId: string, observation?: ProcessObservation): DeliveryGoal {
    return recovery.recoverInvalidatedReview(this.#ctx, goalId, evidenceText, expectedRunId, observation);
  }

  // ── 连接与内部原语 ──────────────────────────────────────────

  close(): void { this.#db.close(); }

  #transaction<T>(operation: () => T): T {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.#db.exec("COMMIT");
      return result;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  #run(id: string): RunRow {
    const row = this.#db.prepare("SELECT * FROM delivery_runs WHERE id=?").get(id) as RunRow | undefined;
    if (!row) throw new Error(`Run ${id} 不存在`);
    return row;
  }

  #event(goalId: string, runId: string | null, type: string, details: unknown): void {
    this.#db.prepare("INSERT INTO delivery_events(goal_id,run_id,type,details_json) VALUES(?,?,?,?)")
      .run(goalId, runId, type, JSON.stringify(details));
  }
}
