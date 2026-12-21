import type { RunRecord } from './workbench-eval.ts';
import { makeEvalResult, type EvalCheckResult, type EvalResult } from './eval-protocol.ts';

/**
 * 工作台行为题的协议映射。
 *
 * budget / infrastructure 是运行问题，不是业务失败，因此映射为 error；
 * action 与 answer 是两条独立指标，任一失败都会让整题 status=fail。
 */
export function workbenchResult(record: RunRecord): EvalResult {
  const grade = record.grade;
  const checks: EvalCheckResult[] = grade?.checks.map(check => ({
    id: check.label,
    part: check.part,
    passed: check.passed,
    ...(check.passed ? {} : { reason: check.label }),
  })) ?? [];
  const status = record.status === 'pass' ? 'pass' : record.status === 'fail' ? 'fail' : 'error';
  return makeEvalResult({
    suite: 'workbench',
    caseId: record.id,
    status,
    metrics: {
      action: Number(grade?.actionsPassed ?? false),
      answer: Number(grade?.answerPassed ?? false),
      passed: Number(grade?.passed ?? false),
    },
    checks,
    manual: [],
    error: status === 'error' ? record.reason : null,
    model: record.model,
    promptVersion: record.promptMode === 'production' ? 'production-coordination-v11' : 'workbench-eval-v1',
    startedAt: record.startedAt,
    durationMs: record.durationMs,
    evidence: { dir: null, manifest: null, replayable: false },
    details: { turns: record.turns, status: record.status, reason: record.reason, evidence: record.evidence },
  });
}
