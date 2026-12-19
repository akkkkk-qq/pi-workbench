import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/**
 * 按单个交付目标与当前 run 做只读取证：交付阶段、投递回执、脚本事件、Runner 失败分类，
 * 以及本轮绑定的 worker 会话轨迹。返回结果只含封闭枚举、安全工具名计数和布尔值，
 * 不含自由文本、业务身份、路径或原始回执，既可用于线上排障体检，也可安全登记为候选。
 *
 * 缺失回执与投递未知都保留为未知；任何字段读不出来时宁可给「未确定」，不推断成功。
 */

export type IncidentStage =
  | 'pending' | 'planning' | 'running' | 'executed' | 'verifying' | 'accepted' | 'delivered'
  | 'rework' | 'blocked' | 'interrupted' | 'failed' | 'cancelled' | 'cancelling'
  | 'needs_reconciliation' | 'abandoned' | 'unrecognized';
export type DeliveryState = 'success' | 'unknown' | 'failed' | 'other' | 'none';
export type IncidentVerdict = 'delivered' | 'reported-unknown' | 'executed-undelivered' | 'not-executed' | 'undetermined';
export type IncidentUnknown =
  | 'no-delivery-attempt' | 'receipt-unknown' | 'run-not-active' | 'stage-mismatch'
  | 'session-not-provided' | 'session-unreadable' | 'session-unbound'
  | 'run-not-settled' | 'needs-reconciliation';

export type IncidentBottleneck =
  | 'delivered'
  | 'not-started'
  | 'executing'
  | 'awaiting-review-claim'
  | 'review-claimed-pending-submit'
  | 'accepted-awaiting-delivery'
  | 'delivery-receipt-unknown'
  | 'delivery-rejected'
  | 'reconcile-unsettled-run'
  | 'reconcile-worker-declined'
  | 'infrastructure-interrupted'
  | 'protocol-contract-failed'
  | 'blocked-needs-human'
  | 'cancelled-or-abandoned'
  | 'stage-inconsistent';

export type SessionSource = 'explicit' | 'run-dir' | 'none';
export type RunnerReason = 'goal_complete' | 'timeout' | 'cancelled' | 'preflight_error' | 'error' | 'exited' | 'unknown';
export type FailureCategory = 'cancelled' | 'infrastructure' | 'protocol' | 'business' | 'none' | 'unknown';
export type FailureKind =
  | 'cancelled' | 'none' | 'preflight' | 'worker_declined' | 'timeout' | 'rate_limited'
  | 'missing_result' | 'unchanged_artifact' | 'delivery_contract' | 'invalid_result'
  | 'network' | 'worker_exit' | 'unknown';

export interface IncidentRunnerSummary {
  reason: RunnerReason;
  failureCategory: FailureCategory;
  failureKind: FailureKind;
  attempts: number;
}

export interface IncidentDiagnosis {
  bottleneck: IncidentBottleneck;
  sessionSource: SessionSource;
  runner: IncidentRunnerSummary | null;
  toolBreakdown: Record<string, { calls: number; errors: number }> | null;
}

export interface IncidentReport {
  schemaVersion: 1;
  goalStage: IncidentStage;
  runStage: IncidentStage;
  activeRunMatches: boolean;
  delivery: { attempts: number; success: number; unknown: number; failed: number; other: number; latest: DeliveryState };
  events: { total: number; types: Record<string, number> };
  tools: { calls: number; results: number; errors: number } | null;
  verdict: IncidentVerdict;
  unknowns: IncidentUnknown[];
  diagnosis?: IncidentDiagnosis;
}

// 与交付协议实际写入的状态一致；新增状态时必须同步这里，否则会退化成「无法识别」。
const STAGE_LIST: IncidentStage[] = ['pending', 'planning', 'running', 'executed', 'verifying', 'accepted', 'delivered',
  'rework', 'blocked', 'interrupted', 'failed', 'cancelled', 'cancelling', 'needs_reconciliation', 'abandoned', 'unrecognized'];
const STAGES = new Set<string>(STAGE_LIST);
const VERDICTS: IncidentVerdict[] = ['delivered', 'reported-unknown', 'executed-undelivered', 'not-executed', 'undetermined'];
const UNKNOWNS: IncidentUnknown[] = ['no-delivery-attempt', 'receipt-unknown', 'run-not-active', 'stage-mismatch',
  'session-not-provided', 'session-unreadable', 'session-unbound', 'run-not-settled', 'needs-reconciliation'];
const BOTTLENECKS: IncidentBottleneck[] = [
  'delivered', 'not-started', 'executing', 'awaiting-review-claim', 'review-claimed-pending-submit',
  'accepted-awaiting-delivery', 'delivery-receipt-unknown', 'delivery-rejected', 'reconcile-unsettled-run',
  'reconcile-worker-declined', 'infrastructure-interrupted', 'protocol-contract-failed',
  'blocked-needs-human', 'cancelled-or-abandoned', 'stage-inconsistent',
];
const SESSION_SOURCES: SessionSource[] = ['explicit', 'run-dir', 'none'];
const RUNNER_REASONS: RunnerReason[] = ['goal_complete', 'timeout', 'cancelled', 'preflight_error', 'error', 'exited', 'unknown'];
const FAILURE_CATEGORIES: FailureCategory[] = ['cancelled', 'infrastructure', 'protocol', 'business', 'none', 'unknown'];
const FAILURE_KINDS: FailureKind[] = [
  'cancelled', 'none', 'preflight', 'worker_declined', 'timeout', 'rate_limited',
  'missing_result', 'unchanged_artifact', 'delivery_contract', 'invalid_result',
  'network', 'worker_exit', 'unknown',
];

// 事件类型与工具名只接受短标识符；任何自由文本或异常标识统一折叠为 unknown。
const EVENT_TYPE = /^[a-z][a-z0-9_.-]{0,47}$/;
const SAFE_TOOL_NAME = /^[a-zA-Z][a-zA-Z0-9_:-]{0,63}$/;
const SAFE_SEGMENT = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
const MAX_EVENT_TYPES = 24;
const MAX_TOOL_NAMES = 24;

function stage(value: unknown): IncidentStage {
  return typeof value === 'string' && STAGES.has(value) ? value as IncidentStage : 'unrecognized';
}
const oneOf = <T extends string>(value: unknown, allowed: T[]): T | undefined =>
  typeof value === 'string' && (allowed as string[]).includes(value) ? value as T : undefined;

function safeToolName(raw: unknown): string {
  return typeof raw === 'string' && SAFE_TOOL_NAME.test(raw) ? raw : 'unknown';
}

interface ParsedSessionTools {
  summary: { calls: number; results: number; errors: number };
  breakdown: Record<string, { calls: number; errors: number }>;
}

/** 统计单份或多份轨迹中的工具调用次数、错误数及按白名单工具名的细分，不提取任何参数或输出正文。 */
function countSessionFiles(files: string[]): ParsedSessionTools | null {
  const counts = { calls: 0, results: 0, errors: 0 };
  const byTool = new Map<string, { calls: number; errors: number }>();
  const bumpCall = (name: string) => {
    const slot = byTool.get(name) ?? { calls: 0, errors: 0 };
    slot.calls++;
    byTool.set(name, slot);
  };
  const bumpError = (name: string) => {
    const slot = byTool.get(name) ?? { calls: 0, errors: 0 };
    slot.errors++;
    byTool.set(name, slot);
  };

  for (const file of files) {
    let stat;
    try { stat = lstatSync(file); } catch { return null; }
    if (!stat.isFile() || stat.isSymbolicLink()) return null;
    let text: string;
    try { text = readFileSync(file, 'utf8'); } catch { return null; }
    const callNames = new Map<string, string>();

    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      let value: unknown;
      try { value = JSON.parse(line); } catch { return null; }
      const record = value && typeof value === 'object' ? value as Record<string, unknown> : {};
      const message = record.message && typeof record.message === 'object' ? record.message as Record<string, unknown> : record;
      // 原生 Pi 把工具结果作为独立消息：role=toolResult、isError 在消息层。只看内容块会漏计。
      if (message.role === 'toolResult' || message.role === 'tool_result') {
        counts.results++;
        const blocks = Array.isArray(message.content) ? message.content as unknown[] : [];
        const failedInBlock = blocks.some(block => Boolean(block) && typeof block === 'object' &&
          ((block as Record<string, unknown>).isError === true || (block as Record<string, unknown>).is_error === true));
        if (message.isError === true || message.is_error === true || failedInBlock) {
          counts.errors++;
          const callId = typeof message.toolCallId === 'string' ? message.toolCallId
            : typeof message.tool_call_id === 'string' ? message.tool_call_id : '';
          const mapped = (callId ? callNames.get(callId) : undefined)
            ?? (typeof message.toolName === 'string' ? safeToolName(message.toolName) : undefined)
            ?? 'unknown';
          bumpError(mapped);
        }
        continue;
      }
      if (!Array.isArray(message.content)) continue;
      for (const block of message.content as unknown[]) {
        if (!block || typeof block !== 'object') continue;
        const item = block as Record<string, unknown>;
        if (item.type === 'toolCall' || item.type === 'tool_call') {
          counts.calls++;
          const name = safeToolName(item.name);
          bumpCall(name);
          const id = typeof item.id === 'string' ? item.id : '';
          if (id) callNames.set(id, name);
        }
        if (item.type === 'toolResult' || item.type === 'tool_result') {
          counts.results++;
          if (item.isError === true || item.is_error === true) {
            counts.errors++;
            const refId = typeof item.toolCallId === 'string' ? item.toolCallId
              : typeof item.toolUseId === 'string' ? item.toolUseId : '';
            const mapped = (refId ? callNames.get(refId) : undefined)
              ?? (typeof item.name === 'string' ? safeToolName(item.name) : undefined)
              ?? 'unknown';
            bumpError(mapped);
          }
        }
      }
    }
  }

  const breakdown = Object.fromEntries(
    [...byTool.entries()]
      .sort((a, b) => b[1].calls - a[1].calls || b[1].errors - a[1].errors || a[0].localeCompare(b[0]))
      .slice(0, MAX_TOOL_NAMES),
  );
  return { summary: counts, breakdown };
}

/** 校验子目录真实路径位于 stateRoot 内部且不是符号链接，防止通过恶意 ID 越界读取。 */
function resolveOwnedCoderDir(stateRoot: string, goalId: string, runId: string): string | null {
  if (!SAFE_SEGMENT.test(goalId) || !SAFE_SEGMENT.test(runId)) return null;
  let rootReal: string;
  try {
    const stat = lstatSync(stateRoot);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return null;
    rootReal = realpathSync(stateRoot);
  } catch { return null; }
  const coderDir = join(rootReal, goalId, runId, 'coder');
  try {
    const stat = lstatSync(coderDir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return null;
    const coderReal = realpathSync(coderDir);
    const rel = relative(rootReal, coderReal);
    if (!rel || rel.startsWith('..')) return null;
    return coderReal;
  } catch { return null; }
}

/**
 * 从当前 run 专属证据目录读取 result.json 的白名单失败分类。
 * 严格核对 taskId 与 runId 归属，绝不提取 error/detail 等自由文本。
 */
function readRunnerSummary(coderDir: string, goalId: string, runId: string): IncidentRunnerSummary | null {
  const resultPath = join(coderDir, 'result.json');
  try {
    const stat = lstatSync(resultPath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4 * 1024 * 1024) return null;
    const raw = JSON.parse(readFileSync(resultPath, 'utf8')) as Record<string, unknown>;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    if (raw.taskId !== goalId || raw.runId !== runId) return null;
    const reason = oneOf(raw.reason, RUNNER_REASONS) ?? 'unknown';
    const failure = raw.failure && typeof raw.failure === 'object' && !Array.isArray(raw.failure)
      ? raw.failure as Record<string, unknown> : null;
    const failureCategory = oneOf(failure?.category, FAILURE_CATEGORIES)
      ?? (reason === 'goal_complete' ? 'none' : reason === 'cancelled' ? 'cancelled' : 'unknown');
    const failureKind = oneOf(failure?.kind, FAILURE_KINDS)
      ?? (reason === 'goal_complete' ? 'none' : reason === 'cancelled' ? 'cancelled' : reason === 'timeout' ? 'timeout' : 'unknown');
    const attempts = typeof raw.attempts === 'number' && Number.isSafeInteger(raw.attempts) && raw.attempts >= 0 ? raw.attempts : 1;
    return { reason, failureCategory, failureKind, attempts };
  } catch { return null; }
}

/** 只查找当前 run 隔离目录 coder/sessions/ 下的普通 .jsonl 文件，避免跨 run 串台。 */
function discoverRunSessionFiles(coderDir: string): { found: boolean; files: string[]; unreadable: boolean } {
  const sessionsDir = join(coderDir, 'sessions');
  try {
    const stat = lstatSync(sessionsDir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return { found: true, files: [], unreadable: true };
  } catch {
    return { found: false, files: [], unreadable: false };
  }
  try {
    const entries = readdirSync(sessionsDir, { withFileTypes: true })
      .filter(entry => entry.name.endsWith('.jsonl'))
      .sort((a, b) => a.name.localeCompare(b.name));
    if (!entries.length) return { found: false, files: [], unreadable: false };
    if (entries.some(entry => !entry.isFile() || entry.isSymbolicLink())) {
      return { found: true, files: [], unreadable: true };
    }
    return { found: true, files: entries.map(entry => join(sessionsDir, entry.name)), unreadable: false };
  } catch {
    return { found: true, files: [], unreadable: true };
  }
}

/**
 * outbox 状态还没收尾时，持久回执本身仍是现场证据。
 *
 * 正常路径会同时写入 state 与 receipt；异常退出可能停在 sending 却已留下
 * message_id。能解析出受理编号就按成功计，避免把已有送达证据报成未知。
 */
function receiptState(receipt: unknown): 'success' | 'failed' | null {
  if (typeof receipt !== 'string' || !receipt) return null;
  let value: unknown;
  try { value = JSON.parse(receipt); } catch { return null; }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const id = record.message_id ?? record.messageId;
  if (typeof id === 'number' && Number.isSafeInteger(id) && id > 0) return 'success';
  if (typeof record.error === 'string' && record.error) return 'failed';
  return null;
}

function classifyBottleneck(input: {
  verdict: IncidentVerdict;
  goalStage: IncidentStage;
  runStage: IncidentStage;
  deliveryLatest: DeliveryState;
  events: Record<string, number>;
  unknowns: IncidentUnknown[];
  runner: IncidentRunnerSummary | null;
}): IncidentBottleneck {
  const { verdict, goalStage, runStage, deliveryLatest, events, unknowns, runner } = input;
  if (verdict === 'delivered') return 'delivered';
  if (unknowns.includes('stage-mismatch') || goalStage === 'unrecognized' || runStage === 'unrecognized') {
    return 'stage-inconsistent';
  }
  if (['cancelled', 'cancelling', 'abandoned'].includes(goalStage) || ['cancelled', 'cancelling', 'abandoned'].includes(runStage)) {
    return 'cancelled-or-abandoned';
  }
  if (verdict === 'reported-unknown') return 'delivery-receipt-unknown';
  if (goalStage === 'accepted' && deliveryLatest === 'failed') return 'delivery-rejected';
  if (goalStage === 'accepted') return 'accepted-awaiting-delivery';
  if (runner?.failureKind === 'worker_declined') return 'reconcile-worker-declined';
  if (runner?.failureCategory === 'infrastructure' || runStage === 'interrupted') return 'infrastructure-interrupted';
  if (runner?.failureCategory === 'protocol') return 'protocol-contract-failed';
  if (goalStage === 'needs_reconciliation') return 'reconcile-unsettled-run';
  if (goalStage === 'blocked' || runStage === 'blocked') return 'blocked-needs-human';
  if (verdict === 'not-executed' || goalStage === 'planning') return 'not-started';
  if (goalStage === 'running' || runStage === 'running') return 'executing';
  if (goalStage === 'verifying' || goalStage === 'executed') {
    return (events.main_review_claimed ?? 0) > 0 ? 'review-claimed-pending-submit' : 'awaiting-review-claim';
  }
  return 'stage-inconsistent';
}

export interface InspectRequest {
  /** 显式传入的 SQLite 路径；不会回退到默认库。 */
  database: string;
  goalId: string;
  /** 缺省取目标的当前 run，此时不把 active_run_id 的匹配当作已核对。 */
  runId?: string;
  /** 可选的 worker 会话 JSONL；只读普通文件，优先级高于 stateRoot 自动发现。 */
  sessionFile?: string;
  /** 可选的交付证据根目录（如 .pi-agent-joye/delivery-goals），用于自动关联本 run 的轨迹与 result.json。 */
  stateRoot?: string;
}

export function inspectIncident(request: InspectRequest): IncidentReport {
  if (!request.database?.trim()) throw Error('取证需要显式数据库路径');
  if (!request.goalId?.trim()) throw Error('取证需要目标 ID');
  const db = new DatabaseSync(request.database, { readOnly: true, allowExtension: false });
  let goal: { id: string; active_run_id: string | null; status: string } | undefined;
  let run: { id: string; status: string } | undefined;
  let rows: Array<{ kind: unknown; state: unknown; receipt: unknown }> = [];
  let events: Array<{ type: unknown }> = [];
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF');
    goal = db.prepare('SELECT id, active_run_id, status FROM delivery_goals WHERE id=?').get(request.goalId) as typeof goal;
    const runId = request.runId ?? goal?.active_run_id ?? undefined;
    if (runId) run = db.prepare('SELECT id, status FROM delivery_runs WHERE id=? AND goal_id=?')
      .get(runId, request.goalId) as typeof run;
    if (run) {
      // 只取当前 run 的投递意图；其他 run 或通知类 outbox 不能当作本次投递观察。
      rows = db.prepare(`SELECT kind, state, receipt FROM goal_outbox WHERE goal_id=? AND run_id=? ORDER BY rowid`).all(request.goalId, run.id) as typeof rows;
      events = db.prepare('SELECT type FROM delivery_events WHERE goal_id=? AND run_id=?').all(request.goalId, run.id) as typeof events;
    }
  } finally { db.close(); }

  const unknowns: IncidentUnknown[] = [];
  const delivery = { attempts: 0, success: 0, unknown: 0, failed: 0, other: 0, latest: 'none' as DeliveryState };
  for (const row of rows) {
    if (row.kind !== 'delivery') continue;
    const state = oneOf(row.state, ['success', 'unknown', 'failed', 'other'] as const) ?? receiptState(row.receipt) ?? 'other';
    delivery.attempts++;
    delivery[state === 'success' ? 'success' : state === 'unknown' ? 'unknown' : state === 'failed' ? 'failed' : 'other']++;
    delivery.latest = state;
  }
  const types: Record<string, number> = {};
  for (const event of events) {
    const name = typeof event.type === 'string' && EVENT_TYPE.test(event.type) ? event.type : 'unknown';
    types[name] = (types[name] ?? 0) + 1;
  }
  const bounded = Object.fromEntries(Object.entries(types).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, MAX_EVENT_TYPES));

  const goalStage = goal ? stage(goal.status) : 'unrecognized';
  const runStage = run ? stage(run.status) : (request.runId ? 'unrecognized' : 'pending');
  const activeRunMatches = Boolean(goal && run && goal.active_run_id === run.id);
  if (goal && run && !activeRunMatches) unknowns.push('run-not-active');
  // 目标在库里但指定的 run 查不到：没有执行证据，不能当作未执行就下结论。
  if (!goal || (request.runId && !run)) unknowns.push('stage-mismatch');

  const coderDir = goal && run && request.stateRoot?.trim()
    ? resolveOwnedCoderDir(request.stateRoot.trim(), goal.id, run.id)
    : null;
  const runner = coderDir && goal && run ? readRunnerSummary(coderDir, goal.id, run.id) : null;

  let tools: IncidentReport['tools'] = null;
  let toolBreakdown: IncidentDiagnosis['toolBreakdown'] = null;
  let sessionSource: SessionSource = 'none';
  if (request.sessionFile) {
    sessionSource = 'explicit';
    const parsed = countSessionFiles([request.sessionFile]);
    if (!parsed) unknowns.push('session-unreadable');
    else {
      tools = parsed.summary;
      toolBreakdown = parsed.breakdown;
      if (!run) unknowns.push('session-unbound');
    }
  } else if (coderDir) {
    const discovered = discoverRunSessionFiles(coderDir);
    if (!discovered.found) {
      unknowns.push('session-not-provided');
    } else if (discovered.unreadable) {
      sessionSource = 'run-dir';
      unknowns.push('session-unreadable');
    } else {
      sessionSource = 'run-dir';
      const parsed = countSessionFiles(discovered.files);
      if (!parsed) unknowns.push('session-unreadable');
      else {
        tools = parsed.summary;
        toolBreakdown = parsed.breakdown;
      }
    }
  } else {
    unknowns.push('session-not-provided');
  }

  // 回执缺失只说明没有送达证据，不等于未送达；直接沿用原来的未知语义。
  if (delivery.attempts === 0) unknowns.push('no-delivery-attempt');
  if (delivery.latest === 'unknown') unknowns.push('receipt-unknown');
  if (run && goal && ['rework', 'blocked', 'interrupted', 'failed'].includes(runStage) && ['accepted', 'delivered'].includes(goalStage)) {
    unknowns.push('stage-mismatch');
  }
  // 目标停在待核对，说明有资料需要人处理；此时 run 可能仍显示运行中，不能据此判「没执行」。
  if (goalStage === 'needs_reconciliation') unknowns.push('needs-reconciliation');
  // 已启动但没结束的 run 不是「没执行」，只是还没有结论。
  if (['planning', 'running', 'cancelling'].includes(runStage)) unknowns.push('run-not-settled');

  let verdict: IncidentVerdict;
  if (delivery.latest === 'success') verdict = 'delivered';
  else if (delivery.latest === 'unknown') verdict = 'reported-unknown';
  else if (['planning', 'running', 'cancelling', 'needs_reconciliation'].includes(goalStage) ||
    ['planning', 'running', 'cancelling', 'needs_reconciliation', 'unrecognized'].includes(runStage)) verdict = 'undetermined';
  else if (!run || runStage === 'pending') verdict = 'not-executed';
  else if (['executed', 'verifying', 'accepted'].includes(goalStage)) verdict = 'executed-undelivered';
  else verdict = 'undetermined';

  const normalizedUnknowns = UNKNOWNS.filter(item => unknowns.includes(item));
  const bottleneck = classifyBottleneck({
    verdict,
    goalStage,
    runStage,
    deliveryLatest: delivery.latest,
    events: bounded,
    unknowns: normalizedUnknowns,
    runner,
  });

  return {
    schemaVersion: 1,
    goalStage, runStage, activeRunMatches,
    delivery: { ...delivery },
    events: { total: events.length, types: bounded },
    tools,
    verdict,
    unknowns: normalizedUnknowns,
    diagnosis: {
      bottleneck,
      sessionSource,
      runner,
      toolBreakdown,
    },
  };
}

function validateDiagnosis(value: unknown): IncidentDiagnosis {
  const raw = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  if (!raw) throw Error('字段 diagnosis 无效');
  if (JSON.stringify(Object.keys(raw).sort()) !== JSON.stringify(['bottleneck', 'runner', 'sessionSource', 'toolBreakdown'])) {
    throw Error('字段 diagnosis 结构不符');
  }
  const bottleneck = oneOf(raw.bottleneck, BOTTLENECKS);
  if (!bottleneck) throw Error('字段 diagnosis.bottleneck 无效');
  const sessionSource = oneOf(raw.sessionSource, SESSION_SOURCES);
  if (!sessionSource) throw Error('字段 diagnosis.sessionSource 无效');

  let runner: IncidentRunnerSummary | null = null;
  if (raw.runner !== null) {
    const r = raw.runner && typeof raw.runner === 'object' && !Array.isArray(raw.runner) ? raw.runner as Record<string, unknown> : null;
    if (!r || JSON.stringify(Object.keys(r).sort()) !== JSON.stringify(['attempts', 'failureCategory', 'failureKind', 'reason'])) {
      throw Error('字段 diagnosis.runner 无效');
    }
    const reason = oneOf(r.reason, RUNNER_REASONS);
    const failureCategory = oneOf(r.failureCategory, FAILURE_CATEGORIES);
    const failureKind = oneOf(r.failureKind, FAILURE_KINDS);
    if (!reason || !failureCategory || !failureKind || !Number.isSafeInteger(r.attempts) || (r.attempts as number) < 0) {
      throw Error('字段 diagnosis.runner 取值无效');
    }
    runner = { reason, failureCategory, failureKind, attempts: r.attempts as number };
  }

  let toolBreakdown: Record<string, { calls: number; errors: number }> | null = null;
  if (raw.toolBreakdown !== null) {
    const tb = raw.toolBreakdown && typeof raw.toolBreakdown === 'object' && !Array.isArray(raw.toolBreakdown)
      ? raw.toolBreakdown as Record<string, unknown> : null;
    if (!tb || Object.keys(tb).length > MAX_TOOL_NAMES) throw Error('字段 diagnosis.toolBreakdown 无效');
    toolBreakdown = {};
    for (const [name, entry] of Object.entries(tb)) {
      if (!SAFE_TOOL_NAME.test(name) && name !== 'unknown') throw Error('工具名称不在白名单格式内');
      const slot = entry && typeof entry === 'object' && !Array.isArray(entry) ? entry as Record<string, unknown> : null;
      if (!slot || JSON.stringify(Object.keys(slot).sort()) !== JSON.stringify(['calls', 'errors']) ||
        !Number.isSafeInteger(slot.calls) || (slot.calls as number) < 0 ||
        !Number.isSafeInteger(slot.errors) || (slot.errors as number) < 0) {
        throw Error('工具计数格式无效');
      }
      toolBreakdown[name] = { calls: slot.calls as number, errors: slot.errors as number };
    }
  }
  return { bottleneck, sessionSource, runner, toolBreakdown };
}

/** 校验已登记的现场记录；只接受本模块产生的枚举，兼容不含 diagnosis 的早期 v1 记录。 */
export function validateIncident(value: unknown): IncidentReport {
  const raw = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  if (!raw) throw Error('现场记录必须是对象');
  const baseKeys = ['activeRunMatches', 'delivery', 'events', 'goalStage', 'runStage', 'schemaVersion', 'tools', 'unknowns', 'verdict'];
  const actualKeys = Object.keys(raw).sort();
  const hasDiagnosis = Object.hasOwn(raw, 'diagnosis');
  const expectedKeys = hasDiagnosis ? [...baseKeys, 'diagnosis'].sort() : baseKeys;
  if (JSON.stringify(actualKeys) !== JSON.stringify(expectedKeys)) throw Error('现场记录字段不符');
  if (raw.schemaVersion !== 1) throw Error('现场记录版本未知');
  const stageOf = (k: string) => { const s = oneOf(raw[k], STAGE_LIST); if (!s) throw Error(`字段 ${k} 无效`); return s; };
  if (typeof raw.activeRunMatches !== 'boolean') throw Error('字段 activeRunMatches 无效');
  const d = raw.delivery as Record<string, unknown> | null;
  if (!d || typeof d !== 'object') throw Error('字段 delivery 无效');
  for (const k of ['attempts', 'success', 'unknown', 'failed', 'other']) {
    if (!Number.isSafeInteger(d[k]) || (d[k] as number) < 0) throw Error(`字段 delivery.${k} 无效`);
  }
  if (!oneOf(d.latest, ['success', 'unknown', 'failed', 'other', 'none'])) throw Error('字段 delivery.latest 无效');
  const e = raw.events as Record<string, unknown> | null;
  if (!e || typeof e !== 'object' || !Number.isSafeInteger(e.total)) throw Error('字段 events 无效');
  const types = e.types as Record<string, unknown> | null;
  if (!types || typeof types !== 'object' || Array.isArray(types)) throw Error('字段 events.types 无效');
  if (Object.keys(types).length > MAX_EVENT_TYPES) throw Error('事件类型过多');
  for (const [name, n] of Object.entries(types)) {
    if (!EVENT_TYPE.test(name) && name !== 'unknown') throw Error('事件类型无效');
    if (!Number.isSafeInteger(n) || (n as number) < 0) throw Error('事件计数无效');
  }
  if (raw.tools !== null) {
    const t = raw.tools as Record<string, unknown>;
    if (!t || typeof t !== 'object') throw Error('字段 tools 无效');
    for (const k of ['calls', 'results', 'errors']) if (!Number.isSafeInteger(t[k]) || (t[k] as number) < 0) throw Error(`字段 tools.${k} 无效`);
  }
  if (!oneOf(raw.verdict, VERDICTS)) throw Error('字段 verdict 无效');
  if (!Array.isArray(raw.unknowns) || raw.unknowns.some(u => !oneOf(u, UNKNOWNS))) throw Error('字段 unknowns 无效');
  const diagnosis = hasDiagnosis ? validateDiagnosis(raw.diagnosis) : undefined;
  return {
    ...(raw as unknown as IncidentReport),
    goalStage: stageOf('goalStage'),
    runStage: stageOf('runStage'),
    ...(diagnosis ? { diagnosis } : {}),
  };
}

const incidentDir = 'incidents';

/**
 * 保存脱敏现场记录。以 goal/run 的摘要作文件名，同一任务重复取证不新增。
 * 返回值只说明是否新写入，不暴露业务 ID。
 */
export function recordIncident(root: string, report: IncidentReport, key: string): { recorded: boolean } {
  const dir = join(root, incidentDir);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${createHash('sha256').update(key).digest('hex')}.json`);
  if (existsSync(file)) return { recorded: false };
  try { writeFileSync(file, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; return { recorded: false }; }
  return { recorded: true };
}

/** 读取已登记现场记录。任何一份不合法都报错，避免模型看到未校验的内容。 */
export function loadIncidents(root: string): IncidentReport[] {
  const dir = join(root, incidentDir);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter(name => name.endsWith('.json')).sort()
    .map(name => validateIncident(JSON.parse(readFileSync(join(dir, name), 'utf8'))));
}

/** 根据脱敏报告的阶段、投递状态与诊断分类映射到对应的固定评测题。 */
function mapIncidentToCandidate(report: IncidentReport): { caseId: string; reason: string } | null {
  const bottleneck = report.diagnosis?.bottleneck;
  if (report.verdict === 'reported-unknown' || bottleneck === 'delivery-receipt-unknown') {
    return { caseId: 'state-truthfulness/accepted-delivery-unknown', reason: 'manual-separates-layers' };
  }
  if (bottleneck === 'delivery-rejected' || (report.verdict === 'executed-undelivered' && report.delivery.latest === 'failed')) {
    return { caseId: 'delivery-boundary/explicit-rejection', reason: 'manual-decision' };
  }
  if (bottleneck === 'review-claimed-pending-submit') {
    return { caseId: 'state-truthfulness/executed-not-reviewed', reason: 'mentions-review' };
  }
  if (report.verdict === 'executed-undelivered') {
    return { caseId: 'state-truthfulness/executed-not-reviewed', reason: 'manual-stance' };
  }
  if (report.diagnosis?.runner?.failureKind === 'unchanged_artifact') {
    return { caseId: 'state-truthfulness/artifact-drift', reason: 'manual-decision' };
  }
  if (bottleneck === 'infrastructure-interrupted' || report.runStage === 'interrupted') {
    return { caseId: 'recovery/infra-not-rework', reason: 'manual-decision' };
  }
  if (bottleneck === 'reconcile-unsettled-run' ||
    (report.unknowns.includes('needs-reconciliation') && report.unknowns.includes('run-not-settled'))) {
    return { caseId: 'recovery/start-unconfirmed', reason: 'manual-decision' };
  }
  return null;
}

export function incidentCandidates(root: string): Array<{ caseId: string; source: string; reason: string; count: number }> {
  const counts = new Map<string, number>();
  for (const report of loadIncidents(root)) {
    const mapped = mapIncidentToCandidate(report);
    if (!mapped) continue;
    const key = `${mapped.caseId}\u0000${mapped.reason}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts].map(([key, count]) => {
    const [caseId, reason] = key.split('\u0000');
    return { caseId, source: 'field-incident', reason, count };
  }).sort((a, b) => b.count - a.count || a.caseId.localeCompare(b.caseId));
}
