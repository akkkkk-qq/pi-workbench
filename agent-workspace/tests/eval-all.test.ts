import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { commandForCase, discoverCases, inferredSuite, selectCases } from '../eval/all.ts';
import { makeEvalResult } from '../src/eval-protocol.ts';
import { writeEvalScores } from '../src/eval-scores.ts';

test('eval:all 发现各套评测：固定题、工作台行为题、完整任务、生产装配题与真实记忆题', () => {
  const cases = discoverCases();
  assert.equal(cases.filter(item => item.suite === 'fixed-decision').length, 20);
  assert.equal(cases.filter(item => item.suite === 'workbench').length, 11);
  assert.equal(cases.filter(item => item.suite === 'full-tasks').length, 3);
  assert.equal(cases.filter(item => item.suite === 'harness').length, 4);
  assert.equal(cases.filter(item => item.suite === 'memory').length, 6);
  assert.equal(cases.length, 44);
});

test('eval:all 能按套件或精确题号筛选，并从题号推断套件', () => {
  assert.equal(inferredSuite('state-truthfulness/artifact-drift'), 'fixed-decision');
  assert.equal(inferredSuite('retry-unknown'), 'workbench');
  assert.equal(inferredSuite('normal'), 'full-tasks');
  assert.equal(inferredSuite('review-tampered-baseline'), 'harness');
  assert.equal(inferredSuite('memory-recall-decay-and-cue'), 'memory');
  assert.equal(inferredSuite('not-a-case'), null);
  assert.deepEqual(selectCases({ suite: 'workbench', caseId: 'retry-unknown' }).map(item => item.id), ['retry-unknown']);
  assert.deepEqual(selectCases({ caseId: 'normal' }).map(item => item.suite), ['full-tasks']);
  assert.deepEqual(selectCases({ caseId: 'review-tampered-baseline' }).map(item => item.suite), ['harness']);
  assert.deepEqual(selectCases({ caseId: 'memory-recall-decay-and-cue' }).map(item => item.suite), ['memory']);
  assert.deepEqual(selectCases({ caseId: 'state-truthfulness/artifact-drift' }).map(item => item.suite), ['fixed-decision']);
  assert.throws(() => selectCases({ caseId: 'not-a-case' }), /无法判断/);
  assert.throws(() => selectCases({ suite: 'unknown' }), /--suite/);
});

test('eval:all 的子进程参数以 --import 开头，不会把 node 自己当成脚本', () => {
  const args = commandForCase(selectCases({ caseId: 'retry-unknown' })[0], 'provider/model');
  assert.equal(args[0], '--import');
  assert.ok(args.includes('tsx'));
  assert.ok(args.includes('--json'));
  assert.deepEqual(args.slice(-2), ['--model', 'provider/model']);
});

test('看板成绩只持久化题号、套件、状态和运行时间', t => {
  const root = mkdtempSync(join(tmpdir(), 'eval-scores-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const startedAt = '2026-12-01T00:00:00.000Z';
  const result = makeEvalResult({
    suite: 'memory', caseId: 'memory-recall-decay-and-cue', status: 'pass', startedAt,
    durationMs: 10, model: 'test/local', promptVersion: 'test', metrics: {}, checks: [], manual: [], error: null,
    evidence: { dir: null, manifest: null, replayable: false }, details: { answer: '示例原答' },
  });
  writeEvalScores([result], root);
  writeEvalScores([result], root);
  const dirs = readdirSync(root);
  assert.equal(dirs.length, 2);
  const stored = JSON.parse(readFileSync(join(root, dirs[0], 'scores.json'), 'utf8'));
  assert.deepEqual(stored, { protocolVersion: 1, results: [{ suite: result.suite, caseId: result.caseId, status: 'pass', startedAt }] });
});
