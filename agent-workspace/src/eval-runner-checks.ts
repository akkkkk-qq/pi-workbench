import type { EvalCase } from './eval-cases.ts';
import type { AssertionResult, ManualCheck } from './eval-grade.ts';

/**
 * 评测运行器的纯判定逻辑，单独成模块以便直接测试。
 *
 * 这里决定「一道题算不算通过」和「这次运行能不能写主基线」：
 * 缺结果行、少跑几次、题库已变更都不能靠人工项填 pass 蒙混过去。
 */

export interface AttemptResult {
  caseId: string;
  contentHash: string;
  attempt: number;
  assertions: AssertionResult[];
  manual: ManualCheck[];
  answerPath: string;
  stderrPath: string;
  trajectoryPath: string | null;
  durationMs: number;
  exitCode: number | null;
  timedOut: boolean;
  error: string | null;
}

export type ManualVerdict = 'pass' | 'fail' | null;

export interface CaseAggregate {
  item: EvalCase;
  attempts: AttemptResult[];
  passCount: number;
  hardPass: boolean;
  flaky: boolean;
  manual: Array<ManualCheck & { verdict: ManualVerdict }>;
  status: 'pass' | 'fail' | 'needs_review' | 'error';
}

export function aggregate(item: EvalCase, attempts: AttemptResult[], verdicts: Record<string, Record<string, ManualVerdict>>): CaseAggregate {
  const passCount = attempts.filter(attempt => !attempt.error && attempt.assertions.every(check => check.status === 'pass')).length;
  // 没有任何尝试记录说明这一题没跑出来：`0 >= 0` 不能算通过，否则缺行会被写成绿色基线。
  const allErrored = attempts.length === 0 || attempts.every(attempt => attempt.error);
  const hardPass = !allErrored && passCount >= Math.ceil(attempts.length / 2);
  const manual = item.checks.filter(check => check.kind === 'manual')
    .map(check => ({ id: check.id, question: check.question!, verdict: verdicts[item.id]?.[check.id] ?? null }));
  const manualFailed = manual.some(check => check.verdict === 'fail');
  const manualPending = manual.some(check => check.verdict === null);
  const status: CaseAggregate['status'] = allErrored ? 'error'
    : !hardPass || manualFailed ? 'fail'
      : manualPending ? 'needs_review' : 'pass';
  return {
    item,
    attempts,
    passCount,
    hardPass,
    flaky: passCount > 0 && passCount < attempts.length,
    manual,
    status,
  };
}

/**
 * 写主基线前的完整性核对。
 *
 * 基线代表「整套题库在当前版本全绿」，所以只接受覆盖全部案例、每题跑满预期次数、
 * 且所有尝试都通过断言（没有缺失、异常或不稳定）的运行。单题复测可以正常出报告，
 * 但不能覆盖主基线。
 */
export function baselineProblems(input: {
  cases: EvalCase[];
  attempts: AttemptResult[];
  repeat: unknown;
  current: EvalCase[];
}): string[] {
  const problems: string[] = [];
  const { cases, attempts, repeat, current } = input;
  if (!Number.isInteger(repeat) || Number(repeat) < 1 || Number(repeat) > 10) {
    problems.push('运行记录缺少有效的每题尝试次数（meta.repeat）');
  }
  const expected = Math.trunc(Number(repeat));
  const currentById = new Map(current.map(item => [item.id, item]));
  const covered = new Set(cases.map(item => item.id));
  const missing = current.filter(item => !covered.has(item.id)).map(item => item.id);
  if (missing.length) problems.push(`运行只覆盖 ${covered.size}/${current.length} 题，缺少：${missing.join('、')}`);
  const stale = cases.filter(item => !currentById.has(item.id)).map(item => item.id);
  if (stale.length) problems.push(`运行包含题库中已不存在的案例：${stale.join('、')}`);
  const changed = cases.filter(item => currentById.get(item.id)?.contentHash !== item.contentHash).map(item => item.id);
  if (changed.length) problems.push(`案例内容已变更，需重跑：${changed.join('、')}`);
  for (const item of cases) {
    const own = attempts.filter(attempt => attempt.caseId === item.id);
    const numbers = new Set(own.map(attempt => attempt.attempt));
    if (Number.isInteger(expected) && expected >= 1 && (own.length !== expected || numbers.size !== expected)) {
      problems.push(`${item.id} 期望 ${expected} 次尝试，实际 ${own.length} 次`);
    }
    const errored = own.filter(attempt => attempt.error).length;
    if (errored) problems.push(`${item.id} 有 ${errored} 次尝试异常，不能写基线`);
    // 多数通过只能说明这题“大体可用”；主基线要求每一次尝试都通过，避免把偶发失败写成稳定绿灯。
    const failedAssertions = own.filter(attempt => !attempt.error && attempt.assertions.some(check => check.status !== 'pass')).length;
    if (failedAssertions) problems.push(`${item.id} 有 ${failedAssertions} 次尝试未通过断言，不能写基线`);
  }
  return problems;
}
