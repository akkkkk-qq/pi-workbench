import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { EvidenceRunner } from '../evidence-runner.ts';
import { provedGone, type ProcessObservation } from '../process-identity.ts';
import type { DeliveryContext } from './context.ts';
import { assertInheritance } from './evidence.ts';
import type {
  ArtifactEvidence,
  ContinuationReport,
  ContinuationRow,
  DeliveryGoal,
  PendingContinuation,
  RecoverySupport,
} from './types.ts';

/** 基础设施续作额度：次数与时间分别计，均不占用业务返工次数。 */
export function recoverySupport(ctx: DeliveryContext, goalId: string): RecoverySupport {
  const goal = ctx.getGoal(goalId);
  const budgetMs = Number(goal.executionBudgetMs ?? 0);
  const max = Number(goal.maxRecoveries ?? 0);
  const count = Number(goal.recoveryCount ?? 0);
  const spentMs = Number(goal.recoverySpentMs ?? 0);
  return { count, max, spentMs, budgetMs,
    cumulativeLimitMs: budgetMs > 0 ? budgetMs * 2 : 0,
    remaining: Math.max(0, max - count) };
}

/** 已登记但尚未开始的唯一续作意图；启动事务会消费它。 */
export function pendingContinuation(ctx: DeliveryContext, goalId: string): PendingContinuation | null {
  const row = ctx.db.prepare("SELECT * FROM delivery_continuations WHERE goal_id=? AND state='intent' ORDER BY created_at DESC LIMIT 1")
    .get(goalId) as ContinuationRow | undefined;
  if (!row) return null;
  return { intentId: row.intent_id, goalId: row.goal_id, parentRunId: row.parent_run_id,
    generation: Number(row.generation), report: JSON.parse(row.report_json) as ContinuationReport,
    timeoutMs: Number(row.timeout_ms), state: 'intent', newRunId: null };
}

/** 某次基础设施续作执行的意图（启动后仍是证据），用于提交时核对继承关系。 */
export function continuationForRun(ctx: DeliveryContext, goalId: string, runId: string): PendingContinuation | null {
  const row = ctx.db.prepare("SELECT * FROM delivery_continuations WHERE goal_id=? AND new_run_id=? ORDER BY created_at DESC LIMIT 1")
    .get(goalId, runId) as ContinuationRow | undefined;
  if (!row) return null;
  return { intentId: row.intent_id, goalId: row.goal_id, parentRunId: row.parent_run_id,
    generation: Number(row.generation), report: JSON.parse(row.report_json) as ContinuationReport,
    timeoutMs: Number(row.timeout_ms), state: row.state === 'started' ? 'started' : 'intent',
    newRunId: row.new_run_id };
}

export function continuationRow(ctx: DeliveryContext, goalId: string, parentRunId: string | null): ContinuationRow | undefined {
  if (!parentRunId) return undefined;
  return ctx.db.prepare("SELECT * FROM delivery_continuations WHERE goal_id=? AND parent_run_id=? AND state='intent'")
    .get(goalId, parentRunId) as ContinuationRow | undefined;
}

export function recoveryRecord(ctx: DeliveryContext, goalId: string, runId: string): { fingerprint: string; disposition: string; report: ContinuationReport } | undefined {
  const row = ctx.db.prepare("SELECT * FROM delivery_recovery_checks WHERE goal_id=? AND run_id=? ORDER BY rowid DESC LIMIT 1")
    .get(goalId, runId) as { fingerprint: string; disposition: string; record_json: string } | undefined;
  return row ? { fingerprint: row.fingerprint, disposition: row.disposition, report: JSON.parse(row.record_json) as ContinuationReport } : undefined;
}

/** 每次撤回意图都开启新核查代次，防止恢复原哈希后复用已 handled 的旧事件。 */
export function recoveryCheckRevision(ctx: DeliveryContext, goalId: string, runId: string): number {
  return Number((ctx.db.prepare("SELECT COUNT(*) AS n FROM delivery_events WHERE goal_id=? AND run_id=? AND type='continuation_invalidated'")
    .get(goalId, runId) as { n: number }).n);
}

/** 持久处置证据：核查记录本身就是事件已被处理的事实，不依赖模型回复。 */
export function recoveryDisposition(ctx: DeliveryContext, goalId: string, runId: string, fingerprint?: string): string | undefined {
  const record = recoveryRecord(ctx, goalId, runId);
  return record && (!fingerprint || record.fingerprint === fingerprint)
    ? JSON.stringify({ goalId, runId, disposition: record.disposition, fingerprint: record.fingerprint }) : undefined;
}

/**
 * 记录主 Agent 的中断核查结论。同一证据版本只能有一条记录；重复 tick 或重复提交不会覆盖。
 * `continue` 由 registerContinuation 在同一事务里登记续作意图。
 */
export function recordRecoveryCheck(ctx: DeliveryContext, goalId: string, runId: string, input: {
  fingerprint: string; disposition: 'continue' | 'wait' | 'escalate' | 'accept-path';
  report: ContinuationReport; decidedBy?: string;
}): void {
  ctx.db.prepare(`INSERT OR IGNORE INTO delivery_recovery_checks(token,goal_id,run_id,fingerprint,disposition,record_json,decided_by)
    VALUES(?,?,?,?,?,?,?)`).run(randomUUID(), goalId, runId, input.fingerprint, input.disposition,
    JSON.stringify(input.report), input.decidedBy ?? null);
}

/** 三种恢复处置共享写前门禁；事务内复核当前目标与原授权，不在 finish 时才发现失效。 */
function authorizeRecoveryWrite(ctx: DeliveryContext, goalId: string, runId: string, authorize: () => void): void {
  const goal = ctx.getGoal(goalId);
  if (goal.activeRunId !== runId || goal.status !== 'needs_reconciliation') throw Error('恢复写入前目标已取消或当前运行已变化');
  authorize();
}

export function recordRecoveryDisposition(
  ctx: DeliveryContext,
  goalId: string,
  runId: string,
  input: { fingerprint: string; disposition: 'wait' | 'escalate'; report: ContinuationReport; decidedBy?: string; authorize: () => void },
): void {
  ctx.transaction(() => { authorizeRecoveryWrite(ctx, goalId, runId, input.authorize); recordRecoveryCheck(ctx, goalId, runId, input); });
}

/**
 * 受控续作：恢复评估通过的唯一入口。所有关卡与登记在同一个事务内完成；
 * `revalidate` 在事务内重算证据指纹，防止核查后产物变化仍沿用旧报告。
 */
export function registerContinuation(ctx: DeliveryContext, goalId: string, parentRunId: string, input: {
  fingerprint: string; report: ContinuationReport; timeoutMs: number; decidedBy?: string;
  revalidate: () => { fingerprint: string; executable: boolean; blockers: string[] };
  authorize?: () => void;
}): { goal: DeliveryGoal; intentId: string } {
  const report = input.report;
  if (report.goalId !== goalId || report.parentRunId !== parentRunId) throw new Error('核查报告不属于当前目标或运行');
  if (!report.findings.trim() || !report.nextInstruction.trim()) throw new Error('核查报告必须记录检查事实与续作指令');
  if (report.externalEffects !== 'none') throw new Error('存在未对账的外部副作用或无法确认，不自动续作');
  if (!Number.isFinite(input.timeoutMs) || input.timeoutMs <= 0) throw new Error('续作必须有正的执行预算');
  return ctx.transaction(() => {
    if (input.authorize) authorizeRecoveryWrite(ctx, goalId, parentRunId, input.authorize);
    // 幂等：同一旧 run 的续作意图已登记时直接返回，不因第二次提交再建一个 run。
    const existing = ctx.db.prepare("SELECT intent_id,fingerprint FROM delivery_continuations WHERE goal_id=? AND parent_run_id=? AND state IN ('intent','started')")
      .get(goalId, parentRunId) as { intent_id: string; fingerprint: string } | undefined;
    if (existing) {
      if (existing.fingerprint !== input.fingerprint) throw new Error('该运行已登记不同的续作意图，不能覆盖');
      return { goal: ctx.getGoal(goalId), intentId: existing.intent_id };
    }
    const goal = ctx.getGoal(goalId);
    if (goal.activeRunId !== parentRunId || goal.status !== 'needs_reconciliation') throw new Error('目标状态已变化，不能登记续作');
    const run = ctx.run(parentRunId);
    if (run.agent !== 'pi-runner' || run.evidence_json) throw new Error('只有无提交证据的有限 Coder 中断可以续作');
    const recheck = input.revalidate();
    if (!recheck.executable || recheck.fingerprint !== input.fingerprint) {
      throw new Error(`证据已变化，旧核查报告失效：${recheck.blockers.join('；') || '需要重新核查'}`);
    }
    const support = recoverySupport(ctx, goalId);
    const budgetMs = support.budgetMs || input.timeoutMs;
    if (support.count >= support.max) throw new Error(`基础设施续作已达上限（${support.count}/${support.max}）`);
    if (input.timeoutMs > budgetMs) throw new Error('单次续作预算不能超过原执行预算');
    if (support.cumulativeLimitMs && support.spentMs + input.timeoutMs > support.cumulativeLimitMs) {
      throw new Error(`累计附加执行时间已达上限（${support.spentMs}/${support.cumulativeLimitMs}ms）`);
    }
    if (report.workspace !== (run.workspace ?? '')) throw new Error('核查报告的工作区与当前运行不一致');
    const generation = Number((ctx.db.prepare('SELECT COALESCE(MAX(generation),0)+1 AS next FROM delivery_continuations WHERE goal_id=? AND parent_run_id=?')
      .get(goalId, parentRunId) as { next: number }).next);
    const intentId = `${goalId}:${parentRunId}:${generation}`;
    assertInheritance(report.inheritance, report.workspace);
    if (input.authorize) authorizeRecoveryWrite(ctx, goalId, parentRunId, input.authorize);
    recordRecoveryCheck(ctx, goalId, parentRunId, { fingerprint: input.fingerprint, disposition: 'continue', report, decidedBy: input.decidedBy });
    try {
      ctx.db.prepare(`INSERT INTO delivery_continuations(intent_id,goal_id,parent_run_id,generation,report_json,fingerprint,timeout_ms,state)
        VALUES(?,?,?,?,?,?,?,'intent')`).run(intentId, goalId, parentRunId, generation, JSON.stringify(report), input.fingerprint, Math.trunc(input.timeoutMs));
    } catch (error) {
      if (String((error as Error).message).includes('UNIQUE')) throw new Error('该运行已登记基础设施续作，不能重复登记');
      throw error;
    }
    ctx.db.prepare("INSERT OR IGNORE INTO delivery_followups(goal_id,run_id,kind,state) VALUES(?,?,'continuation','pending')").run(goalId, parentRunId);
    // 旧 run 到此为止：保留收据与产物，状态记为中断，不能被后续验收当作当前结果。
    ctx.db.prepare("UPDATE delivery_runs SET status='interrupted',finished_at=CURRENT_TIMESTAMP WHERE id=? AND status NOT IN ('interrupted','cancelled','abandoned')").run(parentRunId);
    ctx.db.prepare("UPDATE delivery_goals SET status='rework',updated_at=CURRENT_TIMESTAMP WHERE id=? AND status='needs_reconciliation'").run(goalId);
    ctx.event(goalId, parentRunId, 'continuation_registered', { intentId, generation, fingerprint: input.fingerprint,
      timeoutMs: Math.trunc(input.timeoutMs), inheritance: report.inheritance.map(item => ({ path: item.path, sha256: item.sha256, ...(item.mode ? { mode: item.mode } : {}) })),
      missing: report.missing, nextInstruction: report.nextInstruction, decidedBy: input.decidedBy ?? null });
    return { goal: ctx.getGoal(goalId), intentId };
  });
}

/** 启动前核查失败时撤回未消费的意图，保留报告与旧收据，再交回证据核查。 */
export function invalidateContinuation(ctx: DeliveryContext, goalId: string, intentId: string, reason: string): void {
  ctx.transaction(() => {
    const goal = ctx.getGoal(goalId);
    const row = continuationRow(ctx, goalId, goal.activeRunId);
    if (goal.status !== 'rework' || row?.intent_id !== intentId) return;
    ctx.db.prepare("UPDATE delivery_continuations SET state='superseded' WHERE intent_id=? AND state='intent'").run(intentId);
    ctx.db.prepare("UPDATE delivery_followups SET state='superseded' WHERE goal_id=? AND run_id=? AND kind='continuation' AND state='pending'").run(goalId, goal.activeRunId!);
    ctx.db.prepare("UPDATE delivery_goals SET status='needs_reconciliation',updated_at=CURRENT_TIMESTAMP WHERE id=?").run(goalId);
    ctx.db.prepare('DELETE FROM delivery_execution_queue WHERE goal_id=?').run(goalId);
    ctx.event(goalId, goal.activeRunId, 'continuation_invalidated', { intentId, reason });
  });
}

export function requestCancellation(ctx: DeliveryContext, goalId: string): DeliveryGoal {
  return ctx.transaction(() => {
    const goal = ctx.getGoal(goalId);
    // 从未创建 run 的目标可直接取消；已经尝试执行的目标仍须核对退出收据。
    if (goal.status === 'planning' && !goal.activeRunId && !ctx.executionOwned(goalId)) {
      ctx.db.prepare("UPDATE delivery_goals SET status='cancelled',updated_at=CURRENT_TIMESTAMP WHERE id=?").run(goalId);
      ctx.event(goalId, null, 'cancelled_before_run', {});
      return ctx.getGoal(goalId);
    }
    if (!goal.activeRunId || !['running', 'verifying', 'executed', 'rework', 'needs_reconciliation', 'cancelling'].includes(goal.status)) throw new Error('目标没有可取消的活动运行');
    if (ctx.run(goal.activeRunId).agent !== 'pi-runner' && !ctx.isHerdrGoal(goalId)) throw new Error('旧 Herdr 运行没有 runner 进程归属记录，需要单独核查并停止');
    if (goal.status === 'cancelling') return goal;
    ctx.db.prepare("UPDATE delivery_goals SET status='cancelling',updated_at=CURRENT_TIMESTAMP WHERE id=?").run(goalId);
    ctx.db.prepare("UPDATE delivery_reviews SET state='invalidated' WHERE goal_id=? AND state IN ('checking','unknown')").run(goalId);
    ctx.event(goalId, goal.activeRunId, 'cancellation_requested', {});
    ctx.db.prepare("UPDATE delivery_followups SET state='cancelled' WHERE goal_id=? AND state='pending'").run(goalId);
    // 取消优先：未启动的续作意图一并作废，不能靠重新登记绕过取消检查。
    ctx.db.prepare("UPDATE delivery_continuations SET state='superseded' WHERE goal_id=? AND state='intent'").run(goalId);
    return ctx.getGoal(goalId);
  });
}

export function confirmCancellation(ctx: DeliveryContext, goalId: string, runId: string): DeliveryGoal {
  return ctx.transaction(() => {
    const goal = ctx.getGoal(goalId);
    if (goal.status !== 'cancelling' || goal.activeRunId !== runId) throw new Error('Cancellation identity mismatch');
    ctx.db.prepare("UPDATE delivery_goals SET status='cancelled',updated_at=CURRENT_TIMESTAMP WHERE id=?").run(goalId);
    ctx.db.prepare("UPDATE delivery_runs SET status='cancelled',finished_at=CURRENT_TIMESTAMP WHERE id=?").run(runId);
    ctx.event(goalId, runId, 'cancelled', {});
    return ctx.getGoal(goalId);
  });
}

/**
 * Closes a run that can never be proven either way: legacy Herdr delegation, or an
 * interruption with no receipt at all. It refuses whenever any evidence exists, so it
 * can never be used to launder an unknown outcome into a success.
 */
export function closeUnprovenRun(ctx: DeliveryContext, goalId: string, runId: string, findings: string): DeliveryGoal {
  if (!findings.trim()) throw new Error("关闭未证实运行必须记录人工检查结论");
  return ctx.transaction(() => {
    const goal = ctx.getGoal(goalId);
    if (goal.activeRunId !== runId) throw new Error("不是当前活跃运行，不能关闭");
    if (["delivered", "accepted", "cancelled", "abandoned"].includes(goal.status)) throw new Error(`目标状态为${goal.status}，不需要关闭`);
    if (ctx.executionOwned(goalId)) throw new Error("仍有进程持有执行租约，不能判定为未执行");
    const run = ctx.run(runId);
    if (run.evidence_json) throw new Error("已有运行收据，必须走正常验收/恢复路径，不能按“未执行”关闭");
    ctx.db.prepare("UPDATE delivery_runs SET status='cancelled',finished_at=CURRENT_TIMESTAMP WHERE id=?").run(runId);
    ctx.db.prepare("UPDATE delivery_goals SET status='cancelled',updated_at=CURRENT_TIMESTAMP WHERE id=?").run(goalId);
    ctx.event(goalId, runId, 'closed_unproven', { findings: findings.trim() });
    return ctx.getGoal(goalId);
  });
}

/**
 * Human decision to end a run whose worker is gone but whose exit was never recorded.
 * It refuses to touch anything that has a receipt or a live/unknown process, records the
 * findings and the identity observation as an audit event, and never writes `result.json`,
 * so the missing exit receipt stays missing instead of being manufactured.
 */
export function terminateUnprovenRun(
  ctx: DeliveryContext,
  goalId: string,
  runId: string,
  input: { findings: string; identity: ProcessObservation[] },
): DeliveryGoal {
  const findings = input.findings.trim();
  if (!findings) throw new Error('人工结束运行必须记录检查结论');
  if (!input.identity.length) throw new Error('人工结束运行必须有进程身份核查记录');
  const unresolved = input.identity.filter(item => !provedGone(item));
  if (unresolved.length) throw new Error(`进程身份未证实退出：${unresolved.map(item => item.detail).join('；')}`);
  return ctx.transaction(() => {
    const goal = ctx.getGoal(goalId);
    if (goal.activeRunId !== runId) throw new Error('不是当前活跃运行，不能结束');
    if (!['running', 'verifying', 'cancelling', 'needs_reconciliation'].includes(goal.status)) throw new Error(`目标状态为 ${goal.status}，不能按“退出未证实”结束`);
    if (ctx.executionOwned(goalId)) throw new Error('仍有进程持有执行租约，不能判定退出');
    if (ctx.run(runId).evidence_json) throw new Error('已有运行收据，必须走正常验收/恢复路径，不能按“退出未证实”结束');
    ctx.db.prepare("UPDATE delivery_runs SET status='abandoned',finished_at=CURRENT_TIMESTAMP WHERE id=?").run(runId);
    ctx.db.prepare("UPDATE delivery_goals SET status='abandoned',updated_at=CURRENT_TIMESTAMP WHERE id=?").run(goalId);
    ctx.event(goalId, runId, 'abandoned_unproven_exit', {
      findings, identity: input.identity, exitReceipt: 'absent',
    });
    return ctx.getGoal(goalId);
  });
}

export function recoverInterruptedRun(ctx: DeliveryContext, goalId: string, evidence: string, expectedRunId?: string): DeliveryGoal {
  const goal = ctx.getGoal(goalId);
  if (!['running', 'needs_reconciliation'].includes(goal.status) || !goal.activeRunId) throw new Error("目标没有可恢复的运行锁");
  const run = ctx.run(goal.activeRunId);
  if (run.evidence_json) throw new Error("当前 run 已有结果证据，不能作为中断运行重置");
  if (!evidence.trim()) throw new Error("恢复操作必须记录检查证据");
  return ctx.transaction(() => {
    const current = ctx.getGoal(goalId);
    if (!['running', 'needs_reconciliation'].includes(current.status) || current.activeRunId !== run.id || (expectedRunId && run.id !== expectedRunId)) {
      throw new Error("运行已变化，不能恢复过期 run");
    }
    if (ctx.run(run.id).evidence_json) throw new Error("当前 run 已有结果证据，不能重置");
    ctx.db.prepare("UPDATE delivery_runs SET status='interrupted',finished_at=CURRENT_TIMESTAMP WHERE id=?").run(run.id);
    ctx.db.prepare("UPDATE delivery_goals SET status='rework',updated_at=CURRENT_TIMESTAMP WHERE id=?").run(goalId);
    ctx.event(goalId, run.id, "run_recovered", { evidence: evidence.trim() });
    return ctx.getGoal(goalId);
  });
}

/** 显式对账旧版本仅因 Coder 自检未通过而阻塞的首次正式提交；不重跑或宣称验收通过。 */
export function reconcileCoderChecks(ctx: DeliveryContext, goalId: string, runId: string, observation: ProcessObservation): DeliveryGoal {
  // 将收据读取、产物与 Git 快照核验移出 BEGIN IMMEDIATE 写事务；写事务内重新核对全部数据库前置条件。
  const preGoal = ctx.getGoal(goalId), preRun = ctx.run(runId);
  if (preGoal.status !== 'blocked' || preGoal.activeRunId !== runId || preRun.status !== 'blocked' || preRun.agent !== 'pi-runner' ||
    preGoal.reworkCount !== 0 || preGoal.verification || preGoal.delivery || ctx.executionOwned(goalId)) throw Error('不是可对账的首次 Coder 自检阻塞');
  const preCount = ctx.db.prepare('SELECT COUNT(*) AS n FROM delivery_runs WHERE goal_id=?').get(goalId) as { n: number };
  const preEvents = ctx.db.prepare('SELECT type,details_json FROM delivery_events WHERE goal_id=? AND run_id=? ORDER BY rowid').all(goalId, runId) as Array<{ type: string; details_json: string }>;
  if (preCount.n !== 1 || preEvents.length !== 2 || preEvents[0].type !== 'run_started' || preEvents[1].type !== 'run_submitted' || preEvents[1].details_json !== preRun.evidence_json ||
    ctx.db.prepare('SELECT 1 FROM delivery_reviews WHERE goal_id=?').get(goalId)) throw Error('已有其他运行、验收或状态转换，不能恢复旧提交');
  const stored = ctx.getActiveRunEvidence(goalId);
  if (stored.error || !stored.checks?.some(c => !c.passed) || !stored.runnerReceipt) throw Error('缺少仅因自检阻塞的提交证据');
  const dir = dirname(stored.runnerReceipt), receipt = new EvidenceRunner().read({ dir, taskId: goalId, runId, phase: 'coder' });
  const processRecord = JSON.parse(readFileSync(join(dir, 'process.json'), 'utf8'));
  if (!provedGone(observation) || JSON.stringify(observation.claimed) !== JSON.stringify(receipt.identity) ||
    processRecord.taskId !== goalId || processRecord.runId !== runId || JSON.stringify(processRecord.identity) !== JSON.stringify(receipt.identity) ||
    receipt.business.summary !== stored.summary || JSON.stringify(receipt.business.checks) !== JSON.stringify(stored.checks) ||
    JSON.stringify(receipt.artifacts.map(a => a.path)) !== JSON.stringify(stored.artifacts.map(a => a.path))) throw Error('退出或原提交收据不匹配');
  ctx.assertArtifacts(goalId);
  const receiptSha256 = createHash('sha256').update(readFileSync(stored.runnerReceipt)).digest('hex');
  return ctx.transaction(() => {
    const goal = ctx.getGoal(goalId), run = ctx.run(runId);
    if (goal.status !== 'blocked' || goal.activeRunId !== runId || run.status !== 'blocked' || run.agent !== 'pi-runner' ||
      goal.reworkCount !== 0 || goal.verification || goal.delivery || ctx.executionOwned(goalId)) throw Error('不是可对账的首次 Coder 自检阻塞');
    const count = ctx.db.prepare('SELECT COUNT(*) AS n FROM delivery_runs WHERE goal_id=?').get(goalId) as { n: number };
    const events = ctx.db.prepare('SELECT type,details_json FROM delivery_events WHERE goal_id=? AND run_id=? ORDER BY rowid').all(goalId, runId) as Array<{ type: string; details_json: string }>;
    if (count.n !== 1 || events.length !== 2 || events[0].type !== 'run_started' || events[1].type !== 'run_submitted' || events[1].details_json !== run.evidence_json ||
      run.evidence_json !== preRun.evidence_json ||
      ctx.db.prepare('SELECT 1 FROM delivery_reviews WHERE goal_id=?').get(goalId)) throw Error('已有其他运行、验收或状态转换，不能恢复旧提交');
    ctx.db.prepare("UPDATE delivery_runs SET status='executed' WHERE id=?").run(runId);
    ctx.db.prepare("UPDATE delivery_goals SET status='executed',updated_at=CURRENT_TIMESTAMP WHERE id=?").run(goalId);
    ctx.event(goalId, runId, 'coder_checks_reconciled', { observation, receiptSha256, reason: 'Coder自检作为证据交主 Agent 验收，原收据与产物保持不变' });
    return ctx.getGoal(goalId);
  });
}

export function recoverInvalidatedReview(
  ctx: DeliveryContext,
  goalId: string,
  evidence: string,
  expectedRunId: string,
  observation?: ProcessObservation,
): DeliveryGoal {
  if (!evidence.trim()) throw Error('恢复操作必须记录检查证据');
  const goal = ctx.getGoal(goalId);
  const phase = ctx.run(expectedRunId).status;
  if (goal.status !== 'needs_reconciliation' || goal.activeRunId !== expectedRunId ||
    !['executed', 'verifying'].includes(phase) || ctx.executionOwned(goalId)) throw Error('验收状态已变化或仍在执行');
  const stored = ctx.getActiveRunEvidence(goalId);
  if (!stored.runnerReceipt) throw Error('缺少 Coder 收据');
  try {
    new EvidenceRunner().read({ dir: dirname(stored.runnerReceipt), taskId: goalId, runId: expectedRunId, phase: 'coder' });
    ctx.assertArtifacts(goalId);
  } catch (error) {
    if (!(error instanceof Error) || !['Artifact changed since runner receipt', '源码快照变化，旧验收失效；需核对并创建新 run'].includes(error.message)) throw error;
    // 领取主验收前的变更也须先确认原执行者退出；不能把缺收据或仍存活当成可重跑。
    if (phase === 'executed') {
      const receipt = JSON.parse(readFileSync(stored.runnerReceipt, 'utf8'));
      if (!observation || !provedGone(observation) || JSON.stringify(observation.claimed) !== JSON.stringify(receipt.identity) ||
        receipt.business.summary !== stored.summary || JSON.stringify(receipt.business.checks ?? []) !== JSON.stringify(stored.checks ?? []) ||
        JSON.stringify(receipt.artifacts.map((a: ArtifactEvidence) => ({ path: a.path, size: a.size, sha256: a.sha256 }))) !== JSON.stringify(stored.artifacts.map(a => ({ path: a.path, size: a.size, sha256: a.sha256 })))) throw Error('领取前变更缺少原退出及提交证据');
    }
    return ctx.transaction(() => {
      const current = ctx.getGoal(goalId);
      if (current.status !== 'needs_reconciliation' || current.activeRunId !== expectedRunId || ctx.run(expectedRunId).status !== phase || ctx.executionOwned(goalId)) throw Error('验收状态已变化或仍在执行');
      ctx.db.prepare("UPDATE delivery_runs SET status='interrupted',finished_at=CURRENT_TIMESTAMP WHERE id=? AND status=?").run(expectedRunId, phase);
      ctx.db.prepare("UPDATE delivery_goals SET status='rework',updated_at=CURRENT_TIMESTAMP WHERE id=?").run(goalId);
      ctx.event(goalId, expectedRunId, 'review_artifacts_invalidated', { evidence: evidence.trim() });
      return ctx.getGoal(goalId);
    });
  }
  throw Error('Coder 产物未改变，不能按验收产物失效恢复');
}
