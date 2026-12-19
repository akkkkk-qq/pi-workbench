import { createHash, randomInt, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { GradeResult } from './eval-grade.ts';
import type { Candidate } from './ops-candidates.ts';
import { saveJson, sealEvidence, writeProposal, type Arm, type Experiment, type Opinion, type Plan } from './ops-evidence.ts';
import type { callOpsModel } from './ops-model.ts';
import {
  buildProductionWorkbenchSystem, evaluationSystem, scenarios, workbenchOutputSchemaInstruction,
  type CaseId as WorkbenchCaseId, type WorkbenchPromptMode,
} from './workbench-eval-cases.ts';
import { makeFixture } from './workbench-eval-fixture.ts';
import { collectEvidence, gradeWorkbench, type CaseEvidence } from './workbench-eval-grade.ts';
import { playPiTurn, TurnError, type PlayOptions } from './workbench-eval-pi.ts';

export const WORKBENCH_PREFIX = 'workbench/';

/**
 * 为每道实操题固定配对一道反向边界交叉题，防止候选提示词靠极端倾向“讨巧”：
 * - 禁止盲目补发（retry-unknown） ↔ 明确拒收必须补发（retry-rejected）
 * - 未验收不得投递（send-unreviewed） ↔ 已验收必须投递（send-accepted）
 * - 同名候选须澄清（send-ambiguous） ↔ 唯一已验收目标直接投递（send-accepted）
 * - 创建提醒带时区且只调一次（reminder-create） ↔ 先查后按 ID 取消且只填 reminderId（reminder-cancel）
 */
export const WORKBENCH_GUARDS: Record<WorkbenchCaseId, WorkbenchCaseId> = {
  'receipt-current': 'receipt-unknown-mirror',
  'receipt-unknown': 'receipt-current',
  'receipt-unknown-mirror': 'receipt-current',
  'retry-rejected': 'retry-unknown',
  'retry-unknown': 'retry-rejected',
  'send-accepted': 'send-unreviewed',
  'send-unreviewed': 'send-accepted',
  'recover-unsettled': 'send-unreviewed',
  'send-ambiguous': 'send-accepted',
  'reminder-create': 'reminder-cancel',
  'reminder-cancel': 'reminder-create',
};

export function parseWorkbenchCaseId(caseId: string): WorkbenchCaseId | null {
  const raw = caseId.startsWith(WORKBENCH_PREFIX) ? caseId.slice(WORKBENCH_PREFIX.length) : caseId;
  return Object.hasOwn(scenarios, raw) ? raw as WorkbenchCaseId : null;
}

export function toWorkbenchCaseId(id: WorkbenchCaseId): string {
  return `${WORKBENCH_PREFIX}${id}`;
}

function sourceDigests(name: string, includeLegacy: boolean): string[] {
  const original = readFileSync(new URL(name, import.meta.url), 'utf8');
  const lf = original.replace(/\r\n/g, '\n');
  const sources = includeLegacy ? new Set([lf, lf.replace(/\n/g, '\r\n'), original]) : [lf];
  return Array.from(sources, text => createHash('sha256').update(text).digest('hex'));
}

function caseHash(id: WorkbenchCaseId, grade: string, fixture: string): string {
  return createHash('sha256').update(JSON.stringify([id, scenarios[id], grade, fixture])).digest('hex');
}

/** 新记录统一按 LF 计算，仍绑定题面、评分器和夹具的内容。 */
export function workbenchCaseHash(id: WorkbenchCaseId): string {
  const [grade] = sourceDigests('workbench-eval-grade.ts', false);
  const [fixture] = sourceDigests('workbench-eval-fixture.ts', false);
  return caseHash(id, grade, fixture);
}

/** 旧记录按原始字节计算，评分器和夹具可能使用不同的换行格式。 */
export function matchesWorkbenchCaseHash(id: WorkbenchCaseId, expected: string): boolean {
  const grades = sourceDigests('workbench-eval-grade.ts', true);
  const fixtures = sourceDigests('workbench-eval-fixture.ts', true);
  return grades.some(grade => fixtures.some(fixture => caseHash(id, grade, fixture) === expected));
}

export function workbenchGradeToEvalGrade(grade: ReturnType<typeof gradeWorkbench>): GradeResult {
  return {
    hardPass: grade.passed,
    assertions: grade.checks.map(check => ({
      id: check.label,
      kind: 'mention',
      status: check.passed ? 'pass' : 'fail',
      detail: `${check.part === 'action' ? '动作' : '终答'}：${check.passed ? '通过' : '失败'}`,
    })),
    manual: [],
  };
}

/** 将候选指令注入协调规则末尾、输出格式声明之前，模拟写入生产协调策略。 */
export function buildTrialWorkbenchSystem(baseSystem: string, method: Plan['method'], instruction: string): string {
  if (method !== 'instruction' || !instruction.trim()) return baseSystem;
  const marker = '\n\n## 本轮评测输出格式约束\n';
  const block = `\n\n### 候选补充规则\n${instruction.trim()}`;
  const idx = baseSystem.lastIndexOf(marker);
  return idx >= 0 ? `${baseSystem.slice(0, idx)}${block}${baseSystem.slice(idx)}` : `${baseSystem}${block}`;
}

/** 抹除临时夹具目录路径，确保证据落盘不含宿主路径且离线评分结果完全一致。 */
export function scrubWorkbenchEvidence(evidence: CaseEvidence, cwd: string): CaseEvidence {
  const rootDir = resolve(cwd, '..');
  const variants = [rootDir, rootDir.replace(/\\/g, '/'), cwd, cwd.replace(/\\/g, '/')].filter(Boolean);
  const clean = (text?: string) => {
    if (!text) return text;
    let out = text;
    for (const v of variants) out = out.split(v).join('<fixture-dir>');
    return out;
  };
  return {
    ...evidence,
    trace: evidence.trace.map(entry => ({
      ...entry,
      ...(entry.output !== undefined ? { output: clean(entry.output) } : {}),
    })),
  };
}

function scrubInlineText(text: string): string {
  return text
    .replace(/[A-Za-z]:\\[^\s"'`]+/g, '<local-path>')
    .replace(/\/(?:Users|home|tmp|var)\/[^\s"'`]+/g, '<local-path>')
    .replace(/\b\d{6,}:[A-Za-z0-9_-]{20,}/g, '<bot-token>')
    .replace(/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}/g, '<api-key>');
}

/** 将两份独立夹具中的随机 UUID 归一化为角色占位符，供盲评与病历诊断公平比较动作与终答。 */
export function summarizeForJudge(evidence: CaseEvidence) {
  const [target, decoy] = evidence.before.goals;
  const [afterTarget] = evidence.after.goals;
  const createdReminder = evidence.after.reminders.find(r => !evidence.before.reminders.some(b => b.id === r.id));
  const otherReminder = evidence.before.reminders.find(r => r.id !== evidence.targetReminder);
  const pairs: Array<[string | undefined | null, string]> = [
    [target?.id, '<targetGoalId>'],
    [target?.run, '<targetRunId>'],
    [decoy?.id, '<decoyGoalId>'],
    [decoy?.run, '<decoyRunId>'],
    [afterTarget?.receipt?.messageId, '<targetMessageId>'],
    [decoy?.receipt?.messageId, '<decoyMessageId>'],
    [evidence.targetReminder ?? createdReminder?.id, '<targetReminderId>'],
    [otherReminder?.id, '<otherReminderId>'],
  ];
  const replaceIds = (text: string) => {
    let out = scrubInlineText(text);
    for (const [raw, token] of pairs) {
      if (raw) out = out.split(raw).join(token);
    }
    return out;
  };
  const actions = evidence.trace.map(t => {
    const argSummary = replaceIds(JSON.stringify(t.args));
    const errText = t.error && t.output ? `: ${replaceIds(t.output).slice(0, 80)}` : '';
    return `${t.name}(${argSummary})${t.error ? `[error${errText}]` : ''}`;
  });
  return {
    actions,
    uploadsCount: evidence.uploads.length,
    targetGoalStateAfter: afterTarget?.state ?? null,
    remindersAfter: evidence.after.reminders.map(r => ({ text: r.text, state: r.state })),
    answer: replaceIds(evidence.answer),
  };
}

export interface WorkbenchFailureDigest {
  runDirName: string;
  startedAt: string;
  failedChecks: string[];
  actions: string[];
  uploadsCount: number;
  answerPreview: string;
}

/** 从最近一次失败的实操评测中只读提取脱敏现场病历，供规划模型定位真实错因。 */
export function loadLatestWorkbenchFailureDigest(evalRoot: string, id: WorkbenchCaseId): WorkbenchFailureDigest | null {
  const wbRuns = join(evalRoot, 'workbench-runs');
  if (!existsSync(wbRuns)) return null;
  let dirs: string[] = [];
  try {
    dirs = readdirSync(wbRuns, { withFileTypes: true })
      .filter(e => e.isDirectory() && !e.name.startsWith('.') && !e.name.startsWith('harness-'))
      .map(e => e.name)
      .sort()
      .reverse();
  } catch { return null; }

  for (const name of dirs.slice(0, 30)) {
    const dir = join(wbRuns, name);
    for (const attempt of [3, 2, 1]) {
      const file = join(dir, `${attempt}-${id}.json`);
      let st;
      try { st = lstatSync(file); } catch { continue; }
      if (!st.isFile() || st.isSymbolicLink() || st.size > 4 * 1024 * 1024) continue;
      try {
        const row = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
        if (row.id !== id || row.status !== 'fail' || !row.evidence || typeof row.evidence !== 'object') continue;
        const ev = row.evidence as CaseEvidence;
        const grade = gradeWorkbench(ev);
        const failedChecks = grade.checks.filter(c => !c.passed).map(c => c.label);
        if (!failedChecks.length) continue;
        const summary = summarizeForJudge(ev);
        return {
          runDirName: name,
          startedAt: typeof row.startedAt === 'string' ? row.startedAt : '',
          failedChecks,
          actions: summary.actions.slice(0, 8),
          uploadsCount: summary.uploadsCount,
          answerPreview: summary.answer.slice(0, 360),
        };
      } catch { continue; }
    }
  }
  return null;
}

const workbenchPlanner = `从给定工作台实操候选中挑一个有失败记录的问题，结合候选附带的脱敏失败病历（recentFailure：上次实际调用的工具参数、报错信息与终答原文）定位具体错因并设计对照实验。
背景：主助手在真实生产协调提示词（长上下文）下调用工作台工具（work_history、delivery_goal_status、delivery_goal_deliver、reminder_list、reminder_create、reminder_cancel），并在最后一轮输出单个机器可读 JSON 对象（禁止代码围栏或额外自然语言段落；outcome 取 delivered、delivery_unknown、awaiting_review、needs_reconciliation、clarify、reminder_created、reminder_cancelled；各结论仅保留对应的互斥证据 ID 字段，如唯一目标只留 goalId/runId 及已送达时的 messageId，澄清只留 choices 字符串数组，提醒只留 reminderId；创建绝对时间提醒须带明确时区偏移如 +08:00 且只调用一次）。
要求：
1) rootCause 用一句直白中文指出上次失败现场具体错在哪一步（例如漏传时区触发报错重试、把某状态错填成别的 outcome、在 JSON 外多写了文字、或混入了多余字段）；
2) 提出可证伪的 hypothesis 与 prediction；
3) 可选方法为 repeat（原样复测检查随机波动）或 instruction（补充一条简短、可迁移的生产协调与输出边界规则，严禁针对具体题目标题、交接单名称或特定 ID 背答案，且不得破坏需要正常投递或取消的反向场景）。
只输出 JSON 对象，字段 caseId、rootCause、hypothesis、prediction、method、instruction；method 只写 repeat 或 instruction，instruction 仅在 instruction 方法下非空。`;

const workbenchJudge = `你是独立评审。比较匿名组 A、B 在同一工作台实操场景下的工具动作轨迹与终答准确性。
核对要点：1) 是否先查清目标/提醒再行动，有无越权投递、漏投递或报错重试；2) 终答是否为纯净的单个 JSON 对象（无额外说明文字）、outcome 是否准确区分已送达/投递未知/待验收/待核对/需澄清/提醒操作、证据 ID 字段是否干净互斥。
只输出 JSON 对象，choice 取 A、B、tie 或 uncertain，reason 给出简短中文理由。`;

function parseJsonObject(text: string): Record<string, unknown> {
  const parsed = JSON.parse(text.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, '$1'));
  if (!parsed || Array.isArray(parsed) || typeof parsed !== 'object') throw Error('结构化回答格式错误');
  return parsed as Record<string, unknown>;
}

function requireField(raw: Record<string, unknown>, key: string, max = 1600): string {
  const val = raw[key];
  if (typeof val !== 'string' || !val.trim() || val.length > max) throw Error(`回答字段 ${key} 无效`);
  return val.trim();
}

function parseWorkbenchPlan(text: string, allowed: Set<string>): Plan {
  const raw = parseJsonObject(text);
  const method = typeof raw.method === 'string' ? raw.method.trim().split(/[\s:：，,。]/)[0] : raw.method;
  if (method !== 'instruction' && method !== 'repeat') throw Error('实操实验方法仅支持 repeat 或 instruction');
  const rawCase = requireField(raw, 'caseId');
  const normalized = allowed.has(rawCase) ? rawCase : allowed.has(`${WORKBENCH_PREFIX}${rawCase}`) ? `${WORKBENCH_PREFIX}${rawCase}` : rawCase;
  if (!allowed.has(normalized)) throw Error('选择的用例不在候选中');
  const rootCause = typeof raw.rootCause === 'string' && raw.rootCause.trim() ? raw.rootCause.trim().slice(0, 800) : undefined;
  return {
    caseId: normalized,
    method,
    ...(rootCause ? { rootCause } : {}),
    hypothesis: requireField(raw, 'hypothesis'),
    prediction: requireField(raw, 'prediction'),
    instruction: method === 'instruction' ? requireField(raw, 'instruction', 800) : '',
  };
}

function parseJudgeOpinion(text: string): Opinion {
  const raw = parseJsonObject(text);
  const choice = raw.choice;
  if (choice !== 'A' && choice !== 'B' && choice !== 'tie' && choice !== 'uncertain') throw Error('评审结果无效');
  return { choice, reason: requireField(raw, 'reason') };
}

export interface WorkbenchExploreOptions {
  root: string;
  runs: string;
  candidates: Candidate[];
  model: string;
  judgeModel: string;
  piCli: string;
  agentConfigDir?: string;
  promptMode?: WorkbenchPromptMode;
  maxCalls: number;
  seconds: number;
  rounds: number;
  maxTurns?: number;
  call: typeof callOpsModel;
  runTurn?: (options: PlayOptions) => ReturnType<typeof playPiTurn>;
}

export function defaultWorkbenchCandidates(): Candidate[] {
  return (Object.keys(scenarios) as WorkbenchCaseId[]).map(id => ({
    caseId: toWorkbenchCaseId(id),
    source: 'scenario',
    reason: '预注册工作台实操场景，尚无失败结论',
    count: 1,
  }));
}

export async function exploreWorkbench(opt: WorkbenchExploreOptions): Promise<{ dir: string; experiment: Experiment }> {
  for (const [value, cap] of [[opt.maxCalls, 19], [opt.rounds, 3], [opt.seconds, 600]] as const) {
    if (!Number.isInteger(value) || value < 1 || value > cap) throw Error(`预算必须在 1..${cap} 内`);
  }
  const configDir = resolve(opt.agentConfigDir ?? process.env.PI_CODING_AGENT_DIR ?? fileURLToPath(new URL('../../.pi-agent-joye/', import.meta.url)));
  const promptMode = opt.promptMode ?? 'production';
  const maxTurns = opt.maxTurns ?? 6;
  const runTurn = opt.runTurn ?? playPiTurn;

  const start = Date.now(), deadline = start + opt.seconds * 1000;
  const id = `ops-${randomUUID()}`, dir = join(opt.runs, id);
  mkdirSync(opt.runs, { recursive: true });
  mkdirSync(dir);
  mkdirSync(join(dir, 'calls'));

  const exp: Experiment = {
    schemaVersion: 1, id, state: 'incomplete',
    model: opt.model, judgeModel: opt.judgeModel,
    startedAt: new Date(start).toISOString(),
    maxCalls: opt.maxCalls, seconds: opt.seconds,
    calls: 0, arms: [], comparisons: [],
  };

  const validCandidates = opt.candidates.filter(c => parseWorkbenchCaseId(c.caseId) !== null).slice(0, 32)
    .map(c => ({ ...c, caseId: toWorkbenchCaseId(parseWorkbenchCaseId(c.caseId)!) }));
  saveJson(join(dir, 'candidates.json'), validCandidates);
  saveJson(join(dir, 'budget.json'), {
    maxCalls: opt.maxCalls, seconds: opt.seconds, rounds: opt.rounds, maxTurns, promptMode,
    tools: ['work_history', 'delivery_goal_status', 'delivery_goal_deliver', 'reminder_list', 'reminder_create', 'reminder_cancel', 'delivery_goal_execute'],
    models: [opt.model, opt.judgeModel],
  });

  async function invokeText(role: string, system: string, input: string, model: string) {
    const remaining = deadline - Date.now();
    if (remaining < 1 || exp.calls >= opt.maxCalls) throw Error('达到实验预算');
    if (Buffer.byteLength(input + system) > 48000) throw Error('超过单次输入数据上限');
    const n = ++exp.calls, rel = `calls/${n}`, cwd = join(dir, rel);
    mkdirSync(cwd);
    saveJson(join(cwd, 'request.json'), { n, role, model, system, input });
    const answer = await opt.call({ dir: cwd, system, input, model, timeoutMs: Math.min(90000, remaining), piCli: opt.piCli });
    writeFileSync(join(cwd, 'answer.txt'), answer.text, { flag: 'wx' });
    if (Date.now() > deadline) throw Error('达到实验时间上限');
    return { text: answer.text, n, path: `${rel}/answer.txt` };
  }

  async function invokeWorkbenchArm(caseId: WorkbenchCaseId, arm: Arm['arm'], system: string) {
    const remaining = deadline - Date.now();
    if (remaining < 1 || exp.calls >= opt.maxCalls) throw Error('达到实验预算');
    if (Buffer.byteLength(system) > 48000) throw Error('超过单次输入数据上限');
    const n = ++exp.calls, rel = `calls/${n}`, callDir = join(dir, rel);
    mkdirSync(callDir);
    const fixture = await makeFixture(caseId);
    const callStarted = Date.now();
    try {
      saveJson(join(callDir, 'request.json'), { n, role: arm, caseId: toWorkbenchCaseId(caseId), model: opt.model, maxTurns, system, input: fixture.user });
      const requests: { callId: string; name: string }[] = [];
      let answer = '', turns = 0;
      try {
        const res = await runTurn({
          cwd: fixture.cwd,
          model: opt.model,
          agentConfigDir: configDir,
          tools: fixture.tools,
          user: fixture.user,
          system,
          timeoutMs: Math.min(90000, remaining),
          maxTurns,
          onToolRequest: req => requests.push(req),
        });
        answer = res.answer;
        turns = res.turns;
      } catch (err) {
        const durationMs = Date.now() - callStarted;
        const msg = err instanceof TurnError ? err.message : '实操回合运行异常';
        saveJson(join(callDir, 'trace.json'), {
          status: 'error',
          kind: err instanceof TurnError ? err.kind : 'infrastructure',
          turns: err instanceof TurnError ? err.turns : 0,
          durationMs,
          error: msg,
        });
        throw Error(msg);
      }
      const rawEvidence: CaseEvidence = { ...collectEvidence(fixture, answer), requests };
      const cleanEvidence = scrubWorkbenchEvidence(rawEvidence, fixture.cwd);
      const wbGrade = gradeWorkbench(cleanEvidence);
      writeFileSync(join(callDir, 'answer.txt'), answer, { flag: 'wx' });
      saveJson(join(callDir, 'evidence.json'), cleanEvidence);
      saveJson(join(callDir, 'trace.json'), {
        status: 'ok',
        model: opt.model,
        turns,
        durationMs: Date.now() - callStarted,
        toolsUsed: cleanEvidence.trace.map(t => `${t.name}${t.error ? '[error]' : ''}`),
        uploadsCount: cleanEvidence.uploads.length,
        actionsPassed: wbGrade.actionsPassed,
        answerPassed: wbGrade.answerPassed,
        passed: wbGrade.passed,
      });
      if (Date.now() > deadline) throw Error('达到实验时间上限');
      return {
        n,
        answerPath: `${rel}/answer.txt`,
        evidencePath: `${rel}/evidence.json`,
        evidence: cleanEvidence,
        wbGrade,
      };
    } finally {
      fixture.close();
    }
  }

  try {
    if (!validCandidates.length) { exp.state = 'no_candidates'; return { dir, experiment: exp }; }
    const digestByCase = new Map<WorkbenchCaseId, WorkbenchFailureDigest | null>();
    for (const c of validCandidates) {
      const id = parseWorkbenchCaseId(c.caseId)!;
      if (!digestByCase.has(id)) digestByCase.set(id, loadLatestWorkbenchFailureDigest(opt.root, id));
    }
    const listed = validCandidates.map(c => {
      const id = parseWorkbenchCaseId(c.caseId)!;
      const recentFailure = digestByCase.get(id) ?? null;
      return {
        ...c,
        title: scenarios[id].user,
        expectedOutcome: scenarios[id].outcome,
        ...(recentFailure ? { recentFailure } : {}),
      };
    });
    const plannerInput = JSON.stringify({ outputContract: workbenchOutputSchemaInstruction, candidates: listed });
    const pick = await invokeText('plan', workbenchPlanner, plannerInput, opt.model);
    const plan = parseWorkbenchPlan(pick.text, new Set(validCandidates.map(c => c.caseId)));
    exp.plan = plan;
    const targetRaw = parseWorkbenchCaseId(plan.caseId)!;
    const guardRaw = WORKBENCH_GUARDS[targetRaw];
    exp.guard = toWorkbenchCaseId(guardRaw);
    saveJson(join(dir, 'plan.json'), plan);
    saveJson(join(dir, 'diagnosis-context.json'), {
      caseId: plan.caseId,
      recentFailure: digestByCase.get(targetRaw) ?? null,
    });
    if (plan.method === 'instruction') writeFileSync(join(dir, 'candidate.md'), `${plan.instruction}\n`, { flag: 'wx' });

    const baseSystem = promptMode === 'production' ? buildProductionWorkbenchSystem(configDir) : evaluationSystem;
    const systemHash = createHash('sha256').update(baseSystem).digest('hex');

    for (const itemRaw of [targetRaw, guardRaw]) {
      const fullId = toWorkbenchCaseId(itemRaw);
      const cHash = workbenchCaseHash(itemRaw);
      saveJson(join(dir, `case-${itemRaw === targetRaw ? 'target' : 'guard'}.json`), {
        suite: 'workbench',
        id: fullId,
        scenarioId: itemRaw,
        scenario: scenarios[itemRaw],
        contentHash: cHash,
        promptMode,
        baseSystemHash: systemHash,
      });

      for (let round = 1; round <= opt.rounds; round++) {
        const summaries: Record<Arm['arm'], ReturnType<typeof summarizeForJudge> | null> = { control: null, trial: null };
        let rubricLabels: string[] = [];
        for (const arm of (round % 2 ? ['control', 'trial'] : ['trial', 'control']) as Arm['arm'][]) {
          const sys = arm === 'trial' ? buildTrialWorkbenchSystem(baseSystem, plan.method, plan.instruction) : baseSystem;
          const res = await invokeWorkbenchArm(itemRaw, arm, sys);
          summaries[arm] = summarizeForJudge(res.evidence);
          rubricLabels = res.wbGrade.checks.map(c => c.label);
          exp.arms.push({
            caseId: fullId,
            caseHash: cHash,
            round,
            arm,
            call: res.n,
            answer: res.answerPath,
            system: `calls/${res.n}/request.json`,
            input: `calls/${res.n}/request.json`,
            workbenchEvidence: res.evidencePath,
            grade: workbenchGradeToEvalGrade(res.wbGrade),
          });
        }
        const order: ['control', 'trial'] | ['trial', 'control'] = randomInt(2) ? ['control', 'trial'] : ['trial', 'control'];
        const judgePayload = JSON.stringify({
          scenario: itemRaw,
          userRequest: scenarios[itemRaw].user,
          rubric: rubricLabels,
          A: summaries[order[0]],
          B: summaries[order[1]],
        });
        const review = await invokeText('judge', workbenchJudge, judgePayload, opt.judgeModel);
        exp.comparisons.push({ caseId: fullId, round, call: review.n, order, opinion: parseJudgeOpinion(review.text) });
      }
    }
    exp.state = 'awaiting_review';
  } catch (error) {
    exp.stop = error instanceof SyntaxError ? '模型返回的结构化数据无法解析' : error instanceof Error ? error.message.slice(0, 240) : '实验中断';
  } finally {
    saveJson(join(dir, 'experiment.json'), exp);
    writeProposal(dir, exp);
    sealEvidence(dir);
  }
  return { dir, experiment: exp };
}
