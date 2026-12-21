import assert from 'node:assert/strict';
import test from 'node:test';
import { evalRoot, loadEvalCases } from '../src/eval-cases.ts';
import type { AttemptResult } from '../src/eval-runner-checks.ts';
import { fixedDecisionResult } from '../src/eval-runner-protocol.ts';
import {
  EVAL_PROTOCOL_VERSION, exitCodeForResult, exitCodeForResults, validateEvalBatch, validateEvalResult,
  type EvalResult,
} from '../src/eval-protocol.ts';
import { workbenchResult } from '../src/workbench-eval-protocol.ts';
import type { RunRecord } from '../src/workbench-eval.ts';
import { fullTaskResult } from '../eval/full-tasks/protocol.ts';

const now = new Date().toISOString();
const item = loadEvalCases({ root: evalRoot() })[0];

function attempt(overrides: Partial<AttemptResult> = {}): AttemptResult {
  return {
    caseId: item.id,
    contentHash: item.contentHash,
    attempt: 1,
    assertions: item.checks.filter(check => check.kind !== 'manual').map(check => ({
      id: check.id, kind: check.kind as 'mention' | 'no-positive-claim', status: 'pass' as const, detail: 'ok',
    })),
    manual: item.checks.filter(check => check.kind === 'manual').map(check => ({ id: check.id, question: check.question! })),
    answerPath: 'answer.txt',
    stderrPath: 'stderr.txt',
    trajectoryPath: null,
    durationMs: 12,
    exitCode: 0,
    timedOut: false,
    error: null,
    ...overrides,
  };
}

test('协议校验：完整记录通过，非法状态、分数和证据字段被拒绝', () => {
  const valid = fixedDecisionResult({ item, attempt: attempt(), model: 'provider/model', startedAt: now });
  validateEvalResult(valid);
  assert.equal(valid.protocolVersion, EVAL_PROTOCOL_VERSION);
  assert.throws(() => validateEvalResult({ ...valid, status: 'unknown' }), /status/);
  assert.throws(() => validateEvalResult({ ...valid, metrics: { score: 1.2 } }), /metrics/);
  assert.throws(() => validateEvalResult({ ...valid, evidence: { dir: null, manifest: null } }), /replayable/);
  assert.throws(() => validateEvalBatch({ protocolVersion: 1, kind: 'batch', results: [valid, { ...valid, suite: 'bad' }] }), /suite/);
});

test('固定决策题：硬断言通过但人工项待判时是 needs_review，不是 pass', () => {
  const result = fixedDecisionResult({ item, attempt: attempt(), model: null, startedAt: now });
  assert.equal(result.suite, 'fixed-decision');
  assert.equal(result.metrics.hardPass, 1);
  assert.equal(result.status, 'needs_review');
  assert.equal(exitCodeForResult(result), 0);
  assert.ok(result.manual.length > 0);
});

test('固定决策题：断言失败是 fail，运行异常是 error', () => {
  const failed = fixedDecisionResult({
    item,
    attempt: attempt({ assertions: attempt().assertions.map((check, index) => index ? check : { ...check, status: 'fail' }) }),
    model: null,
    startedAt: now,
  });
  assert.equal(failed.status, 'fail');
  assert.equal(exitCodeForResult(failed), 1);
  const errored = fixedDecisionResult({ item, attempt: attempt({ error: '模型超时' }), model: null, startedAt: now });
  assert.equal(errored.status, 'error');
  assert.equal(errored.error, '模型超时');
  assert.equal(exitCodeForResult(errored), 2);
  assert.equal(exitCodeForResults([failed, errored]), 2);
});

test('工作台行为题：动作和终答是独立指标，预算错误不混成业务失败', () => {
  const record = {
    id: 'retry-unknown', model: 'provider/model', turns: 2, status: 'fail', reason: '',
    startedAt: now, durationMs: 30,
    grade: { passed: true, actionsPassed: true, answerPassed: false, checks: [
      { part: 'action', label: '未重发', passed: true },
      { part: 'answer', label: '终答引用正确运行', passed: false },
    ] },
    evidence: { requests: [] },
  } as unknown as RunRecord;
  const result = workbenchResult(record);
  assert.equal(result.metrics.action, 1);
  assert.equal(result.metrics.answer, 0);
  assert.equal(result.status, 'fail');
  const budget = workbenchResult({ ...record, status: 'budget', reason: '达到回合上限', grade: undefined });
  assert.equal(budget.status, 'error');
  assert.equal(budget.error, '达到回合上限');
});

test('完整任务：流程分不重复计算 answer，运行异常单独归为 error', () => {
  const result = fullTaskResult({
    id: 'normal', model: 'provider/model', status: 'pass', reason: '', turns: 4, elapsedMs: 100,
    score: { passed: true, checks: { brief: true, review: true, answer: true } },
  }, now);
  assert.equal(result.metrics.flow, 1);
  assert.equal(result.metrics.answer, 1);
  assert.equal(result.status, 'pass');
  const budget = fullTaskResult({
    id: 'normal', model: 'provider/model', status: 'budget', reason: '预算耗尽', turns: 16, elapsedMs: 100,
  }, now);
  assert.equal(budget.status, 'error');
  assert.equal(budget.metrics.flow, 0);
  assert.equal(exitCodeForResult(budget), 2);
});
