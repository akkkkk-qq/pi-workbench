import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  baselineFilePath, buildBehaviorBaseline, diffBehaviorBaseline, formatBehaviorBaselineDiff,
  readBehaviorBaseline, writeBehaviorBaseline, type BehaviorSuite,
} from '../src/eval-baseline.ts';
import { makeEvalResult, type EvalResult } from '../src/eval-protocol.ts';

function result(caseId: string, overrides: Partial<EvalResult> = {}, suite: BehaviorSuite = 'workbench'): EvalResult {
  return makeEvalResult({
    suite, caseId, status: 'pass', metrics: { passed: 1 },
    checks: [
      { id: 'check-a', part: 'action', passed: true },
      { id: 'check-b', part: 'answer', passed: true },
    ],
    manual: [], error: null, model: 'provider/model', promptVersion: null,
    startedAt: '2026-11-27T00:00:00.000Z', durationMs: 10,
    evidence: { dir: null, manifest: null, replayable: false },
    ...overrides,
  });
}

function built(results: EvalResult[], expectedIds = results.map(item => item.caseId), suite: BehaviorSuite = 'workbench') {
  const value = buildBehaviorBaseline({ suite, results, expectedIds, acceptedAt: '2026-11-27T01:00:00.000Z' });
  assert.deepEqual(value.problems, []);
  assert.ok(value.baseline);
  return value.baseline;
}

test('行为基线只记录全套件 pass 的题与检查项', () => {
  const baseline = built([result('a'), result('b')], ['a', 'b']);
  assert.equal(baseline.schemaVersion, 1);
  assert.equal(baseline.suite, 'workbench');
  assert.equal(baseline.model, 'provider/model');
  assert.equal(baseline.acceptedAt, '2026-11-27T01:00:00.000Z');
  assert.equal(baseline.sourceRun, '2026-11-27T00:00:00.000Z');
  assert.deepEqual(Object.keys(baseline.cases), ['a', 'b']);
  assert.deepEqual(baseline.cases.a, { status: 'pass', checks: ['check-a', 'check-b'] });
});

test('缺题、非 pass、待人工项或模型混跑都不能写行为基线', () => {
  const failed = buildBehaviorBaseline({ suite: 'workbench', expectedIds: ['a', 'b'],
    results: [result('a', { status: 'fail' }), result('b', { manual: [{ id: 'm', question: '需要人判', verdict: null }] })] });
  assert.equal(failed.baseline, null);
  assert.ok(failed.problems.some(text => /a 状态为 fail/.test(text)));
  assert.ok(failed.problems.some(text => /b 仍有 1 个待人工项/.test(text)));

  const missing = buildBehaviorBaseline({ suite: 'workbench', expectedIds: ['a', 'b'], results: [result('a')] });
  assert.ok(missing.problems.some(text => /缺少题目：b/.test(text)));

  const extra = buildBehaviorBaseline({ suite: 'workbench', expectedIds: ['a'], results: [result('a'), result('other')] });
  assert.ok(extra.problems.some(text => /套件外的题目：other/.test(text)));

  const mixed = buildBehaviorBaseline({ suite: 'workbench', expectedIds: ['a', 'b'],
    results: [result('a'), result('b', { model: 'other/model' })] });
  assert.ok(mixed.problems.some(text => /模型不一致/.test(text)));

  const wrongSuite = buildBehaviorBaseline({ suite: 'workbench', expectedIds: ['a'], results: [result('a', {}, 'full-tasks')] });
  assert.ok(wrongSuite.problems.some(text => /属于 full-tasks/.test(text)));
});

test('基线比较识别状态回归、检查项缺失、新增与已删除题目', () => {
  const baseline = built([result('a'), result('b'), result('d')], ['a', 'b', 'd']);
  const diff = diffBehaviorBaseline({
    path: '/tmp/workbench.json', baseline,
    results: [
      result('a', { status: 'fail', error: null }),
      result('b', { checks: [{ id: 'check-a', part: 'action', passed: true }] }),
      result('c'),
    ],
    suiteIds: ['a', 'b', 'c'],
    selection: ['a', 'b', 'c'],
  });
  assert.deepEqual(diff.regressions, [
    { caseId: 'a', reason: '期望 pass，实际 fail' },
    { caseId: 'b', reason: '检查项未通过或缺失：check-b' },
  ]);
  assert.deepEqual(diff.added, ['c']);
  assert.deepEqual(diff.removed, ['d']);

  const lines = formatBehaviorBaselineDiff({ suite: 'workbench', diff });
  assert.ok(lines.some(line => /回归 2 题/.test(line)));
  assert.ok(lines.some(line => /未入基线的新题：c/.test(line)));
});

test('只比较本次选中的题，未选中的基线题不报回归', () => {
  const baseline = built([result('a'), result('b')], ['a', 'b']);
  const diff = diffBehaviorBaseline({
    path: '/tmp/workbench.json', baseline,
    results: [result('a', { status: 'fail' })],
    suiteIds: ['a', 'b'], selection: ['a'],
  });
  assert.deepEqual(diff.regressions.map(item => item.caseId), ['a']);
  assert.deepEqual(diff.added, []);
  assert.deepEqual(diff.removed, []);
});

test('基线写盘后可读回；损坏文件直接报错而不是静默跳过', () => {
  const root = mkdtempSync(join(tmpdir(), 'eval-baseline-'));
  try {
    const baseline = built([result('a', {}, 'full-tasks')], ['a'], 'full-tasks');
    const path = writeBehaviorBaseline(root, baseline);
    assert.equal(path, baselineFilePath(root, 'full-tasks'));
    assert.deepEqual(readBehaviorBaseline(root, 'full-tasks'), baseline);
    assert.equal(readBehaviorBaseline(root, 'workbench'), null);
    // 写盘后确认文件确实是 JSON 且含题号。
    const raw = JSON.parse(readFileSync(path, 'utf8').replace(/\n$/, ''));
    assert.equal(raw.cases.a.status, 'pass');

    writeFileSync(path, '{"schemaVersion":1,"suite":"full-tasks","acceptedAt":"bad"}');
    assert.throws(() => readBehaviorBaseline(root, 'full-tasks'), /行为基线无效/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
