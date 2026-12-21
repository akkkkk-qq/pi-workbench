import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { readEvalSuites } from './eval-suites.mjs'

test('成绩读取支持历史模型报告和新批量摘要，区分异常及未运行', t => {
  const root = mkdtempSync(join(tmpdir(), 'agentops-scores-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  function write(relative, data) {
    const file = join(root, relative)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify(data))
  }
  const startedAt = '2026-12-01T00:00:00.000Z'
  const newer = '2026-12-02T00:00:00.000Z'
  const score = (caseId, status, time = startedAt) => ({ suite: 'memory', caseId, status, startedAt: time })
  write('baselines/main.json', { acceptedAt: startedAt, cases: { a: { assertions: 'pass' } } })
  write('workbench-runs/scores-memory/scores.json', { protocolVersion: 1, results: [
    score('a', 'pass'), score('b', 'fail'), score('c', 'error'), score('d', 'needs_review'), score('b', 'pass'),
  ] })
  write('workbench-runs/scores-one/scores.json', { protocolVersion: 1, results: [score('b', 'pass', newer)] })
  write('workbench-runs/full-model-real/report.json', { results: [
    { id: 'normal', status: 'pass', startedAt }, { id: 'wrong', status: 'budget', startedAt },
  ] })
  write('workbench-runs/full-simulated/report.json', { results: [{ id: 'interrupted', passed: true }] })
  write('workbench-runs/workbench-repeat/run.json', { selected: ['retry-unknown', 'retry-rejected'] })
  write('workbench-runs/workbench-repeat/1-retry-unknown.json', { status: 'pass', startedAt })
  write('workbench-runs/workbench-repeat/2-retry-unknown.json', { status: 'fail', startedAt })

  const { suites, baselineTotal } = readEvalSuites(root)
  const [fixed, workbench, harness, memory, full] = suites
  const counts = ({ evaluatedCases, passedCases, failedCases, errorCases, reviewCases }) =>
    [evaluatedCases, passedCases, failedCases, errorCases, reviewCases]
  assert.equal(baselineTotal, 1)
  assert.equal(fixed.source, 'baseline')
  assert.deepEqual(counts(workbench), [1, 0, 1, 0, 0])
  assert.deepEqual(counts(harness), [0, null, 0, 0, 0])
  assert.deepEqual(counts(memory), [4, 1, 1, 1, 1])
  assert.equal(memory.lastRunAt, startedAt)
  assert.deepEqual(counts(full), [2, 1, 0, 1, 0])
  assert.equal(suites.reduce((total, suite) => total + suite.totalCases, 0), 42)
})
