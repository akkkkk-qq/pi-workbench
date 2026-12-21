// One convergence decision for any interrupted goal. Every reconciliation caller
// (monitor, /recovergoal, /closegoal) classifies first, so the same state always
// receives the same verdict instead of depending on which code path noticed it.
export type ConvergenceAction = 'continue' | 'needs_human' | 'retry' | 'dead';
export type CancellationProcessState = 'not_applicable' | 'alive' | 'stopped' | 'unknown';
export type ConvergenceIssue =
  | 'terminal' | 'healthy' | 'blocked' | 'rework_exhausted'
  | 'legacy_run' | 'safe_retry' | 'run_interrupted' | 'unknown_status'
  | 'cancellation_receipts_ready' | 'cancellation_waiting'
  | 'cancellation_missing_receipts_terminable' | 'cancellation_partial_receipts'
  | 'cancellation_worker_alive' | 'cancellation_identity_unknown'
  | 'execution_recovery_handoff';

export interface ConvergenceInput {
  /** Goal status from the durable state. */
  status: string;
  /** Active run status, when one exists. */
  runStatus?: string;
  /** Active run agent. `pi-runner` runs have immutable receipts; older runs do not. */
  runAgent?: string;
  /** A runner receipt exists on disk for the active run. */
  hasRunnerReceipt: boolean;
  /** SQLite already contains submitted run evidence, even if its referenced file is missing. */
  hasStoredRunEvidence: boolean;
  /** A `request.json` exists: a launch may have been attempted. */
  hasLaunchEvidence: boolean;
  /**
   * 派发已在事务内被认领（`delivery_runs.runner_started_at` 已落库）。
   *
   * 与 `hasLaunchEvidence` 的区别：后者依赖 `request.json` 这个**事务之外**的文件，
   * 存在「已认领但文件尚未写出」的模糊窗口。本字段由数据库事务保证：
   * 只要为真，就说明派发方确实认领过这次 run，不能再按「从未启动」处理。
   */
  hasLaunchClaim?: boolean;
  /** Another process currently holds the execution lease. */
  executionOwned: boolean;
  /** 后台阶段的当前进程身份已核实存活；仅说明应等待，不证明业务完成。 */
  backgroundWorkerAlive?: boolean;
  /** Cancellation-only OS observation. An expired lease is never translated to `stopped`. */
  cancellationProcessState: CancellationProcessState;
  /** 已启动但仍缺退出收据的有限执行阶段；当前只有 Coder。 */
  missingReceiptPhases: Array<'coder'>;
  /** True only when the existing manual termination command would accept the evidence shape. */
  terminationEligible: boolean;
  reworkCount: number;
  maxReworks: number;
}

export interface Convergence { action: ConvergenceAction; issue: ConvergenceIssue; reason: string }

export function classifyGoal(input: ConvergenceInput): Convergence {
  const { status } = input;
  if (status === 'delivered' || status === 'cancelled' || status === 'abandoned') return { action: 'dead', issue: 'terminal', reason: '已到终态，不再处理' };
  if (status === 'cancelling') {
    // Recovery is useful only after every launched phase has an exit receipt. Missing receipts
    // remain observable on every tick, but are never fed to recover() just to throw again.
    const receiptsComplete = !input.hasLaunchEvidence || input.hasRunnerReceipt;
    if (receiptsComplete) return { action: 'continue', issue: 'cancellation_receipts_ready', reason: '退出收据已齐全，可以恢复并确认取消' };
    if (input.executionOwned) return { action: 'continue', issue: 'cancellation_waiting', reason: '停止请求已记录，等待运行退出并写入收据' };
    if (input.hasRunnerReceipt || input.hasStoredRunEvidence) {
      const missing = input.missingReceiptPhases.map(() => 'Coder').join('、');
      return { action: 'needs_human', issue: 'cancellation_partial_receipts', reason: `取消只有部分退出收据，仍缺 ${missing || '必要阶段'} 收据；现有人工终止命令会拒绝此情况` };
    }
    if (input.cancellationProcessState === 'alive') {
      return { action: 'needs_human', issue: 'cancellation_worker_alive', reason: '取消仍缺退出收据，且记录中的 worker 进程已核实仍在运行；需先核查停止状态' };
    }
    if (input.terminationEligible) {
      return { action: 'needs_human', issue: 'cancellation_missing_receipts_terminable', reason: '取消仍缺退出收据，但已按进程身份核实 worker 停止；可由人工决定是否按“退出未证实”结束' };
    }
    return { action: 'needs_human', issue: 'cancellation_identity_unknown', reason: '取消仍缺退出收据，worker 身份或停止状态尚无法核实；不能据此确认取消或人工终止' };
  }
  if (status === 'accepted') return { action: 'continue', issue: 'healthy', reason: '已通过验收，等待投递' };
  if (status === 'planning') return { action: 'continue', issue: 'healthy', reason: '尚未开始执行' };
  if (status === 'executed') return { action: 'continue', issue: 'healthy', reason: '执行已完成，待主 Pi 验收' };
  if (status === 'blocked') return { action: 'needs_human', issue: 'blocked', reason: '执行方报阻塞，需要你决定' };
  if (status === 'rework') {
    return input.reworkCount < input.maxReworks
      ? { action: 'continue', issue: 'healthy', reason: `返工 ${input.reworkCount}/${input.maxReworks}` }
      : { action: 'needs_human', issue: 'rework_exhausted', reason: '返工已达上限，只能人工决定或开新目标' };
  }
  if (status === 'verifying') return { action: 'continue', issue: 'healthy', reason: '主 Pi 验收中；证据未知时保留待核对' };
  if (status === 'needs_reconciliation') return { action: 'needs_human', issue: 'run_interrupted', reason: '状态不确定，需要人工核查' };
  if (status === 'running') {
    // Older Herdr-delegated runs have no receipt protocol at all: nothing can ever
    // prove what happened, so they must never be silently treated as progressing.
    if (input.runAgent !== 'pi-runner') return { action: 'needs_human', issue: 'legacy_run', reason: '非 pi-runner 运行没有收据协议，需要人工核查' };
    if (input.hasRunnerReceipt) return { action: 'continue', issue: 'healthy', reason: '执行收据已就绪，等待验收' };
    if (input.backgroundWorkerAlive) return { action: 'continue', issue: 'healthy', reason: '后台 Coder 进程存活，等待执行退出收据' };
    if (input.executionOwned) return { action: 'continue', issue: 'healthy', reason: '另一个进程正在执行' };
    // 认领记录与启动证据任一存在，就不能再宣称「从未启动」。
    if (!input.hasLaunchEvidence && !input.hasLaunchClaim) return { action: 'retry', issue: 'safe_retry', reason: '已确认启动前未落盘，可以安全重跑' };
    if (input.hasLaunchClaim && !input.hasLaunchEvidence) {
      return { action: 'needs_human', issue: 'run_interrupted', reason: '派发已认领但未写出启动请求，无法证明是否执行过' };
    }
    return { action: 'needs_human', issue: 'run_interrupted', reason: '运行中断且没有收据，无法证明是否执行过' };
  }
  return { action: 'needs_human', issue: 'unknown_status', reason: `未知状态 ${status}` };
}

/** Only a run with provably no execution evidence may be closed without a result. */
export function canCloseUnproven(input: ConvergenceInput): { ok: boolean; reason: string } {
  if (input.status === 'delivered' || input.status === 'cancelled' || input.status === 'abandoned') return { ok: false, reason: '目标已到终态' };
  if (input.executionOwned) return { ok: false, reason: '仍有进程持有执行租约' };
  if (input.hasRunnerReceipt || input.hasStoredRunEvidence) return { ok: false, reason: '已有收据，必须走正常验收/恢复路径' };
  if (input.hasLaunchEvidence && input.runAgent === 'pi-runner') return { ok: false, reason: '有启动记录但没有收据，不能按“未执行”关闭' };
  if (input.hasLaunchEvidence) return { ok: false, reason: '已尝试启动（存在 request.json），需要人工核实' };
  if (input.hasLaunchClaim) return { ok: false, reason: '派发已认领（runner_started_at 已落库），不能按“未执行”关闭' };
  return { ok: true, reason: '无收据、无启动落盘、无认领记录、无租约：可判定为未执行' };
}
