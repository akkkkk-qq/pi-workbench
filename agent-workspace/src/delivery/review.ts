import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkDeliveryArtifacts, deliveryTarget } from '../delivery-contract.mjs';
import {
  publishReview,
  readReviewEvidence,
  reviewHash,
  reviewReferences,
  validateReviewItems,
  type GoalVerdict,
  type MainGoalReview,
  type ReviewClaim,
  type ReviewOwner,
} from '../goal-review.ts';
import type { DeliveryContext } from './context.ts';
import type {
  AcceptanceCriterion,
  DeliveryGoal,
  DeliveryStatus,
  GoalRequirement,
  ReviewRow,
  StoredRunEvidence,
} from './types.ts';

/**
 * 仅用于评测夹具和既有测试直接构造验收终态。
 *
 * 正式验收必须走 `goal_review_begin` / `goal_review_submit`；该方法不读取任何专审收据，
 * 也不再按策略分叉，不能注册为模型工具。
 */
export function recordAcceptanceForFixture(
  ctx: DeliveryContext,
  goalId: string,
  passed: boolean,
  evidence: string,
  expectedRunId?: string,
): DeliveryGoal {
  if (typeof passed !== "boolean") throw new Error("验收 passed 必须为布尔值");
  if (!evidence.trim()) throw new Error("验收必须附带证据");
  // 产物与 Git 快照核验移出 SQLite 写事务，避免持写锁执行全仓扫描；进入写事务后复核状态与 activeRunId。
  const preGoal = ctx.getGoal(goalId);
  if (!preGoal.activeRunId || !['executed', 'verifying'].includes(preGoal.status)) throw new Error("目标尚未处于待验收状态");
  if (expectedRunId && preGoal.activeRunId !== expectedRunId) throw new Error("不能提交过期 run 的验收结果");
  ctx.assertArtifacts(goalId);
  return ctx.transaction(() => {
    const goal = ctx.getGoal(goalId);
    if (!goal.activeRunId || !['executed', 'verifying'].includes(goal.status)) throw new Error("目标尚未处于待验收状态");
    if (expectedRunId && goal.activeRunId !== expectedRunId) throw new Error("不能提交过期 run 的验收结果");
    if (goal.activeRunId !== preGoal.activeRunId) throw new Error("不能提交过期 run 的验收结果");
    return applyVerification(ctx, goal, passed, evidence, undefined, { skipAssertArtifacts: true });
  });
}

function applyVerification(
  ctx: DeliveryContext,
  goal: DeliveryGoal,
  passed: boolean,
  evidence: string,
  record?: unknown,
  options?: { skipAssertArtifacts?: boolean },
): DeliveryGoal {
  const goalId = goal.id;
  if (!options?.skipAssertArtifacts) ctx.assertArtifacts(goalId);
  // The declared Telegram file belongs to *acceptance*, not only to delivery: a run whose
  // declared file is missing or matches more than one artifact can never become `accepted`,
  // because no unique file could be delivered. The same structured rule runs in the worker
  // self-check, the supervisor and `sendGoal`.
  const deliveryRun = ctx.getActiveRun(goalId);
  const activeRunId = goal.activeRunId ?? '';
  if (!activeRunId) throw new Error('目标没有活动运行，不能验收');
  const target = deliveryTarget({ deliveryFileName: goal.deliveryFileName, workspace: deliveryRun.workspace ?? '', runId: activeRunId, mobileHtml: Boolean(goal.pageDelivery) });
  let accepted = passed;
  let deliveryGate: ReturnType<typeof checkDeliveryArtifacts> | undefined;
  if (passed && target) {
    const check = checkDeliveryArtifacts(target, ctx.getActiveRunEvidence(goalId).artifacts);
    if (!check.ok) { accepted = false; deliveryGate = check; }
  }
  const verifiedEvidence = deliveryGate
    ? `${evidence.trim()}\n[交付门禁] ${deliveryGate.code}：${deliveryGate.detail}（主验收判通过，但交付文件不满足，不能进入 accepted）`
    : evidence.trim();
  let status: DeliveryStatus = "accepted";
  let reworkCount = goal.reworkCount;
  if (!accepted) {
    reworkCount += 1;
    status = reworkCount <= goal.maxReworks ? "rework" : "blocked";
  }
  const verification = { runId: goal.activeRunId, passed: accepted, evidence: verifiedEvidence, strategy: goal.reviewPolicy.strategy,
    ...(record ? { record } : {}),
    ...(deliveryGate ? { deliveryGate } : {}), at: new Date().toISOString() };
  ctx.db.prepare(`
    UPDATE delivery_goals SET status=?,rework_count=?,verification_json=?,block_origin=NULL,updated_at=CURRENT_TIMESTAMP WHERE id=?
  `).run(status, reworkCount, JSON.stringify(verification), goalId);
  ctx.event(goalId, goal.activeRunId, accepted ? "accepted" : status, verification);
  if (status === 'rework') ctx.db.prepare("INSERT OR IGNORE INTO delivery_followups(goal_id,run_id,kind,state) VALUES(?,?,'rework','pending')").run(goalId, goal.activeRunId!);
  return ctx.getGoal(goalId);
}

export function reviewRevision(ctx: DeliveryContext, goalId: string): string {
  const goal = ctx.getGoal(goalId);
  return reviewHash({ run: goal.activeRunId, policy: goal.reviewPolicy, artifacts: ctx.getActiveRunEvidence(goalId).artifacts,
    claims: ctx.db.prepare("SELECT token,state FROM delivery_reviews WHERE goal_id=? AND run_id=? AND state IN ('expired','invalidated') ORDER BY rowid").all(goalId, goal.activeRunId!) });
}

export function hasPendingRework(ctx: DeliveryContext, goalId: string): boolean {
  const goal = ctx.getGoal(goalId);
  return goal.status === 'rework' && !!ctx.db.prepare("SELECT 1 FROM delivery_followups WHERE goal_id=? AND run_id=? AND kind='rework' AND state='pending'").get(goalId, goal.activeRunId!);
}

/** A submitted DB decision plus the exact published file is proof of event disposition.
 * This repairs a crash after acceptance commit but before the Relay receipt commit. */
export function mainReviewDisposition(ctx: DeliveryContext, goalId: string, runId: string): string | undefined {
  const goal = ctx.getGoal(goalId);
  if (goal.activeRunId !== runId) return undefined;
  const row = ctx.db.prepare("SELECT * FROM delivery_reviews WHERE goal_id=? AND run_id=? AND state IN ('submitted','unknown') ORDER BY rowid DESC LIMIT 1").get(goalId, runId) as ReviewRow | undefined;
  if (!row?.record_json || !row.record_hash) return undefined;
  const claim = JSON.parse(row.claim_json) as ReviewClaim;
  if (!existsSync(claim.recordPath) || createHash('sha256').update(readFileSync(claim.recordPath)).digest('hex') !== row.record_hash) return undefined;
  return JSON.stringify({ goalId, runId, token: row.token, path: claim.recordPath, sha256: row.record_hash, state: row.state });
}

/** Idle timeout reclaims checks only, never execution. A published candidate is reconciled first. */
export function recoverMainReview(ctx: DeliveryContext, goalId: string, now = Date.now()): DeliveryGoal {
  const goal = ctx.getGoal(goalId);
  if (!['executed', 'verifying'].includes(goal.status)) return goal;
  const row = ctx.db.prepare("SELECT * FROM delivery_reviews WHERE goal_id=? AND run_id=? AND state='checking' ORDER BY rowid DESC LIMIT 1")
    .get(goalId, goal.activeRunId!) as ReviewRow | undefined;
  if (!row) return goal;
  const claim = JSON.parse(row.claim_json) as ReviewClaim;
  if (existsSync(claim.recordPath)) {
    const candidate = JSON.parse(readFileSync(claim.recordPath, 'utf8')) as { review: MainGoalReview };
    return submitMainReview(ctx, claim.token, candidate.review, claim.owner, now, true);
  }
  if (row.until_ms > now) return goal;
  return ctx.transaction(() => {
    ctx.db.prepare("UPDATE delivery_reviews SET state='expired' WHERE token=? AND state='checking' AND until_ms<=?").run(claim.token, now);
    return ctx.getGoal(goalId);
  });
}

export function mainReviewWaiting(ctx: DeliveryContext, goalId: string): boolean {
  const goal = ctx.getGoal(goalId);
  return ['executed', 'verifying'].includes(goal.status) &&
    !ctx.db.prepare("SELECT 1 FROM delivery_reviews WHERE goal_id=? AND run_id=? AND state IN ('checking','unknown')").get(goalId, goal.activeRunId!);
}

export function mainReviewInspectionReady(ctx: DeliveryContext, goalId: string, owner: ReviewOwner, now = Date.now()): boolean {
  const goal = ctx.getGoal(goalId);
  if (goal.status !== 'verifying') return false;
  const rows = ctx.db.prepare("SELECT claim_json FROM delivery_reviews WHERE goal_id=? AND run_id=? AND state='checking' AND until_ms>?").all(goalId, goal.activeRunId!, now);
  return rows.some(row => { const claim = JSON.parse(String(row.claim_json)) as ReviewClaim; return claim.owner.sessionId === owner.sessionId && claim.owner.generation === owner.generation && claim.policyVersion === goal.reviewPolicy.version && claim.standardsVersion === goal.reviewPolicy.standardsVersion; });
}

export function beginMainReview(
  ctx: DeliveryContext,
  goalId: string,
  runId: string,
  owner: ReviewOwner,
  stateRoot: string,
  now = Date.now(),
): ReviewClaim & { criteria: AcceptanceCriterion[]; execution: StoredRunEvidence; workspace: string | null } {
  // 先在写事务外完成目标状态初检与耗时产物/Git 快照核验，避免持写锁扫描文件系统。
  const preGoal = ctx.getGoal(goalId);
  if (!owner.sessionId || !owner.generation || preGoal.activeRunId !== runId || !['executed', 'verifying'].includes(preGoal.status)) throw Error('当前目标不可领取主 Pi 验收');
  if (!['pi-runner', 'herdr-agent'].includes(ctx.getActiveRun(goalId).agent)) throw Error('主验收必须有已登记的执行证据');
  ctx.assertArtifacts(goalId);
  return ctx.transaction(() => {
    const goal = ctx.getGoal(goalId);
    if (!owner.sessionId || !owner.generation || goal.activeRunId !== runId || !['executed', 'verifying'].includes(goal.status)) throw Error('当前目标不可领取主 Pi 验收');
    if (!['pi-runner', 'herdr-agent'].includes(ctx.getActiveRun(goalId).agent)) throw Error('主验收必须有已登记的执行证据');
    ctx.assertInformationCurrent(goalId);
    const existing = ctx.db.prepare("SELECT * FROM delivery_reviews WHERE goal_id=? AND run_id=? AND state IN ('checking','unknown') ORDER BY rowid DESC LIMIT 1").get(goalId, runId) as ReviewRow | undefined;
    if (existing) {
      const claim = JSON.parse(existing.claim_json) as ReviewClaim;
      if (existing.state === 'checking' && existing.until_ms > now && JSON.stringify(claim.owner) === JSON.stringify(owner)) return { ...claim, criteria: goal.acceptance, execution: ctx.getActiveRunEvidence(goalId), workspace: ctx.getActiveRun(goalId).workspace };
      throw Error('验收已有领取或证据未知；须先对账，不抢占或自动重跑');
    }
    const token = randomUUID();
    const claim: ReviewClaim = { token, goalId, runId, owner, untilMs: now + 1800000,
      policyVersion: goal.reviewPolicy.version, standardsVersion: goal.reviewPolicy.standardsVersion,
      artifactHash: reviewHash(ctx.getActiveRunEvidence(goalId).artifacts), recordPath: join(stateRoot, goalId, runId, 'main-review', `${token}.json`) };
    ctx.assertExecutionCapacity(goalId, ctx.getActiveRun(goalId).workspace ?? undefined);
    ctx.db.prepare("INSERT INTO delivery_reviews(token,goal_id,run_id,claim_json,until_ms,state) VALUES(?,?,?,?,?,'checking')").run(token, goalId, runId, JSON.stringify(claim), claim.untilMs);
    ctx.db.prepare("UPDATE delivery_goals SET status='verifying',updated_at=CURRENT_TIMESTAMP WHERE id=?").run(goalId);
    ctx.db.prepare("UPDATE delivery_runs SET status='verifying' WHERE id=?").run(runId);
    ctx.event(goalId, runId, 'main_review_claimed', claim);
    return { ...claim, criteria: goal.acceptance, execution: ctx.getActiveRunEvidence(goalId), workspace: ctx.getActiveRun(goalId).workspace };
  });
}

/** 从已领取记录补齐运行身份，不让模型重复抄写版本和哈希。 */
export function mainReviewVerdict(ctx: DeliveryContext, token: string, passed: boolean, evidence: string): GoalVerdict {
  const row = ctx.db.prepare('SELECT claim_json FROM delivery_reviews WHERE token=?').get(token);
  if (!row) throw Error('验收 token 不存在');
  const claim = JSON.parse(String(row.claim_json)) as ReviewClaim;
  return { goalId: claim.goalId, runId: claim.runId, policyVersion: claim.policyVersion,
    standardsVersion: claim.standardsVersion, artifactHash: claim.artifactHash, passed, evidence };
}

export function submitMainReview(
  ctx: DeliveryContext,
  token: string,
  review: MainGoalReview,
  owner: ReviewOwner,
  now = Date.now(),
  recovering = false,
): DeliveryGoal {
  // 写事务外预校验 token/目标状态并完成产物、Git 快照与验收证据文件读取；写事务内再复核状态未并发变化后落库。
  const preRow = ctx.db.prepare('SELECT * FROM delivery_reviews WHERE token=?').get(token) as ReviewRow | undefined;
  if (!preRow) throw Error('验收 token 不存在');
  const preClaim = JSON.parse(preRow.claim_json) as ReviewClaim;
  const preGoal = ctx.getGoal(preClaim.goalId);
  if (JSON.stringify(owner) !== JSON.stringify(preClaim.owner)) throw Error('验收会话或 generation 已变化');
  if (preGoal.activeRunId !== preClaim.runId || ['cancelling', 'cancelled', 'abandoned'].includes(preGoal.status) ||
    preGoal.reviewPolicy.version !== preClaim.policyVersion || preGoal.reviewPolicy.standardsVersion !== preClaim.standardsVersion) throw Error('过期 run/token 或验收标准版本，不能提交旧决策');
  ctx.assertInformationCurrent(preGoal.id);
  if (preRow.state === 'submitted' || preRow.state === 'unknown') {
    const prior = JSON.parse(preRow.record_json!) as { review: MainGoalReview };
    if (JSON.stringify(prior.review) !== JSON.stringify(review)) throw Error('不可变验收记录冲突');
    return preGoal;
  }
  if (preRow.state !== 'checking' || (!recovering && preRow.until_ms <= now) || preGoal.status !== 'verifying' || preGoal.activeRunId !== preClaim.runId ||
    preGoal.reviewPolicy.version !== preClaim.policyVersion ||
    review.goalId !== preGoal.id || review.runId !== preClaim.runId || review.policyVersion !== preClaim.policyVersion || review.standardsVersion !== preClaim.standardsVersion ||
    preGoal.reviewPolicy.standardsVersion !== preClaim.standardsVersion || review.artifactHash !== preClaim.artifactHash) throw Error('过期 run/token、标准版本或产物，不能提交验收');
  ctx.assertArtifacts(preGoal.id);
  if (reviewHash(ctx.getActiveRunEvidence(preGoal.id).artifacts) !== preClaim.artifactHash) throw Error('产物快照变化');
  const legacy = 'items' in review;
  if (!legacy && (typeof review.passed !== 'boolean' || !review.evidence?.trim())) throw Error('验收需要通过/不通过结论和实际证据文件');
  const verdict = legacy ? validateReviewItems(preGoal.acceptance, review.items) : review.passed ? 'passed' : 'failed';
  const proof = legacy ? undefined : readReviewEvidence(review.evidence);
  const references = legacy ? reviewReferences(review.items) : [{ path: proof!.path, sha256: proof!.sha256 }];

  return ctx.transaction(() => {
    const row = ctx.db.prepare('SELECT * FROM delivery_reviews WHERE token=?').get(token) as ReviewRow | undefined;
    if (!row) throw Error('验收 token 不存在');
    const claim = JSON.parse(row.claim_json) as ReviewClaim;
    const goal = ctx.getGoal(claim.goalId);
    if (JSON.stringify(owner) !== JSON.stringify(claim.owner)) throw Error('验收会话或 generation 已变化');
    if (goal.activeRunId !== claim.runId || ['cancelling', 'cancelled', 'abandoned'].includes(goal.status) ||
      goal.reviewPolicy.version !== claim.policyVersion || goal.reviewPolicy.standardsVersion !== claim.standardsVersion) throw Error('过期 run/token 或验收标准版本，不能提交旧决策');
    ctx.assertInformationCurrent(goal.id);
    if (row.state === 'submitted' || row.state === 'unknown') {
      const prior = JSON.parse(row.record_json!) as { review: MainGoalReview };
      if (JSON.stringify(prior.review) !== JSON.stringify(review)) throw Error('不可变验收记录冲突');
      return goal;
    }
    if (row.state !== 'checking' || (!recovering && row.until_ms <= now) || goal.status !== 'verifying' || goal.activeRunId !== claim.runId ||
      goal.reviewPolicy.version !== claim.policyVersion ||
      review.goalId !== goal.id || review.runId !== claim.runId || review.policyVersion !== claim.policyVersion || review.standardsVersion !== claim.standardsVersion ||
      goal.reviewPolicy.standardsVersion !== claim.standardsVersion || review.artifactHash !== claim.artifactHash) throw Error('过期 run/token、标准版本或产物，不能提交验收');
    const storedEvidence = ctx.getActiveRunEvidence(goal.id);
    if (reviewHash(storedEvidence.artifacts) !== claim.artifactHash) throw Error('产物快照变化');
    const record = { token, owner: claim.owner, policy: goal.reviewPolicy, criteria: goal.acceptance,
      artifacts: storedEvidence.artifacts,
      ...(storedEvidence.sourceSnapshot ? { sourceSnapshot: storedEvidence.sourceSnapshot } : {}),
      review, references, verdict };
    publishReview(claim.recordPath, record);
    const hash = reviewHash(record);
    ctx.db.prepare('UPDATE delivery_reviews SET state=?,record_json=?,record_hash=? WHERE token=?').run(verdict === 'unknown' ? 'unknown' : 'submitted', JSON.stringify(record), hash, token);
    if (verdict === 'unknown') { ctx.event(goal.id, claim.runId, 'main_review_unknown', { path: claim.recordPath, hash }); return ctx.getGoal(goal.id); }
    const evidence = legacy ? review.items.map(i => `${i.id} ${i.status}：${i.method}；${i.summary}；${i.references.join('、')}`).join('\n') : proof!.text;
    // 已在事务外对同一 activeRunId 完成产物与源码快照核验，且事务内已复核状态未变化，不再重复扫描。
    return applyVerification(ctx, goal, verdict === 'passed', evidence, { path: claim.recordPath, sha256: hash, token }, { skipAssertArtifacts: true });
  });
}

/** 原始回复属于验收输入；展示待办已隐藏或候选恢复都不能绕过此门禁。 */
export function assertInformationCurrent(ctx: DeliveryContext, goalId: string): void {
  const goal = ctx.getGoal(goalId);
  if (pendingRequirements(ctx, goal).length) throw Error('尚有用户补充未登记为验收标准；须先合并原目标要求');
  if (!ctx.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='user_interactions'").get()) return;
  for (const row of ctx.db.prepare("SELECT id,source_json,answer_id FROM user_interactions WHERE kind='information' AND state='answered'").all()) {
    const source = JSON.parse(String(row.source_json));
    if (source.goal && source.taskId === goalId && source.runId === goal.activeRunId &&
      !goal.acceptance.some(c => c.id === `information:${row.id}:${row.answer_id}`)) throw Error('尚有原任务的信息回复未登记为验收标准；先领取该回复的 goal_review_begin');
  }
}

export function rememberRequirement(ctx: DeliveryContext, input: GoalRequirement): DeliveryGoal {
  if (!input.sourceKey.trim() || !input.requirement.trim()) throw Error('补充必须包含可信用户来源与非空要求');
  return ctx.transaction(() => {
    const goal = ctx.getGoal(input.goalId);
    if (!['planning', 'running', 'executed', 'verifying', 'rework'].includes(goal.status)) throw Error('当前目标不能追加要求；终态或取消不能改绑');
    if (goal.activeRunId !== input.expectedRunId) throw Error('原运行已变化，补充不能改绑');
    const prior = ctx.db.prepare('SELECT * FROM background_information_answers WHERE answer_key=?').get(input.sourceKey);
    if (prior) {
      if (prior.goal_id !== goal.id || prior.run_id !== input.expectedRunId || prior.note !== input.requirement.trim() || prior.source_kind !== 'requirement') throw Error('同一用户来源不能改变原目标、运行或要求');
      return goal;
    }
    ctx.db.prepare("INSERT INTO background_information_answers(answer_key,goal_id,note,source_kind,run_id,criterion_id) VALUES(?,?,?,'requirement',?,?)")
      .run(input.sourceKey, goal.id, input.requirement.trim(), input.expectedRunId, input.sourceKey);
    if (goal.status === 'planning' && !goal.activeRunId) return mergeRequirements(ctx, goal);
    return goal;
  });
}

export function applyRequirements(ctx: DeliveryContext, goalId: string): DeliveryGoal {
  return ctx.transaction(() => {
    const goal = ctx.getGoal(goalId);
    if (!['planning', 'executed', 'verifying', 'rework'].includes(goal.status) || ctx.executionOwned(goalId)) return goal;
    return mergeRequirements(ctx, goal);
  });
}

function pendingRequirements(ctx: DeliveryContext, goal: DeliveryGoal): AcceptanceCriterion[] {
  return ctx.db.prepare("SELECT criterion_id,note FROM background_information_answers WHERE goal_id=? AND source_kind='requirement' ORDER BY rowid").all(goal.id)
    .filter(row => !goal.acceptance.some(c => c.id === row.criterion_id && c.text === row.note && c.required !== false))
    .map(row => ({ id: String(row.criterion_id), text: String(row.note), method: '实际核对产物是否落实用户补充；未落实则按原目标返工', required: true }));
}

function mergeRequirements(ctx: DeliveryContext, goal: DeliveryGoal): DeliveryGoal {
  const pending = pendingRequirements(ctx, goal);
  if (!pending.length) return goal;
  const ids = new Set(pending.map(c => c.id));
  return reviseReviewCriteriaInTx(ctx, goal.id, [...goal.acceptance.filter(c => !ids.has(c.id)), ...pending], '落实原用户回合的持久补充');
}

export function retryMainReview(ctx: DeliveryContext, goalId: string, reason: string): DeliveryGoal {
  if (!reason.trim()) throw Error('重新检查必须记录核对原因');
  // 写事务外核验产物与 Git 快照，再在写事务内复核 status 与 activeRunId 未并发变化。
  const preGoal = ctx.getGoal(goalId);
  if (preGoal.status !== 'verifying') throw Error('当前没有可重新核对的主验收');
  ctx.assertArtifacts(goalId);
  return ctx.transaction(() => {
    const goal = ctx.getGoal(goalId);
    if (goal.status !== 'verifying' || goal.activeRunId !== preGoal.activeRunId) throw Error('当前没有可重新核对的主验收');
    const count = ctx.db.prepare("UPDATE delivery_reviews SET state='invalidated' WHERE goal_id=? AND run_id=? AND state='unknown'").run(goalId, goal.activeRunId!).changes;
    if (!count) throw Error('仅可显式恢复证据未知的验收，不抢占正在检查的 token');
    ctx.event(goalId, goal.activeRunId, 'main_review_retry_requested', { reason });
    return goal;
  });
}

export function reviseReviewCriteria(ctx: DeliveryContext, goalId: string, acceptance: AcceptanceCriterion[], reason: string): DeliveryGoal {
  return ctx.transaction(() => reviseReviewCriteriaInTx(ctx, goalId, acceptance, reason));
}

function reviseReviewCriteriaInTx(ctx: DeliveryContext, goalId: string, acceptance: AcceptanceCriterion[], reason: string): DeliveryGoal {
  if (!reason.trim() || !acceptance.length) throw Error('变更标准必须有完整标准集合与原因');
  const criteria = acceptance.map((c, index) => ({ id: c.id ?? `item-${index + 1}`, text: c.text.trim(), method: c.method?.trim() || '实际读取产物并执行适用检查', required: c.required !== false }));
  if (criteria.some(c => !c.text || !c.id.trim()) || new Set(criteria.map(c => c.id)).size !== criteria.length || !criteria.some(c => c.required)) throw Error('标准须有唯一 ID、非空要求及至少一项必选');
  const goal = ctx.getGoal(goalId);
  if (!['planning', 'executed', 'verifying', 'rework'].includes(goal.status) || ctx.executionOwned(goalId)) throw Error('执行或验收尚未退出、已接受或历史任务不可变更标准；请先对账或新建目标');
  const policy = { ...goal.reviewPolicy, standardsVersion: goal.reviewPolicy.standardsVersion + 1 };
  ctx.db.prepare("UPDATE delivery_reviews SET state='invalidated' WHERE goal_id=? AND state IN ('checking','unknown')").run(goalId);
  ctx.db.prepare('UPDATE delivery_goals SET acceptance_json=?,review_policy_json=?,status=?,updated_at=CURRENT_TIMESTAMP WHERE id=?')
    .run(JSON.stringify(criteria), JSON.stringify(policy), goal.status === 'verifying' ? 'executed' : goal.status, goalId);
  ctx.event(goalId, goal.activeRunId, 'acceptance_revised', { reason, previous: goal.acceptance, criteria, policy });
  return ctx.getGoal(goalId);
}
