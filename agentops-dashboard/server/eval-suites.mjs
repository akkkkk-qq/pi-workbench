import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

const SUITES = [
  ['fixed-decision', '固定决策', 20, '状态真实性、授权与投递边界'],
  ['workbench', '工作台实操', 11, '工具动作与结构化终答'],
  ['harness', '生产规则', 4, '分流、派单、主验收与按钮'],
  ['memory', '长期记忆', 4, '记忆沉淀门控与召回'],
  ['full-tasks', '完整交付', 3, '正常交付、错件返工与中断续作'],
]

// 多次尝试仍按题计数；存在明确不通过或异常时，不能显示整题通过。
const STATUS_RANK = new Map([['pass', 1], ['needs_review', 2], ['error', 3], ['fail', 4]])

function readJson(file) {
  try { return JSON.parse(readFileSync(file, 'utf8').replace(/^﻿/, '')) } catch { return null }
}

function readRun(dir, name) {
  const saved = readJson(join(dir, 'scores.json'))
  if (saved?.protocolVersion === 1 && Array.isArray(saved.results)) return saved.results

  // 完整任务的纯协议演练使用另一种目录，不能计入模型评测成绩。
  if (name.startsWith('full-model-')) {
    const report = readJson(join(dir, 'report.json'))
    if (!Array.isArray(report?.results)) return []
    return report.results.filter(Boolean).map(({ id, status, startedAt }) => ({
      suite: 'full-tasks', caseId: id, startedAt,
      status: status === 'infrastructure' || status === 'budget' ? 'error' : status,
    }))
  }

  const meta = readJson(join(dir, 'run.json'))
  if (!Array.isArray(meta?.selected)) return []
  const suite = meta.suite ?? 'workbench'
  if (suite !== 'workbench' && suite !== 'harness') return []
  const selected = new Set(meta.selected)
  return readdirSync(dir).flatMap(file => {
    const match = /^\d+-([a-z0-9-]+)\.json$/.exec(file)
    if (!match || !selected.has(match[1])) return []
    const result = readJson(join(dir, file))
    if (!result) return []
    const { status, startedAt } = result
    return [{ suite, caseId: match[1], startedAt, status: status === 'infrastructure' || status === 'budget' ? 'error' : status }]
  })
}

function summarize(rows, fallbackTime) {
  const cases = new Map()
  let time = null
  for (const row of rows) {
    if (typeof row?.caseId !== 'string' || !row.caseId || !STATUS_RANK.has(row.status)) continue
    const previous = cases.get(row.caseId)
    if (!previous || STATUS_RANK.get(row.status) > STATUS_RANK.get(previous)) cases.set(row.caseId, row.status)
    const started = Date.parse(row.startedAt)
    if (Number.isFinite(started)) time = Math.max(time ?? started, started)
  }
  if (!cases.size) return null
  const counts = { pass: 0, fail: 0, error: 0, needs_review: 0 }
  for (const status of cases.values()) counts[status]++
  return {
    evaluatedCases: cases.size, passedCases: counts.pass, failedCases: counts.fail,
    errorCases: counts.error, reviewCases: counts.needs_review,
    lastRunAt: new Date(time ?? fallbackTime).toISOString(),
  }
}

export function readEvalSuites(evalDir) {
  const baseline = readJson(join(evalDir, 'baselines', 'main.json'))
  const baselineCases = Object.values(baseline?.cases ?? {})
  const baselinePassed = baselineCases.filter(item => item?.assertions === 'pass').length
  const baselineAcceptedAt = Number.isFinite(Date.parse(baseline?.acceptedAt)) ? baseline.acceptedAt : null
  const runsDir = join(evalDir, 'workbench-runs')
  let entries = []
  try { entries = readdirSync(runsDir, { withFileTypes: true }) } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }

  const latest = new Map()
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const dir = join(runsDir, entry.name)
    let rows, fallbackTime
    try {
      rows = readRun(dir, entry.name)
      fallbackTime = statSync(dir).mtimeMs
    } catch (error) {
      // 运行目录可能在手动清理时消失，下一次刷新再读取。
      if (error.code === 'ENOENT') continue
      throw error
    }
    for (const [suite, , total] of SUITES) {
      const result = summarize(rows.filter(row => row?.suite === suite), fallbackTime)
      if (!result) continue
      const best = latest.get(suite)
      const complete = result.evaluatedCases >= total
      const bestComplete = best && best.evaluatedCases >= total
      // 有完整套件时保留最近一次完整成绩，单题重跑不覆盖它。
      if (!best || (complete && !bestComplete) || (complete === bestComplete && result.lastRunAt > best.lastRunAt)) latest.set(suite, result)
    }
  }

  const suites = SUITES.map(([suite, label, totalCases, note]) => {
    const current = latest.get(suite)
    const useBaseline = suite === 'fixed-decision' && baselineCases.length &&
      (!current || (baselineCases.length >= totalCases && current.evaluatedCases < totalCases) ||
        (baselineAcceptedAt && Date.parse(baselineAcceptedAt) >= Date.parse(current.lastRunAt)))
    const result = useBaseline ? {
      evaluatedCases: baselineCases.length, passedCases: baselinePassed, failedCases: 0, errorCases: 0,
      reviewCases: baselineCases.length - baselinePassed, lastRunAt: baselineAcceptedAt,
    } : current ?? { evaluatedCases: 0, passedCases: null, failedCases: 0, errorCases: 0, reviewCases: 0, lastRunAt: null }
    return { suite, label, totalCases, note, ...result, source: useBaseline ? 'baseline' : current ? 'run' : null }
  })

  return { baselinePassed, baselineTotal: baselineCases.length, baselineAcceptedAt, suites }
}
