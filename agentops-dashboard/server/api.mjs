import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { readEvalSuites } from './eval-suites.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const LOCAL_ROOT = path.resolve(__dirname, '..', '..')

/**
 * 解析运行数据根目录：优先使用显式环境变量 WORK_PI_ROOT；
 * 若当前目录位于 git worktree 且缺少未入库的运行库/实验记录，则自动回退到主工作区根目录。
 */
export function resolveDataRoot(localRoot, envRoot = process.env.WORK_PI_ROOT) {
  if (typeof envRoot === 'string' && envRoot.trim()) return path.resolve(envRoot.trim())
  const localDb = path.join(localRoot, '.pi-agent-joye', 'agent-workspace.db')
  const localRuns = path.join(localRoot, 'agent-workspace', 'eval', 'ops', 'runs')
  const hasLocalRuns = existsSync(localRuns) && (() => {
    try { return readdirSync(localRuns).some(name => name.startsWith('ops-')) } catch { return false }
  })()
  if (existsSync(localDb) || hasLocalRuns) return localRoot

  try {
    const dotGit = path.join(localRoot, '.git')
    if (existsSync(dotGit) && lstatSync(dotGit).isFile()) {
      const match = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, 'utf8'))
      if (match) {
        const gitDir = path.resolve(localRoot, match[1].trim())
        if (path.basename(path.dirname(gitDir)) === 'worktrees') {
          const mainRoot = path.resolve(gitDir, '..', '..', '..')
          if (existsSync(path.join(mainRoot, '.pi-agent-joye'))) return mainRoot
        }
      }
    }
  } catch { /* ignore */ }
  return localRoot
}

const WORK_PI_ROOT = resolveDataRoot(LOCAL_ROOT)
const AGENT_DIR = path.join(WORK_PI_ROOT, '.pi-agent-joye')
const WORKSPACE_DIR = existsSync(path.join(LOCAL_ROOT, 'agent-workspace', 'src', 'agentops.ts'))
  ? path.join(LOCAL_ROOT, 'agent-workspace')
  : path.join(WORK_PI_ROOT, 'agent-workspace')
const EVAL_DIR = path.join(WORK_PI_ROOT, 'agent-workspace', 'eval')
const DB_PATH = path.join(AGENT_DIR, 'agent-workspace.db')
const localTsx = path.join(WORKSPACE_DIR, 'node_modules', 'tsx', 'dist', 'cli.mjs')
const TSX_CLI = existsSync(localTsx)
  ? localTsx
  : path.join(WORK_PI_ROOT, 'agent-workspace', 'node_modules', 'tsx', 'dist', 'cli.mjs')

const sessionCache = new Map()
let candidatesCache = { at: 0, items: null }
let runningJob = null
let lastJob = null

function isLoopback(addr) {
  if (!addr) return false
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1'
}

function scrubSecrets(text) {
  if (typeof text !== 'string') return ''
  return text
    .replace(/\b\d{6,}:[A-Za-z0-9_-]{20,}/g, '<bot-token>')
    .replace(/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}/g, '<api-key>')
    .replace(/Bearer\s+\S+/gi, 'Bearer <token>')
}

function toShanghaiDate(isoOrMs) {
  const ms = typeof isoOrMs === 'number' ? isoOrMs : Date.parse(String(isoOrMs))
  if (!Number.isFinite(ms)) return null
  return new Date(ms + 8 * 3600_000).toISOString().slice(0, 10)
}

function formatNow() {
  const d = new Date(Date.now() + 8 * 3600_000)
  return d.toISOString().replace('T', ' ').slice(0, 19)
}

function readJsonSafe(file) {
  try {
    if (!existsSync(file)) return null
    return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
  } catch {
    return null
  }
}

function parsePiSessionFile(filePath) {
  let st
  try { st = statSync(filePath) } catch { return null }
  const cached = sessionCache.get(filePath)
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) return cached.data

  const byDay = {}
  const byModel = {}
  let turns = 0

  let content = ''
  try { content = readFileSync(filePath, 'utf8') } catch { return null }
  const fallbackDate = toShanghaiDate(st.mtimeMs) || '2026-01-01'

  for (const line of content.split(/\r?\n/)) {
    if (!line.trim()) continue
    let obj
    try { obj = JSON.parse(line) } catch { continue }
    const msg = obj?.message && typeof obj.message === 'object' ? obj.message : obj
    if (msg?.role !== 'assistant') continue
    const usage = msg.usage || obj.usage
    if (!usage || typeof usage !== 'object') continue

    const day = toShanghaiDate(obj.timestamp || msg.timestamp) || fallbackDate
    const input = Number(usage.input) || 0
    const output = Number(usage.output) || 0
    const cacheRead = Number(usage.cacheRead) || 0
    const cacheWrite = Number(usage.cacheWrite) || 0
    const reasoning = Number(usage.reasoning) || 0
    const tokens = Number(usage.totalTokens) || (input + output + cacheRead + cacheWrite + reasoning)

    const costObj = usage.cost && typeof usage.cost === 'object' ? usage.cost : {}
    const costIn = Number(costObj.input) || 0
    const costOut = Number(costObj.output) || 0
    const costCache = (Number(costObj.cacheRead) || 0) + (Number(costObj.cacheWrite) || 0)
    const cost = Number(costObj.total) || (costIn + costOut + costCache)

    turns++
    const dSlot = byDay[day] || (byDay[day] = {
      input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0,
      tokens: 0, cost: 0, costIn: 0, costOut: 0, costCache: 0, turns: 0,
    })
    dSlot.input += input
    dSlot.output += output
    dSlot.cacheRead += cacheRead
    dSlot.cacheWrite += cacheWrite
    dSlot.reasoning += reasoning
    dSlot.tokens += tokens
    dSlot.cost += cost
    dSlot.costIn += costIn
    dSlot.costOut += costOut
    dSlot.costCache += costCache
    dSlot.turns += 1

    const modelName = typeof msg.model === 'string' && msg.model
      ? (msg.provider && !msg.model.startsWith(msg.provider + '/') ? `${msg.provider}/${msg.model}` : msg.model)
      : 'unknown'
    const mSlot = byModel[modelName] || (byModel[modelName] = {
      tokens: 0, cost: 0, calls: 0, cacheRead: 0, input: 0,
    })
    mSlot.tokens += tokens
    mSlot.cost += cost
    mSlot.calls += 1
    mSlot.cacheRead += cacheRead
    mSlot.input += input
  }

  const data = { turns, byDay, byModel }
  sessionCache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, data })
  return data
}

function parseClaudeSessionFile(filePath) {
  let st
  try { st = statSync(filePath) } catch { return null }
  const key = `claude:${filePath}`
  const cached = sessionCache.get(key)
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) return cached.data

  const byDay = {}
  const byModel = {}
  let turns = 0
  let content = ''
  try { content = readFileSync(filePath, 'utf8') } catch { return null }
  const fallbackDate = toShanghaiDate(st.mtimeMs) || '2026-01-01'

  for (const line of content.split(/\r?\n/)) {
    if (!line.trim()) continue
    let obj
    try { obj = JSON.parse(line) } catch { continue }
    const msg = obj?.message && typeof obj.message === 'object' ? obj.message : null
    const usage = msg?.usage
    if (!usage || typeof usage !== 'object') continue
    const input = Number(usage.input_tokens) || 0
    const output = Number(usage.output_tokens) || 0
    const cacheRead = Number(usage.cache_read_input_tokens) || 0
    const cacheWrite = Number(usage.cache_creation_input_tokens) || 0
    const tokens = input + output + cacheRead + cacheWrite
    if (tokens <= 0) continue

    const day = toShanghaiDate(obj.timestamp) || fallbackDate
    turns++
    const dSlot = byDay[day] || (byDay[day] = {
      input: 0, output: 0, cacheRead: 0, cacheWrite: 0, tokens: 0, turns: 0,
    })
    dSlot.input += input
    dSlot.output += output
    dSlot.cacheRead += cacheRead
    dSlot.cacheWrite += cacheWrite
    dSlot.tokens += tokens
    dSlot.turns += 1

    const modelName = typeof msg.model === 'string' && msg.model ? msg.model : 'claude'
    const mSlot = byModel[modelName] || (byModel[modelName] = {
      tokens: 0, calls: 0, cacheRead: 0, input: 0,
    })
    mSlot.tokens += tokens
    mSlot.calls += 1
    mSlot.cacheRead += cacheRead
    mSlot.input += input
  }

  const data = { turns, byDay, byModel }
  sessionCache.set(key, { mtimeMs: st.mtimeMs, size: st.size, data })
  return data
}

function collectJsonlFiles(dir, maxDepth = 3) {
  const out = []
  if (!existsSync(dir) || maxDepth < 0) return out
  let entries = []
  try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return out }
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (/Temp|preflight|worktrees|runner-auto-test|\.e2e-|tmp-/i.test(entry.name)) continue
      out.push(...collectJsonlFiles(full, maxDepth - 1))
    } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
      out.push(full)
    }
  }
  return out
}

function buildUsageDashboard() {
  const piFiles = collectJsonlFiles(path.join(AGENT_DIR, 'sessions'), 2)
  const daily = {}
  const models = {}
  const piTotals = {
    tokens: 0, cost: 0, turns: 0, sessions: 0,
    input: 0, output: 0, cacheRead: 0, reasoning: 0,
    costIn: 0, costOut: 0, costCache: 0, cacheRate: 0,
  }

  for (const file of piFiles) {
    const parsed = parsePiSessionFile(file)
    if (!parsed || parsed.turns === 0) continue
    piTotals.sessions++
    piTotals.turns += parsed.turns
    for (const [day, d] of Object.entries(parsed.byDay)) {
      const slot = daily[day] || (daily[day] = {
        input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0,
        tokens: 0, cost: 0, costIn: 0, costOut: 0, costCache: 0, turns: 0, cacheRate: 0,
      })
      for (const k of ['input', 'output', 'cacheRead', 'cacheWrite', 'reasoning', 'tokens', 'cost', 'costIn', 'costOut', 'costCache', 'turns']) {
        slot[k] += d[k]
      }
      piTotals.input += d.input
      piTotals.output += d.output
      piTotals.cacheRead += d.cacheRead
      piTotals.reasoning += d.reasoning
      piTotals.tokens += d.tokens
      piTotals.cost += d.cost
      piTotals.costIn += d.costIn
      piTotals.costOut += d.costOut
      piTotals.costCache += d.costCache
    }
    for (const [mName, m] of Object.entries(parsed.byModel)) {
      const slot = models[mName] || (models[mName] = {
        tokens: 0, cost: 0, calls: 0, cacheRead: 0, input: 0, cacheRate: 0,
      })
      slot.tokens += m.tokens
      slot.cost += m.cost
      slot.calls += m.calls
      slot.cacheRead += m.cacheRead
      slot.input += m.input
    }
  }

  for (const d of Object.values(daily)) {
    const denom = d.input + d.cacheRead
    d.cacheRate = denom > 0 ? +((d.cacheRead / denom) * 100).toFixed(2) : 0
  }
  for (const m of Object.values(models)) {
    const denom = m.input + m.cacheRead
    m.cacheRate = denom > 0 ? +((m.cacheRead / denom) * 100).toFixed(2) : 0
  }
  const totalDenom = piTotals.input + piTotals.cacheRead
  piTotals.cacheRate = totalDenom > 0 ? +((piTotals.cacheRead / totalDenom) * 100).toFixed(2) : 0

  // Claude Code 本地会话（若存在）
  const claudeDir = path.join(os.homedir(), '.claude', 'projects')
  const claudeFiles = collectJsonlFiles(claudeDir, 3)
  const claudeDaily = {}
  const claudeModels = {}
  const claudeTotals = {
    tokens: 0, turns: 0, sessions: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheRate: 0,
  }
  for (const file of claudeFiles) {
    const parsed = parseClaudeSessionFile(file)
    if (!parsed || parsed.turns === 0) continue
    claudeTotals.sessions++
    claudeTotals.turns += parsed.turns
    for (const [day, d] of Object.entries(parsed.byDay)) {
      const slot = claudeDaily[day] || (claudeDaily[day] = {
        input: 0, output: 0, cacheRead: 0, cacheWrite: 0, tokens: 0, turns: 0, cacheRate: 0,
      })
      for (const k of ['input', 'output', 'cacheRead', 'cacheWrite', 'tokens', 'turns']) slot[k] += d[k]
      claudeTotals.input += d.input
      claudeTotals.output += d.output
      claudeTotals.cacheRead += d.cacheRead
      claudeTotals.cacheWrite += d.cacheWrite
      claudeTotals.tokens += d.tokens
    }
    for (const [mName, m] of Object.entries(parsed.byModel)) {
      const slot = claudeModels[mName] || (claudeModels[mName] = { tokens: 0, calls: 0, cacheRead: 0, input: 0, cacheRate: 0 })
      slot.tokens += m.tokens
      slot.calls += m.calls
      slot.cacheRead += m.cacheRead
      slot.input += m.input
    }
  }
  for (const d of Object.values(claudeDaily)) {
    const denom = d.input + d.cacheRead
    d.cacheRate = denom > 0 ? +((d.cacheRead / denom) * 100).toFixed(2) : 0
  }
  for (const m of Object.values(claudeModels)) {
    const denom = m.input + m.cacheRead
    m.cacheRate = denom > 0 ? +((m.cacheRead / denom) * 100).toFixed(2) : 0
  }
  const cDenom = claudeTotals.input + claudeTotals.cacheRead
  claudeTotals.cacheRate = cDenom > 0 ? +((claudeTotals.cacheRead / cDenom) * 100).toFixed(2) : 0

  // memory.md 与 mem0
  const memoryMdFile = path.join(AGENT_DIR, 'memory.md')
  let memoryLines = 0, memoryChars = 0
  if (existsSync(memoryMdFile)) {
    const mdText = readFileSync(memoryMdFile, 'utf8')
    memoryChars = mdText.length
    memoryLines = mdText.split(/\r?\n/).length
  }

  let mem0Entries = 0
  const mem0Ops = {}
  const qdrantSqlite = path.join(AGENT_DIR, 'mem0-data', 'qdrant', 'collection', 'mem0_qwe', 'storage.sqlite')
  if (existsSync(qdrantSqlite)) {
    try {
      const qdb = new DatabaseSync(qdrantSqlite, { readOnly: true, allowExtension: false })
      try {
        qdb.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF')
        const rows = qdb.prepare('SELECT point FROM points').all()
        mem0Entries = rows.length
        for (const row of rows) {
          if (!row.point) continue
          const str = Buffer.from(row.point).toString('utf8')
          const m = str.match(/\b(202\d-\d{2}-\d{2})T\d{2}:\d{2}/)
          if (m) mem0Ops[m[1]] = (mem0Ops[m[1]] || 0) + 1
        }
      } finally {
        qdb.close()
      }
    } catch { /* ignore locked or unreadable */ }
  }

  // recaps
  const recaps = []
  const recapsDir = path.join(AGENT_DIR, 'recaps')
  if (existsSync(recapsDir)) {
    const files = readdirSync(recapsDir).filter(f => /^\d{4}-\d{2}-\d{2}\.md$/.test(f)).sort().reverse().slice(0, 20)
    for (const f of files) {
      const date = f.slice(0, 10)
      const lines = readFileSync(path.join(recapsDir, f), 'utf8').split(/\r?\n/).map(s => s.trim()).filter(Boolean)
      for (const line of lines.reverse()) {
        recaps.push({ date, text: scrubSecrets(line.replace(/^-\s+/, '')) })
      }
    }
  }

  // 从 delivery_runs 统计 Worker 执行调用概览填充 herdr 卡片
  const herdrDaily = {}
  const herdrBots = {}
  let herdrCalls = 0, herdrErrors = 0, herdrSessions = 0
  if (existsSync(DB_PATH)) {
    try {
      const db = new DatabaseSync(DB_PATH, { readOnly: true, allowExtension: false })
      try {
        db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF')
        const runs = db.prepare('SELECT status, agent, started_at FROM delivery_runs').all()
        herdrSessions = runs.length
        for (const r of runs) {
          herdrCalls++
          const isErr = r.status === 'failed' || r.status === 'interrupted' || r.status === 'blocked'
          if (isErr) herdrErrors++
          const day = typeof r.started_at === 'string' ? r.started_at.slice(0, 10) : null
          if (day && /^\d{4}-\d{2}-\d{2}$/.test(day)) {
            const hd = herdrDaily[day] || (herdrDaily[day] = { calls: 0, cost: 0, errors: 0, duration_ms: 0 })
            hd.calls++
            if (isErr) hd.errors++
          }
          const bot = typeof r.agent === 'string' && r.agent ? r.agent.slice(0, 28) : 'pi-worker'
          const hb = herdrBots[bot] || (herdrBots[bot] = { calls: 0, cost: 0, errors: 0 })
          hb.calls++
          if (isErr) hb.errors++
        }
      } finally {
        db.close()
      }
    } catch { /* ignore */ }
  }

  return {
    generatedAt: formatNow(),
    totals: {
      pi: piTotals,
      claude: claudeTotals,
      mem0: { entries: mem0Entries },
      memoryMd: { lines: memoryLines, chars: memoryChars },
      herdr: {
        calls: herdrCalls,
        cost: 0,
        errors: herdrErrors,
        sessions: herdrSessions,
        teamRuns: 0,
        teamActive: 0,
        avgDurationSec: 0,
        errorRate: herdrCalls > 0 ? +((herdrErrors / herdrCalls) * 100).toFixed(2) : 0,
      },
    },
    daily,
    claudeDaily,
    models,
    claudeModels,
    recaps: recaps.slice(0, 60),
    mem0Ops,
    herdrDaily,
    herdrBots,
  }
}

const GOAL_STAGE_LABELS = {
  delivered: '已送达',
  accepted: '已验收·待送达',
  verifying: '主验收中',
  executed: '已执行·待验收',
  running: '执行中',
  planning: '待开始',
  rework: '待返工',
  needs_reconciliation: '待人工对账',
  blocked: '已阻塞·需接管',
  interrupted: '运行中断',
  failed: '失败',
  cancelled: '已取消',
  cancelling: '取消中',
  abandoned: '已放弃',
}

const BOTTLENECK_META = {
  'review-claimed-pending-submit': { label: '主验收已认领·待提交结论', severity: 'warn' },
  'awaiting-review-claim': { label: '执行已完成·等待主验收领取', severity: 'warn' },
  'accepted-awaiting-delivery': { label: '验收已通过·尚未发起投递', severity: 'warn' },
  'delivery-receipt-unknown': { label: '投递回执未知·严禁盲目重发', severity: 'critical' },
  'delivery-rejected': { label: '投递被拒收·需核查补发', severity: 'critical' },
  'reconcile-unsettled-run': { label: '启动或退出收据缺失·待对账', severity: 'critical' },
  'reconcile-worker-declined': { label: '执行者拒绝任务·待核查', severity: 'warn' },
  'infrastructure-interrupted': { label: '基础设施中断·不计业务返工', severity: 'warn' },
  'protocol-contract-failed': { label: '产物契约未满足·待返工或核查', severity: 'warn' },
  'blocked-needs-human': { label: '达到返工上限或阻塞·需人工决定', severity: 'critical' },
  'executing': { label: '正在执行中', severity: 'info' },
  'not-started': { label: '仅登记·尚未启动运行', severity: 'info' },
  'stage-inconsistent': { label: '阶段状态不一致·需核查', severity: 'critical' },
}

function diagnoseGoalRow(goal, run, outboxRows, eventRows) {
  const goalStage = goal.status || 'unrecognized'
  const runStage = run?.status || 'pending'
  let deliveryAttempts = 0
  let deliveryLatest = 'none'
  for (const row of outboxRows) {
    if (row.kind !== 'delivery') continue
    deliveryAttempts++
    let st = ['success', 'unknown', 'failed', 'other'].includes(row.state) ? row.state : null
    if (!st && typeof row.receipt === 'string' && row.receipt) {
      try {
        const rec = JSON.parse(row.receipt)
        const mid = rec?.message_id ?? rec?.messageId
        if (typeof mid === 'number' && mid > 0) st = 'success'
        else if (rec?.error) st = 'failed'
      } catch { /* ignore */ }
    }
    deliveryLatest = st || 'other'
  }
  let reviewClaimed = 0
  for (const ev of eventRows) {
    if (ev.type === 'main_review_claimed') reviewClaimed++
  }

  let runnerFailure = null
  let toolsSummary = null
  if (run?.id) {
    const coderDir = path.join(AGENT_DIR, 'delivery-goals', goal.id, run.id, 'coder')
    const resultJson = readJsonSafe(path.join(coderDir, 'result.json'))
    if (resultJson && resultJson.taskId === goal.id && resultJson.runId === run.id) {
      const cat = resultJson.failure?.category || (resultJson.reason === 'goal_complete' ? 'none' : 'unknown')
      const kind = resultJson.failure?.kind || resultJson.reason || 'unknown'
      if (cat !== 'none') runnerFailure = `${cat}/${kind}`
    }
    const sessionsDir = path.join(coderDir, 'sessions')
    if (existsSync(sessionsDir)) {
      try {
        const files = readdirSync(sessionsDir).filter(f => f.endsWith('.jsonl'))
        let calls = 0, errors = 0
        for (const f of files) {
          const lines = readFileSync(path.join(sessionsDir, f), 'utf8').split(/\r?\n/)
          for (const l of lines) {
            if (!l.trim()) continue
            const rec = JSON.parse(l)
            const msg = rec?.message || rec
            if (msg?.role === 'toolResult' || msg?.role === 'tool_result') {
              if (msg.isError === true || msg.is_error === true) errors++
            } else if (Array.isArray(msg?.content)) {
              for (const b of msg.content) {
                if (b?.type === 'toolCall' || b?.type === 'tool_call') calls++
                if ((b?.type === 'toolResult' || b?.type === 'tool_result') && (b.isError || b.is_error)) errors++
              }
            }
          }
        }
        if (files.length) toolsSummary = { calls, errors }
      } catch { /* ignore */ }
    }
  }

  let bottleneck = 'stage-inconsistent'
  if (deliveryLatest === 'unknown') bottleneck = 'delivery-receipt-unknown'
  else if (goalStage === 'accepted' && deliveryLatest === 'failed') bottleneck = 'delivery-rejected'
  else if (goalStage === 'accepted') bottleneck = 'accepted-awaiting-delivery'
  else if (runnerFailure?.endsWith('/worker_declined')) bottleneck = 'reconcile-worker-declined'
  else if (runnerFailure?.startsWith('infrastructure/') || runStage === 'interrupted') bottleneck = 'infrastructure-interrupted'
  else if (runnerFailure?.startsWith('protocol/')) bottleneck = 'protocol-contract-failed'
  else if (goalStage === 'needs_reconciliation') bottleneck = 'reconcile-unsettled-run'
  else if (goalStage === 'blocked' || runStage === 'blocked') bottleneck = 'blocked-needs-human'
  else if (!run || runStage === 'pending' || goalStage === 'planning') bottleneck = 'not-started'
  else if (goalStage === 'running' || runStage === 'running') bottleneck = 'executing'
  else if (goalStage === 'verifying' || goalStage === 'executed') {
    bottleneck = reviewClaimed > 0 ? 'review-claimed-pending-submit' : 'awaiting-review-claim'
  }

  const meta = BOTTLENECK_META[bottleneck] || { label: bottleneck, severity: 'warn' }
  const incidentKey = `${goal.id}\u0000${run?.id ?? ''}`
  const incidentFile = path.join(EVAL_DIR, 'incidents', `${createHash('sha256').update(incidentKey).digest('hex')}.json`)

  return {
    goalId: goal.id,
    goalIdShort: String(goal.id).slice(0, 8),
    title: scrubSecrets(String(goal.title || goal.instruction || '未命名目标')).slice(0, 64),
    goalStage,
    runStage,
    updatedAt: String(goal.updated_at || ''),
    bottleneck,
    bottleneckLabel: meta.label,
    severity: meta.severity,
    deliveryLatest,
    deliveryAttempts,
    eventsTotal: eventRows.length,
    toolsSummary,
    runnerFailure,
    recordedAsIncident: existsSync(incidentFile),
  }
}

function runAgentOpsCli(args, timeoutMs = 30_000) {
  return new Promise((resolvePromise, rejectPromise) => {
    const env = { ...process.env, NO_PROXY: '127.0.0.1,localhost', PI_AGENTOPS_EVAL_DIR: EVAL_DIR }
    const child = spawn(process.execPath, [TSX_CLI, path.join(WORKSPACE_DIR, 'src', 'agentops.ts'), ...args], {
      cwd: WORKSPACE_DIR,
      env,
      windowsHide: true,
    })
    let stdout = '', stderr = ''
    const timer = setTimeout(() => {
      child.kill()
      rejectPromise(new Error('命令执行超时'))
    }, timeoutMs)
    child.stdout.setEncoding('utf8').on('data', c => { stdout += c })
    child.stderr.setEncoding('utf8').on('data', c => { stderr += c })
    child.once('error', err => { clearTimeout(timer); rejectPromise(err) })
    child.once('close', code => {
      clearTimeout(timer)
      if (code !== 0) rejectPromise(new Error((stderr || stdout || `退出码 ${code}`).trim()))
      else resolvePromise({ stdout: stdout.trim(), stderr: stderr.trim() })
    })
  })
}

async function getCandidatesFresh(force = false) {
  if (!force && candidatesCache.items && Date.now() - candidatesCache.at < 8_000) {
    return candidatesCache.items
  }
  const sourceLabels = {
    'workbench-eval': '实操评测失败',
    'eval-assertion': '固定题硬断言失败',
    'manual-fail': '人工复核未过',
    'field-incident': '线上现场取证',
    'online-observation': '线上状态采样',
    'scenario': '预注册场景',
  }
  try {
    const { stdout } = await runAgentOpsCli(['candidates'], 15_000)
    const raw = JSON.parse(stdout)
    const items = Array.isArray(raw) ? raw.map(c => ({
      caseId: String(c.caseId),
      source: String(c.source),
      sourceLabel: sourceLabels[c.source] || String(c.source),
      track: String(c.caseId).startsWith('workbench/') ? 'workbench'
        : String(c.caseId).startsWith('memory-policy/') ? 'memory'
          : String(c.caseId).startsWith('content-preview/') ? 'content' : 'delivery',
      reason: String(c.reason),
      count: Number(c.count) || 1,
    })) : []
    candidatesCache = { at: Date.now(), items }
    return items
  } catch {
    return candidatesCache.items || []
  }
}

function findHistoricalWorkbenchFailure(caseId) {
  if (!caseId || !caseId.startsWith('workbench/')) return null
  const id = caseId.slice('workbench/'.length)
  const wbDir = path.join(EVAL_DIR, 'workbench-runs')
  if (!existsSync(wbDir)) return null
  let dirs = []
  try {
    dirs = readdirSync(wbDir, { withFileTypes: true })
      .filter(e => e.isDirectory() && !e.name.startsWith('.') && !e.name.startsWith('harness-'))
      .map(e => e.name).sort().reverse()
  } catch { return null }

  for (const name of dirs.slice(0, 25)) {
    for (const attempt of [3, 2, 1]) {
      const rec = readJsonSafe(path.join(wbDir, name, `${attempt}-${id}.json`))
      if (!rec || rec.id !== id || rec.status !== 'fail' || !rec.evidence) continue
      const checks = Array.isArray(rec.grade?.checks) ? rec.grade.checks.filter(c => !c.passed).map(c => c.label) : []
      if (!checks.length) continue
      const ev = rec.evidence
      const trace = Array.isArray(ev.trace) ? ev.trace.slice(0, 6).map(t => {
        const errPart = t.error && t.output ? `: ${scrubSecrets(String(t.output)).slice(0, 70)}` : ''
        return `${t.name}${t.error ? `[报错${errPart}]` : ''}`
      }) : []
      return {
        runDirName: name,
        startedAt: String(rec.startedAt || ''),
        failedChecks: checks,
        actions: trace,
        uploadsCount: Array.isArray(ev.uploads) ? ev.uploads.length : 0,
        answerPreview: scrubSecrets(String(ev.answer || '')).slice(0, 320),
      }
    }
  }
  return null
}

export function computeAutoVerdict(state, stop, plan, guard, arms, comparisons) {
  const incomplete = { level: 'incomplete', title: '实验证据不完整', detail: stop || '缺少完整的原方案与候选方案对照。' }
  if (state !== 'awaiting_review' || !plan) return incomplete

  const rounds = [...new Set(arms.map(arm => arm.round))]
  const pairs = [plan.caseId, ...(guard ? [guard] : [])].flatMap(id => rounds.map(round => ({
    id, round,
    control: arms.find(arm => arm.caseId === id && arm.round === round && arm.arm === 'control'),
    trial: arms.find(arm => arm.caseId === id && arm.round === round && arm.arm === 'trial'),
  })))
  if (!pairs.length || pairs.some(pair => !pair.control || !pair.trial)) return incomplete

  const regression = pairs.find(pair => pair.control.hardPass && !pair.trial.hardPass)
  if (regression) {
    return {
      level: 'regression', title: '出现规则退步',
      detail: `${regression.id === plan.caseId ? '目标题' : '交叉题'}第 ${regression.round} 轮由通过变为失败：${regression.trial.failedChecks.join('；') || '硬规则未通过'}。`,
    }
  }
  const remainingFailure = pairs.find(pair => !pair.trial.hardPass)
  if (remainingFailure) {
    return {
      level: 'neutral', title: '候选方案仍有未通过项',
      detail: `${remainingFailure.id === plan.caseId ? '目标题' : '交叉题'}第 ${remainingFailure.round} 轮：${remainingFailure.trial.failedChecks.join('；') || '硬规则未通过'}。`,
    }
  }
  const improved = pairs.filter(pair => pair.id === plan.caseId && !pair.control.hardPass).length
  if (improved) {
    return {
      level: 'gain', title: '目标题规则通过数提升',
      detail: `目标题有 ${improved}/${rounds.length} 轮由失败变为通过。${guard ? '交叉题候选方案均通过。' : ''}`,
    }
  }
  const judges = comparisons.filter(comparison => comparison.caseId === plan.caseId)
  if (judges.some(judge => judge.winner === 'trial') && judges.every(judge => judge.winner !== 'control')) {
    return { level: 'neutral', title: '盲评偏向候选方案', detail: '目标题两组规则均通过，措辞差异可在对照中复查。' }
  }
  return { level: 'neutral', title: '目标题两组均通过', detail: '本次对照未观察到目标题的规则得分提升。' }
}

function readExperimentsList() {
  const runsDir = path.join(EVAL_DIR, 'ops', 'runs')
  if (!existsSync(runsDir)) return []
  const items = []
  for (const name of readdirSync(runsDir)) {
    if (!/^ops-[a-zA-Z0-9-]{8,90}$/.test(name)) continue
    const dir = path.join(runsDir, name)
    let st
    try { st = lstatSync(dir) } catch { continue }
    if (!st.isDirectory() || st.isSymbolicLink()) continue

    const exp = readJsonSafe(path.join(dir, 'experiment.json'))
    const budget = readJsonSafe(path.join(dir, 'budget.json'))
    const diagCtx = readJsonSafe(path.join(dir, 'diagnosis-context.json'))
    const decision = readJsonSafe(path.join(dir, 'decision.json'))
    const hasPrototype = existsSync(path.join(dir, 'preview.html'))
    if (!exp) {
      items.push({
        id: name, state: 'interrupted', startedAt: new Date(st.mtimeMs).toISOString(),
        model: '-', judgeModel: '-', calls: 0, maxCalls: 0, seconds: 0, maxTurns: null,
        recentFailure: null,
        autoVerdict: { level: 'incomplete', title: '实验中断', detail: '缺少完整实验记录。' },
        arms: [], comparisons: [], decision: null, hasPrototype: false,
      })
      continue
    }

    const arms = Array.isArray(exp.arms) ? exp.arms.map(a => {
      const trace = readJsonSafe(path.join(dir, `calls/${a.call}/trace.json`))
      let answer = ''
      try { answer = readFileSync(path.join(dir, a.answer), 'utf8') } catch { /* ignore */ }
      const assertions = Array.isArray(a.grade?.assertions) ? a.grade.assertions : []
      return {
        caseId: a.caseId,
        round: a.round,
        arm: a.arm,
        call: a.call,
        hardPass: Boolean(a.grade?.hardPass),
        failedChecks: assertions.filter(x => x.status === 'fail').map(x => x.id),
        toolsUsed: Array.isArray(trace?.toolsUsed) ? trace.toolsUsed : [],
        answer: scrubSecrets(answer).replace(/[A-Za-z]:\\\\[^\s"'`]+/g, '<local-path>'),
      }
    }) : []

    const comparisons = Array.isArray(exp.comparisons) ? exp.comparisons.map(c => {
      const choice = c.opinion?.choice
      const winner = choice === 'A' ? c.order?.[0] : choice === 'B' ? c.order?.[1] : (choice || 'uncertain')
      return {
        caseId: c.caseId,
        round: c.round,
        winner,
        reason: String(c.opinion?.reason || ''),
      }
    }) : []

    const recentFailure = diagCtx?.recentFailure || findHistoricalWorkbenchFailure(exp.plan?.caseId)
    const state = exp.state || 'incomplete'
    const autoVerdict = computeAutoVerdict(state, exp.stop, exp.plan, exp.guard, arms, comparisons)

    items.push({
      id: exp.id || name,
      state,
      startedAt: exp.startedAt || new Date(st.mtimeMs).toISOString(),
      model: exp.model || '-',
      judgeModel: exp.judgeModel || '-',
      calls: Number(exp.calls) || 0,
      maxCalls: Number(exp.maxCalls) || 0,
      seconds: Number(exp.seconds || budget?.seconds) || 180,
      maxTurns: typeof budget?.maxTurns === 'number' ? budget.maxTurns : null,
      stop: exp.stop,
      plan: exp.plan,
      recentFailure,
      autoVerdict,
      guard: exp.guard,
      arms,
      comparisons,
      decision: decision ? { verdict: decision.verdict, note: decision.note, at: decision.at } : null,
      hasPrototype,
    })
  }
  return items.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))
}

async function buildOpsSnapshot(forceCandidates = false) {
  const settings = readJsonSafe(path.join(AGENT_DIR, 'settings.json')) || {}
  const defaultModel = settings.defaultProvider && settings.defaultModel
    ? `${settings.defaultProvider}/${settings.defaultModel}`
    : 'magpie/workbuddy/deepseek-v4.1-flash'

  const goalStatusCounts = []
  let totalGoals = 0
  let deliveredGoals = 0
  const attentionGoals = []

  if (existsSync(DB_PATH)) {
    try {
      const db = new DatabaseSync(DB_PATH, { readOnly: true, allowExtension: false })
      try {
        db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF')
        const groups = db.prepare('SELECT status, count(*) as c FROM delivery_goals GROUP BY status ORDER BY c DESC').all()
        for (const g of groups) {
          const count = Number(g.c) || 0
          const st = String(g.status || 'unknown')
          totalGoals += count
          if (st === 'delivered') deliveredGoals += count
          goalStatusCounts.push({ status: st, label: GOAL_STAGE_LABELS[st] || st, count })
        }

        const attentionRows = db.prepare(`
          SELECT id, title, instruction, active_run_id, status, updated_at
          FROM delivery_goals
          WHERE status NOT IN ('delivered', 'cancelled', 'abandoned')
          ORDER BY CASE status
            WHEN 'verifying' THEN 1
            WHEN 'executed' THEN 2
            WHEN 'accepted' THEN 3
            WHEN 'needs_reconciliation' THEN 4
            WHEN 'rework' THEN 5
            WHEN 'running' THEN 6
            WHEN 'blocked' THEN 7
            ELSE 8
          END, updated_at DESC
          LIMIT 20
        `).all()

        for (const goal of attentionRows) {
          const run = goal.active_run_id
            ? db.prepare('SELECT id, status FROM delivery_runs WHERE id=? AND goal_id=?').get(goal.active_run_id, goal.id)
            : null
          const outbox = run
            ? db.prepare('SELECT kind, state, receipt FROM goal_outbox WHERE goal_id=? AND run_id=? ORDER BY rowid').all(goal.id, run.id)
            : []
          const events = run
            ? db.prepare('SELECT type FROM delivery_events WHERE goal_id=? AND run_id=?').all(goal.id, run.id)
            : []
          attentionGoals.push(diagnoseGoalRow(goal, run, outbox, events))
        }
      } finally {
        db.close()
      }
    } catch { /* ignore */ }
  }

  const candidates = await getCandidatesFresh(forceCandidates)
  const experiments = readExperimentsList()
  const { baselinePassed, baselineTotal, baselineAcceptedAt, suites } = readEvalSuites(EVAL_DIR)

  return {
    defaultModel,
    goalStatusCounts,
    totalGoals,
    deliveredGoals,
    attentionGoals,
    evalTotalCases: suites.reduce((total, suite) => total + suite.totalCases, 0),
    baselinePassed,
    baselineTotal,
    baselineAcceptedAt,
    suites,
    candidates,
    experiments,
    runningJob,
    lastJob,
  }
}

function readBodyJson(req) {
  return new Promise((resolvePromise, rejectPromise) => {
    let raw = ''
    req.setEncoding('utf8')
    req.on('data', chunk => {
      raw += chunk
      if (raw.length > 64_000) rejectPromise(new Error('请求体过大'))
    })
    req.on('end', () => {
      if (!raw.trim()) return resolvePromise({})
      try { resolvePromise(JSON.parse(raw)) } catch { rejectPromise(new Error('无效 JSON 请求')) }
    })
    req.on('error', rejectPromise)
  })
}

function sendJson(res, status, payload) {
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Cache-Control', 'no-store')
  res.end(JSON.stringify(payload))
}

export function createAgentOpsMiddleware() {
  return async function agentOpsMiddleware(req, res, next) {
    const urlObj = new URL(req.url || '/', 'http://127.0.0.1')
    if (!urlObj.pathname.startsWith('/api/')) return next()

    if (!isLoopback(req.socket?.remoteAddress)) {
      return sendJson(res, 403, { error: 'AgentOps 控制台接口仅允许本机回环地址访问' })
    }

    try {
      if (req.method === 'GET' && urlObj.pathname === '/api/state') {
        const force = urlObj.searchParams.get('refresh') === '1'
        const [usage, ops] = await Promise.all([
          Promise.resolve(buildUsageDashboard()),
          buildOpsSnapshot(force),
        ])
        return sendJson(res, 200, { usage, ops })
      }

      if (req.method === 'GET' && urlObj.pathname.startsWith('/api/prototype/')) {
        const id = decodeURIComponent(urlObj.pathname.slice('/api/prototype/'.length))
        if (!/^ops-[a-zA-Z0-9-]{8,90}$/.test(id)) return sendJson(res, 400, { error: '无效实验 ID' })
        const htmlPath = path.join(EVAL_DIR, 'ops', 'runs', id, 'preview.html')
        if (!existsSync(htmlPath)) return sendJson(res, 404, { error: '该实验未生成原型预览页' })
        res.statusCode = 200
        res.setHeader('Content-Type', 'text/html; charset=utf-8')
        return res.end(readFileSync(htmlPath, 'utf8'))
      }

      if (req.method !== 'POST') return sendJson(res, 405, { error: '不支持的请求方法' })
      if (req.headers['x-agentops-local'] !== '1') {
        return sendJson(res, 403, { error: '缺少本机安全请求头' })
      }

      const body = await readBodyJson(req)

      if (urlObj.pathname === '/api/actions/sample') {
        if (!existsSync(DB_PATH)) return sendJson(res, 400, { error: '未找到本地任务数据库' })
        const { stdout } = await runAgentOpsCli(['sample', '--db', DB_PATH], 20_000)
        candidatesCache.at = 0
        const parsed = JSON.parse(stdout)
        return sendJson(res, 200, { ok: true, sampled: parsed.sampled ?? 0 })
      }

      if (urlObj.pathname === '/api/actions/record-incident') {
        const goalId = String(body.goalId || '').trim()
        if (!goalId || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(goalId)) {
          return sendJson(res, 400, { error: '目标 ID 无效' })
        }
        const { stdout } = await runAgentOpsCli(['inspect', '--db', DB_PATH, '--goal', goalId, '--record'], 20_000)
        candidatesCache.at = 0
        return sendJson(res, 200, { ok: true, report: JSON.parse(stdout) })
      }

      if (urlObj.pathname === '/api/actions/replay') {
        const id = String(body.id || '').trim()
        if (!/^ops-[a-zA-Z0-9-]{8,90}$/.test(id)) return sendJson(res, 400, { error: '实验 ID 无效' })
        const { stdout } = await runAgentOpsCli(['replay', id], 20_000)
        return sendJson(res, 200, { ok: true, result: JSON.parse(stdout) })
      }

      if (urlObj.pathname === '/api/actions/review') {
        const id = String(body.id || '').trim()
        const verdict = String(body.verdict || '').trim()
        const note = String(body.note || '').trim()
        if (!/^ops-[a-zA-Z0-9-]{8,90}$/.test(id)) return sendJson(res, 400, { error: '实验 ID 无效' })
        if (verdict !== 'accept' && verdict !== 'reject') return sendJson(res, 400, { error: '决定只能是 accept 或 reject' })
        if (!note || note.length > 500) return sendJson(res, 400, { error: '请填写简短审批理由（1-500 字）' })
        await runAgentOpsCli(['review', id, verdict, '--note', note], 20_000)
        return sendJson(res, 200, { ok: true })
      }

      if (urlObj.pathname === '/api/actions/explore') {
        if (runningJob) {
          return sendJson(res, 409, { error: `当前已有实验正在运行（${runningJob.caseId || runningJob.track}），请等它完成后再启动` })
        }
        const track = ['workbench', 'delivery', 'memory', 'content'].includes(body.track) ? body.track : 'workbench'
        const caseId = typeof body.caseId === 'string' && body.caseId.trim() ? body.caseId.trim() : null
        if (caseId && !/^[a-zA-Z0-9/_-]{2,80}$/.test(caseId)) return sendJson(res, 400, { error: '题号格式无效' })
        const settings = readJsonSafe(path.join(AGENT_DIR, 'settings.json')) || {}
        const fallbackModel = settings.defaultProvider && settings.defaultModel
          ? `${settings.defaultProvider}/${settings.defaultModel}`
          : 'magpie/workbuddy/deepseek-v4.1-flash'
        const model = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : fallbackModel
        if (!/^[a-zA-Z0-9][a-zA-Z0-9._:+/-]{0,199}$/.test(model)) return sendJson(res, 400, { error: '模型标识无效' })

        const jobId = randomUUID()
        runningJob = { id: jobId, kind: 'explore', track, caseId, model, startedAt: new Date().toISOString() }
        const cliArgs = ['explore', '--track', track, '--model', model, ...(caseId ? ['--case', caseId] : [])]

        runAgentOpsCli(cliArgs, 320_000)
          .then(({ stdout }) => {
            const firstLine = stdout.split(/\r?\n/)[0] || '实验已完成'
            lastJob = { id: jobId, ok: true, summary: firstLine, finishedAt: new Date().toISOString() }
          })
          .catch(err => {
            lastJob = { id: jobId, ok: false, summary: err instanceof Error ? err.message : String(err), finishedAt: new Date().toISOString() }
          })
          .finally(() => {
            if (runningJob?.id === jobId) runningJob = null
            candidatesCache.at = 0
          })

        return sendJson(res, 202, { ok: true, job: runningJob })
      }

      return sendJson(res, 404, { error: '未知接口路径' })
    } catch (err) {
      return sendJson(res, 500, { error: err instanceof Error ? err.message : '服务处理失败' })
    }
  }
}
