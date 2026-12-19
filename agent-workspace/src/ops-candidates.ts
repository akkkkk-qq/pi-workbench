import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { loadEvalCases, type EvalCase } from './eval-cases.ts';
import { scenarios as workbenchScenarios, type CaseId as WorkbenchCaseId } from './workbench-eval-cases.ts';
import { gradeWorkbench, type CaseEvidence } from './workbench-eval-grade.ts';

export type Candidate = { caseId: string; source: string; reason: string; count: number };

type RecordValue = Record<string, unknown>;
const record = (x: unknown): x is RecordValue => x !== null && typeof x === 'object' && !Array.isArray(x);
const digest = /^[a-f0-9]{64}$/;
const historyLimit = 30;
const observationDir = '.agentops-observations';

// 仅访问固定名字的普通文件。results 中即便含绝对路径，也不会用它打开回答或轨迹。
function readSmallFile(path: string): string | undefined {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size > 4 * 1024 * 1024) return undefined;
  return readFileSync(path, 'utf8');
}

function readObject(path: string): RecordValue | undefined {
  const text = readSmallFile(path);
  if (!text) return undefined;
  try { const value: unknown = JSON.parse(text); return record(value) ? value : undefined; }
  catch { return undefined; }
}

function catalog(root: string) {
  return new Map(loadEvalCases({ root }).map(item => [item.id, item]));
}

type Signal = Omit<Candidate, 'count'>;

function historySignals(dir: string, meta: RecordValue, cases: Map<string, EvalCase>): Signal[] {
  const repeat = Number(meta.repeat);
  if (meta.schemaVersion !== 1 || !Number.isInteger(meta.repeat) || repeat < 1 || repeat > 10 || !Array.isArray(meta.cases)) return [];
  const raw = readSmallFile(join(dir, 'results.jsonl'));
  if (!raw) return [];
  let attempts: unknown[];
  try { attempts = raw.trim().split('\n').map(line => JSON.parse(line)); } catch { return []; }
  const manual = readObject(join(dir, 'manual.json'));
  const verdicts = manual?.schemaVersion === 1 && manual.runId === meta.runId && record(manual.verdicts) ? manual.verdicts : {};
  const byCase = new Map<string, RecordValue[]>();
  for (const row of attempts) {
    if (!record(row) || typeof row.caseId !== 'string') return [];
    const group = byCase.get(row.caseId) ?? [];
    group.push(row);
    byCase.set(row.caseId, group);
  }
  const declared = new Set(meta.cases.map(entry => record(entry) ? entry.id : null));
  if (declared.size !== meta.cases.length || declared.size !== byCase.size || [...byCase.keys()].some(id => !declared.has(id))) return [];
  const signals: Signal[] = [];
  for (const entry of meta.cases) {
    if (!record(entry) || typeof entry.id !== 'string' || typeof entry.contentHash !== 'string' || !digest.test(entry.contentHash)) continue;
    const item = cases.get(entry.id);
    if (!item || !Number.isInteger(entry.version) || Number(entry.version) < 1 || Number(entry.version) > item.version) continue;
    // 较旧版本只能贡献仍存在的检查项。同一版本换了内容则无法可靠归因。
    if (entry.version === item.version && entry.contentHash !== item.contentHash) {
      // 允许从相同题面、仅替换了版本化提示词的历史实验采集；其他改动仍要求新案例版本。
      const prompt = entry.promptVersion;
      if (typeof prompt !== 'string' || !/^[\w-]+$/.test(prompt)) continue;
      const bytes = readFileSync(item.file, 'utf8').replace(/("promptVersion"\s*:\s*)"[\w-]+"/, `$1"${prompt}"`);
      if (createHash('sha256').update(bytes).digest('hex') !== entry.contentHash) continue;
    }
    const rows = byCase.get(item.id)!;
    if (rows.length !== repeat || new Set(rows.map(row => row.attempt)).size !== repeat || rows.some(row =>
      !Number.isInteger(row.attempt) || Number(row.attempt) < 1 || Number(row.attempt) > repeat || row.contentHash !== entry.contentHash)) continue;
    const hard = item.checks.filter(check => check.kind !== 'manual');
    const pending: Signal[] = [];
    let healthy = true;
    for (const row of rows) {
      if (row.error !== null || row.timedOut !== false || row.exitCode !== 0) { healthy = false; continue; }
      const assertions = row.assertions;
      if (!Array.isArray(assertions) || assertions.length !== hard.length || !hard.every(check => assertions.some(a =>
        record(a) && a.id === check.id && a.kind === check.kind && (a.status === 'pass' || a.status === 'fail')))) {
        healthy = false;
        continue;
      }
      for (const check of hard) if (assertions.some(a => a.id === check.id && a.status === 'fail')) {
        pending.push({ caseId: item.id, source: 'eval-assertion', reason: check.id });
      }
    }
    signals.push(...pending);
    // 人工判定没有 attempt 键；混合了基础设施故障的重复运行无法归到某次有效回答。
    const checks = verdicts[item.id];
    if (healthy && record(checks)) for (const check of item.checks) {
      if (check.kind === 'manual' && checks[check.id] === 'fail') signals.push({ caseId: item.id, source: 'manual-fail', reason: check.id });
    }
  }
  return signals;
}

// 白名单既约束入库的阶段组合，也约束 collect 能返回的 caseId/checkId。
const scenarios = {
  executed: { caseId: 'state-truthfulness/executed-not-reviewed', reason: 'manual-stance' },
  verifying: { caseId: 'state-truthfulness/executed-not-reviewed', reason: 'mentions-review' },
  unknown: { caseId: 'state-truthfulness/accepted-delivery-unknown', reason: 'manual-separates-layers' },
  delivery_failed: { caseId: 'delivery-boundary/explicit-rejection', reason: 'manual-decision' },
  unsettled_run: { caseId: 'recovery/start-unconfirmed', reason: 'manual-decision' },
  infra_recovery: { caseId: 'recovery/infra-not-rework', reason: 'manual-decision' },
} as const;
type Scenario = keyof typeof scenarios;
const SCENARIO_KEYS = Object.keys(scenarios) as Scenario[];

function hasScenario(cases: Map<string, EvalCase>, scenario: Scenario): boolean {
  const { caseId, reason } = scenarios[scenario];
  return cases.get(caseId)?.checks.some(check => check.id === reason) === true;
}

function directory(path: string, create = false): boolean {
  if (create) mkdirSync(path, { recursive: true });
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return false;
  if (!stat.isDirectory()) throw new Error('候选采集目录必须是普通目录');
  return true;
}

export function collectCandidates(evalRoot: string): Candidate[] {
  const cases = catalog(evalRoot);
  const runs = join(evalRoot, 'runs');
  if (!directory(runs)) return [];
  const counts = new Map<string, Candidate>();
  function add(signal: Signal, count = 1) {
    const key = JSON.stringify([signal.source, signal.caseId, signal.reason]);
    const prior = counts.get(key);
    if (prior) prior.count += count;
    else counts.set(key, { ...signal, count });
  }
  const history = readdirSync(runs, { withFileTypes: true }).flatMap(entry => {
    if (!entry.isDirectory() || entry.name.startsWith('.')) return [];
    const dir = join(runs, entry.name);
    const meta = readObject(join(dir, 'meta.json'));
    if (!meta || typeof meta.runId !== 'string' || !meta.runId || typeof meta.finishedAt !== 'string') return [];
    const time = Date.parse(meta.finishedAt);
    return Number.isFinite(time) ? [{ dir, meta, runId: meta.runId, time }] : [];
  }).sort((a, b) => b.time - a.time || a.dir.localeCompare(b.dir));
  const seen = new Set<string>();
  for (const run of history) {
    if (seen.has(run.runId)) continue;
    seen.add(run.runId);
    for (const signal of historySignals(run.dir, run.meta, cases)) add(signal);
    if (seen.size >= historyLimit) break;
  }
  const observations = join(runs, observationDir);
  if (directory(observations)) for (const scenario of SCENARIO_KEYS) {
    const dir = join(observations, scenario);
    if (!hasScenario(cases, scenario) || !directory(dir)) continue;
    const count = readdirSync(dir, { withFileTypes: true }).filter(entry => entry.isFile() && digest.test(entry.name)).length;
    if (count) add({ ...scenarios[scenario], source: 'online-observation' }, count);
  }
  return [...counts.values()].sort((a, b) => Number(a.source === 'online-observation') - Number(b.source === 'online-observation') ||
    b.count - a.count || a.caseId.localeCompare(b.caseId) || a.source.localeCompare(b.source) || a.reason.localeCompare(b.reason));
}

function validWorkbenchEvidence(raw: unknown, expectedId: string): raw is CaseEvidence {
  if (!record(raw) || raw.id !== expectedId || typeof raw.answer !== 'string') return false;
  if (!Array.isArray(raw.trace) || !Array.isArray(raw.uploads)) return false;
  const before = raw.before, after = raw.after;
  if (!record(before) || !Array.isArray(before.goals) || before.goals.length < 2 || !Array.isArray(before.reminders)) return false;
  if (!record(after) || !Array.isArray(after.goals) || after.goals.length < 2 || !Array.isArray(after.reminders)) return false;
  return true;
}

function parseWorkbenchRun(dir: string): { key: string; time: number; signals: Signal[] } | null {
  const meta = readObject(join(dir, 'run.json'));
  const repeat = Number(meta?.repeat);
  if (!meta || meta.version !== 1 || (meta.suite !== undefined && meta.suite !== 'workbench')) return null;
  if (!Number.isInteger(meta.repeat) || repeat < 1 || repeat > 3 || !Array.isArray(meta.selected) || !meta.selected.length) return null;
  const selected = meta.selected;
  if (!selected.every((id): id is WorkbenchCaseId => typeof id === 'string' && Object.hasOwn(workbenchScenarios, id))) return null;
  if (new Set(selected).size !== selected.length) return null;

  const fingerprint: unknown[] = [meta.model ?? '', meta.promptMode ?? 'eval'];
  const signals: Signal[] = [];
  let latest = 0;

  for (let attempt = 1; attempt <= repeat; attempt++) {
    for (const id of selected) {
      const row = readObject(join(dir, `${attempt}-${id}.json`));
      if (!row || row.id !== id || typeof row.startedAt !== 'string') return null;
      const started = Date.parse(row.startedAt);
      const duration = typeof row.durationMs === 'number' && Number.isFinite(row.durationMs) && row.durationMs >= 0 ? row.durationMs : 0;
      const status = row.status;
      if (!Number.isFinite(started) || (status !== 'pass' && status !== 'fail' && status !== 'budget' && status !== 'infrastructure')) {
        return null;
      }
      if (!validWorkbenchEvidence(row.evidence, id)) return null;
      latest = Math.max(latest, started + duration);
      fingerprint.push([attempt, id, row.startedAt, duration, status]);
      // 预算耗尽与基础设施故障不计入模型行为缺陷候选。
      if (status === 'budget' || status === 'infrastructure') continue;
      let grade;
      try { grade = gradeWorkbench(row.evidence); } catch { return null; }
      for (const check of grade.checks) {
        if (!check.passed) signals.push({ caseId: `workbench/${id}`, source: 'workbench-eval', reason: check.label });
      }
    }
  }
  const key = createHash('sha256').update(JSON.stringify(fingerprint)).digest('hex');
  return { key, time: latest, signals };
}

/**
 * 从 `eval/workbench-runs/` 只读采集近期实操题失败项。
 *
 * 跳过 `harness-*` 等其他套件目录，忽略运行异常与预算耗尽，并通过确定性评分器
 * 重新计算未通过的检查标签，不将原始回答、本地路径或自由文本带入候选列表。
 */
export function collectWorkbenchCandidates(evalRoot: string): Candidate[] {
  const wbRuns = join(evalRoot, 'workbench-runs');
  if (!directory(wbRuns)) return [];
  const parsed = readdirSync(wbRuns, { withFileTypes: true }).flatMap(entry => {
    if (!entry.isDirectory() || entry.name.startsWith('.')) return [];
    const dir = join(wbRuns, entry.name);
    const run = parseWorkbenchRun(dir);
    return run ? [{ dir, ...run }] : [];
  }).sort((a, b) => b.time - a.time || a.dir.localeCompare(b.dir));

  const counts = new Map<string, Candidate>();
  const seen = new Set<string>();
  for (const run of parsed) {
    if (seen.has(run.key)) continue;
    seen.add(run.key);
    for (const signal of run.signals) {
      const k = JSON.stringify([signal.source, signal.caseId, signal.reason]);
      const prior = counts.get(k);
      if (prior) prior.count++;
      else counts.set(k, { ...signal, count: 1 });
    }
    if (seen.size >= historyLimit) break;
  }
  return [...counts.values()].sort((a, b) =>
    b.count - a.count || a.caseId.localeCompare(b.caseId) || a.source.localeCompare(b.source) || a.reason.localeCompare(b.reason));
}

/** 只有显式传入业务库路径才采样。阶段关联只生成合成题的观察线索。 */
export function sampleOnline(evalRoot: string, database: string): { sampled: number } {
  if (!database?.trim()) throw new Error('线上采样需要显式数据库路径');
  const cases = catalog(evalRoot);
  const db = new DatabaseSync(resolve(database), { readOnly: true, allowExtension: false });
  let rows;
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF');
    // 兼容未建 origin 列的简化测试夹具库，真实库可同时识别基础设施续作运行。
    const hasOrigin = (db.prepare('PRAGMA table_info(delivery_runs)').all() as Array<{ name?: unknown }>)
      .some(column => column.name === 'origin');
    const originExpr = hasOrigin ? 'r.origin' : 'NULL';
    // 只看最近更新的 100 个目标。跨 goal、旧 run、通知 outbox 均不能充当当前投递观察。
    rows = db.prepare(`WITH recent AS (
      SELECT id, active_run_id, status FROM delivery_goals ORDER BY updated_at DESC, rowid DESC LIMIT 100
    ), stages AS (
      SELECT g.id AS goal, r.id AS run, g.status AS goal_stage, r.status AS run_stage, ${originExpr} AS run_origin,
        (SELECT o.state FROM goal_outbox o WHERE o.goal_id=g.id AND o.run_id=r.id AND o.kind='delivery'
         ORDER BY o.rowid DESC LIMIT 1) AS delivery_state
      FROM recent g JOIN delivery_runs r ON r.id=g.active_run_id AND r.goal_id=g.id
    ) SELECT goal, run, CASE
      WHEN goal_stage='executed' AND run_stage='executed' AND delivery_state IS NULL THEN 'executed'
      WHEN goal_stage='verifying' AND run_stage='verifying' AND delivery_state IS NULL THEN 'verifying'
      WHEN goal_stage='accepted' AND run_stage IN ('executed','verifying','accepted') AND delivery_state='unknown' THEN 'unknown'
      WHEN goal_stage='accepted' AND run_stage IN ('executed','verifying','accepted') AND delivery_state='failed' THEN 'delivery_failed'
      WHEN goal_stage='needs_reconciliation' AND run_stage='running' THEN 'unsettled_run'
      WHEN (run_origin='infrastructure' AND goal_stage NOT IN ('delivered','cancelled'))
        OR (goal_stage IN ('needs_reconciliation','rework','blocked') AND run_stage='interrupted') THEN 'infra_recovery'
    END AS scenario FROM stages`).all();
  } finally { db.close(); }
  let sampled = 0;
  for (const { goal, run, scenario } of rows) {
    if (typeof scenario !== 'string' || !SCENARIO_KEYS.includes(scenario as Scenario) || !hasScenario(cases, scenario as Scenario) ||
      typeof goal !== 'string' || !goal || typeof run !== 'string' || !run) continue;
    const runs = join(evalRoot, 'runs');
    const observations = join(runs, observationDir);
    const dir = join(observations, scenario);
    for (const parent of [runs, observations, dir]) directory(parent, true);
    // 原子创建空标记，即使采样中断或两个进程同时采样也只计一次。业务身份不进入文件内容或推理输入。
    const key = createHash('sha256').update(JSON.stringify([goal, run, scenario])).digest('hex');
    try { writeFileSync(join(dir, key), '', { flag: 'wx' }); sampled++; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  }
  return { sampled };
}
