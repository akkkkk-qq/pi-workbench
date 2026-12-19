import type { EvalCase } from './eval-cases.ts';
import type { AttemptResult } from './eval-runner-checks.ts';
import { makeEvalResult, ratio, type EvalResult } from './eval-protocol.ts';

/**
 * 固定决策题的协议映射。
 *
 * 硬断言通过但仍有 manual 项时状态是 needs_review，而不是 pass：
 * 这类题本来就要求人工仲裁，不能让 --json 把待判题说成已通过。
 */
export function fixedDecisionResult(input: {
  item: EvalCase;
  attempt: AttemptResult;
  model: string | null;
  startedAt: string;
}): EvalResult {
  const { item, attempt, model, startedAt } = input;
  const passed = attempt.assertions.filter(check => check.status === 'pass').length;
  const total = attempt.assertions.length;
  const manual = item.checks
    .filter(check => check.kind === 'manual')
    .map(check => ({ id: check.id, question: check.question!, verdict: null }));
  const status = attempt.error ? 'error' : passed !== total ? 'fail' : manual.length ? 'needs_review' : 'pass';
  return makeEvalResult({
    suite: 'fixed-decision',
    caseId: item.id,
    status,
    metrics: { assertions: ratio(passed, total), hardPass: passed === total ? 1 : 0 },
    checks: attempt.assertions.map(check => ({
      id: check.id,
      part: 'assertion',
      passed: check.status === 'pass',
      reason: check.detail,
    })),
    manual,
    error: attempt.error,
    model,
    promptVersion: item.promptVersion,
    startedAt,
    durationMs: attempt.durationMs,
    evidence: { dir: null, manifest: null, replayable: false },
    details: { attempt: attempt.attempt, exitCode: attempt.exitCode, timedOut: attempt.timedOut },
  });
}
