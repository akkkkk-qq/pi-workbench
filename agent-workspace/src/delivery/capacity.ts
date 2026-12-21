import { sep } from 'node:path';
import { executionEvidenceFingerprint, type ExecutionStopProof } from '../execution-stop.ts';
import { canonicalPath } from '../fs-paths.mjs';
import type { DeliveryContext } from './context.ts';
import { ExecutionCapacityWait, type ExecutionCapacity, type QueuedExecution } from './types.ts';

export function setExecutionLimit(ctx: DeliveryContext, input: { maxConcurrent: number }): void {
  if (!Number.isInteger(input.maxConcurrent) || input.maxConcurrent < 1 || input.maxConcurrent > 16) throw Error('execution.maxConcurrent 必须是 1 至 16 的整数');
  ctx.db.prepare('UPDATE delivery_execution_policy SET max_concurrent=? WHERE id=1').run(input.maxConcurrent);
}

/** 停止证据只释放全局名额；不改变任务结果、目录占用或恢复授权。 */
export function recordStoppedExecution(ctx: DeliveryContext, proof: ExecutionStopProof): boolean {
  return ctx.transaction(() => {
    const goal = ctx.getGoal(proof.goalId);
    if (goal.status !== 'needs_reconciliation' || goal.activeRunId !== proof.runId || ctx.isHerdrGoal(goal.id) || ctx.executionOwned(goal.id) || ctx.getActiveRun(goal.id).agent !== 'pi-runner') return false;
    if (Date.now() - proof.observedAt > 30000 || proof.observedAt > Date.now() || executionEvidenceFingerprint(proof.runDir) !== proof.fingerprint) return false;
    const prior = ctx.db.prepare('SELECT proof_json FROM execution_capacity_releases WHERE run_id=?').get(proof.runId);
    if (prior) { const old = JSON.parse(String(prior.proof_json)) as ExecutionStopProof; if (old.fingerprint === proof.fingerprint) return true; }
    ctx.db.prepare('INSERT OR REPLACE INTO execution_capacity_releases(run_id,goal_id,proof_json) VALUES(?,?,?)').run(proof.runId, proof.goalId, JSON.stringify(proof));
    ctx.event(goal.id, proof.runId, 'execution_capacity_released', proof);
    return true;
  });
}

function stoppedExecutionReleased(ctx: DeliveryContext, goalId: string): boolean {
  const goal = ctx.getGoal(goalId);
  if (goal.status !== 'needs_reconciliation' || !goal.activeRunId || ctx.executionOwned(goalId) || ctx.isHerdrGoal(goalId)) return false;
  const row = ctx.db.prepare('SELECT proof_json FROM execution_capacity_releases WHERE goal_id=? AND run_id=?').get(goalId, goal.activeRunId);
  if (!row) return false;
  try { const proof = JSON.parse(String(row.proof_json)) as ExecutionStopProof; return proof.fingerprint === executionEvidenceFingerprint(proof.runDir); } catch { return false; }
}

export function executionCapacity(ctx: DeliveryContext): ExecutionCapacity {
  return {
    limit: Number(ctx.db.prepare('SELECT max_concurrent FROM delivery_execution_policy WHERE id=1').get()!.max_concurrent),
    active: ctx.db.prepare("SELECT g.id FROM delivery_goals g JOIN delivery_runs r ON r.id=g.active_run_id WHERE g.status IN ('running','verifying','needs_reconciliation','cancelling')").all().filter(row => !stoppedExecutionReleased(ctx, String(row.id))).length,
    queued: queuedExecutions(ctx).length,
  };
}

/** 在 startRun / 验收领取的写事务内检查；租约过期不释放未知执行。 */
export function assertExecutionCapacity(ctx: DeliveryContext, goalId: string, workspace?: string): void {
  const active = ctx.db.prepare("SELECT g.id,r.workspace FROM delivery_goals g JOIN delivery_runs r ON r.id=g.active_run_id WHERE g.id<>? AND g.status IN ('running','verifying','needs_reconciliation','cancelling')").all(goalId);
  if (active.filter(row => !stoppedExecutionReleased(ctx, String(row.id))).length >= Number(ctx.db.prepare('SELECT max_concurrent FROM delivery_execution_policy WHERE id=1').get()!.max_concurrent)) throw new ExecutionCapacityWait('执行容量已满，等待现有运行的退出或验收证据');
  // 8.3 短名与长路径指向同一目录；不统一展开会把并行占用判成不同项目。
  const canonical = (path: string) => { const p = canonicalPath(path); return process.platform === 'win32' ? p.toLowerCase() : p; };
  if (workspace) {
    const current = canonical(workspace);
    for (const row of active) if (row.workspace) {
      const other = canonical(String(row.workspace));
      if (current === other || current.startsWith(other + sep) || other.startsWith(current + sep)) throw new ExecutionCapacityWait('项目目录仍由另一运行占用，不能并行修改');
    }
  }
}

export function queueExecution(
  ctx: DeliveryContext,
  goalId: string,
  workspace: string,
  timeoutMs: number,
  mode: QueuedExecution['mode'],
  dispatch?: { parentRunId: string | null; prompt: string },
): void {
  ctx.transaction(() => {
    const goal = ctx.getGoal(goalId);
    if (dispatch && goal.activeRunId !== dispatch.parentRunId) throw Error('目标运行已变化，请重新核对后派发');
    if (!['planning', 'rework', 'executed'].includes(goal.status)) return;
    const prior = ctx.db.prepare('SELECT * FROM delivery_execution_queue WHERE goal_id=?').get(goalId);
    const prompt = dispatch?.prompt ?? null;
    if (prior && (prior.workspace !== workspace || prior.timeout_ms !== timeoutMs || prior.mode !== mode ||
        prior.run_id !== goal.activeRunId || (prior.run_prompt !== null && prior.run_prompt !== prompt))) {
      throw Error('排队参数已固定，不能覆盖');
    }
    ctx.db.prepare('INSERT OR IGNORE INTO delivery_execution_queue(goal_id,workspace,timeout_ms,mode,run_id,created_at,run_prompt) VALUES(?,?,?,?,?,?,?)')
      .run(goalId, workspace, timeoutMs, mode, goal.activeRunId, Date.now(), prompt);
    ctx.db.prepare('UPDATE delivery_execution_queue SET error=NULL, run_prompt=COALESCE(run_prompt,?) WHERE goal_id=?').run(prompt, goalId);
  });
}

export function queuedHerdrExecution(ctx: DeliveryContext, goalId: string): (QueuedExecution & { run_prompt: string | null }) | undefined {
  // 任务正文仅供派发恢复读取，常规任务快照继续只带队列元数据。
  return ctx.db.prepare("SELECT q.* FROM delivery_execution_queue q JOIN delivery_goals g ON g.id=q.goal_id WHERE q.goal_id=? AND q.mode='herdr' AND q.run_id IS g.active_run_id")
    .get(goalId) as (QueuedExecution & { run_prompt: string | null }) | undefined;
}

export function recordQueueIssue(ctx: DeliveryContext, goalId: string, error: string): void {
  ctx.db.prepare('UPDATE delivery_execution_queue SET error=? WHERE goal_id=?').run(error, goalId);
}

export function queuedExecutions(ctx: DeliveryContext): QueuedExecution[] {
  ctx.db.exec("DELETE FROM delivery_execution_queue WHERE goal_id IN (SELECT id FROM delivery_goals WHERE status NOT IN ('planning','rework','executed'))");
  return ctx.db.prepare('SELECT q.goal_id,q.workspace,q.timeout_ms,q.mode,q.run_id,q.error FROM delivery_execution_queue q JOIN delivery_goals g ON g.id=q.goal_id WHERE q.run_id IS g.active_run_id ORDER BY q.created_at,q.rowid').all() as unknown as QueuedExecution[];
}

export function acquireExecution(ctx: DeliveryContext, goalId: string, token: string, now = Date.now()): boolean {
  return ctx.db.prepare(`INSERT INTO goal_execution_leases VALUES(?,?,?) ON CONFLICT(goal_id)
    DO UPDATE SET token=excluded.token,until_ms=excluded.until_ms WHERE goal_execution_leases.until_ms<=?`)
    .run(goalId, token, now + 60000, now).changes === 1;
}

export function renewExecution(ctx: DeliveryContext, goalId: string, token: string): void {
  ctx.db.prepare('UPDATE goal_execution_leases SET until_ms=? WHERE goal_id=? AND token=?').run(Date.now() + 60000, goalId, token);
}

export function releaseExecution(ctx: DeliveryContext, goalId: string, token: string): void {
  ctx.db.prepare('DELETE FROM goal_execution_leases WHERE goal_id=? AND token=?').run(goalId, token);
}

export function executionOwned(ctx: DeliveryContext, goalId: string): boolean {
  return !!ctx.db.prepare('SELECT 1 FROM goal_execution_leases WHERE goal_id=? AND until_ms>?').get(goalId, Date.now());
}

/** 仅豁免当前调用持有的租约，其他执行者的租约仍然阻止启动前核查。 */
export function executionOwnedBy(ctx: DeliveryContext, goalId: string, token: string): boolean {
  return !!ctx.db.prepare('SELECT 1 FROM goal_execution_leases WHERE goal_id=? AND token=? AND until_ms>?').get(goalId, token, Date.now());
}
