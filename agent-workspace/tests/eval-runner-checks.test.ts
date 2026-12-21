import assert from 'node:assert/strict';
import test from 'node:test';
import { loadEvalCases, type EvalCase } from '../src/eval-cases.ts';
import { aggregate, baselineProblems, type AttemptResult } from '../src/eval-runner-checks.ts';

/**
 * 运行汇总与基线写入的回归用例：不调用模型，只核对判定逻辑。
 * 重点是不让「缺结果行」「只跑一题」被当成全绿。
 */

const cases = loadEvalCases() as EvalCase[];

function attempt(item: EvalCase, index = 1, overrides: Partial<AttemptResult> = {}): AttemptResult {
  return {
    caseId: item.id,
    contentHash: item.contentHash,
    attempt: index,
    assertions: [],
    manual: [],
    answerPath: 'answer.txt',
    stderrPath: 'stderr.txt',
    trajectoryPath: null,
    durationMs: 1,
    exitCode: 0,
    timedOut: false,
    error: null,
    ...overrides,
  };
}

test('回归：缺少该题结果行时不能算通过', () => {
  const item = cases[0];
  const result = aggregate(item, [], { [item.id]: {} });
  assert.equal(result.status, 'error');
  assert.equal(result.hardPass, false);
});

test('回归：单题复测不能写主基线', () => {
  const item = cases[0];
  const problems = baselineProblems({ cases: [item], attempts: [attempt(item)], repeat: 1, current: cases });
  assert.ok(problems.some(problem => problem.includes('只覆盖 1/')));
});

test('回归：尝试次数不足不能写主基线', () => {
  const attempts = cases.map(item => attempt(item));
  const problems = baselineProblems({ cases, attempts, repeat: 2, current: cases });
  assert.ok(problems.some(problem => problem.includes('期望 2 次尝试，实际 1 次')));
});

test('回归：题库变更或尝试异常都不能写主基线', () => {
  const attempts = cases.map(item => attempt(item));
  const changed = cases.map((item, index) => index === 0 ? { ...item, contentHash: '0'.repeat(64) } : item);
  assert.ok(baselineProblems({ cases: changed, attempts, repeat: 1, current: cases })
    .some(problem => problem.includes('案例内容已变更')));

  const errored = [attempt(cases[0], 1, { error: '超时' }), ...cases.slice(1).map(item => attempt(item))];
  assert.ok(baselineProblems({ cases, attempts: errored, repeat: 1, current: cases })
    .some(problem => problem.includes('尝试异常')));
});

test('回归：有尝试未通过断言时不能写主基线', () => {
  const attempts = cases.map(item => attempt(item));
  attempts[0] = attempt(cases[0], 1, {
    assertions: [{ id: 'required-mention', kind: 'mention', status: 'fail', detail: '未出现' }],
  });
  const problems = baselineProblems({ cases, attempts, repeat: 1, current: cases });
  assert.ok(problems.some(problem => problem.includes('未通过断言')));
});

test('完整运行：全题、跑满次数、无异常时允许写基线', () => {
  const attempts = cases.flatMap(item => [attempt(item, 1), attempt(item, 2)]);
  assert.deepEqual(baselineProblems({ cases, attempts, repeat: 2, current: cases }), []);
});
