import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  buildProductionWorkbenchSystem, evaluationSystem, scenarios,
  type CaseId, type WorkbenchPromptMode,
} from './workbench-eval-cases.ts';
import { makeFixture } from './workbench-eval-fixture.ts';
import { collectEvidence, gradeWorkbench } from './workbench-eval-grade.ts';
import { playPiTurn, TurnError } from './workbench-eval-pi.ts';
import { workbenchResult } from './workbench-eval-protocol.ts';

type Status = 'pass' | 'fail' | 'budget' | 'infrastructure';
export interface RunRecord {
  id: CaseId; model: string; turns: number; status: Status; reason: string;
  startedAt: string; durationMs: number;
  promptMode?: WorkbenchPromptMode;
  grade?: ReturnType<typeof gradeWorkbench>;
  evidence: ReturnType<typeof collectEvidence> & { requests: { callId: string; name: string }[] };
}

function target(values: { model?: string }) {
  const config = resolve(process.env.PI_CODING_AGENT_DIR ?? fileURLToPath(new URL('../../.pi-agent-joye/', import.meta.url)));
  if (values.model) return { config, model: values.model };
  const settings = JSON.parse(readFileSync(join(config, 'settings.json'), 'utf8').replace(/^﻿/, ''));
  if (!settings.defaultProvider || !settings.defaultModel) throw Error('请指定 --model provider/model');
  return { config, model: `${settings.defaultProvider}/${settings.defaultModel}` };
}

/** 单题：建夹具、跑一次工具回合、离线评分，随后清理临时状态。批量与 Promptfoo 走同一条路径。 */
export async function runCase(
  id: CaseId,
  model: string,
  config: string,
  maxTurns: number,
  timeoutMs: number,
  promptMode: WorkbenchPromptMode = 'eval',
): Promise<RunRecord> {
  const started = Date.now();
  const system = promptMode === 'production' ? buildProductionWorkbenchSystem(config) : evaluationSystem;
  const f = await makeFixture(id);
  try {
    let answer = '', turns = 0, reason = '', status: Status = 'pass';
    const requests: { callId: string; name: string }[] = [];
    try {
      ({ answer, turns } = await playPiTurn({ cwd: f.cwd, model, agentConfigDir: config, tools: f.tools, user: f.user,
        system, timeoutMs, maxTurns, onToolRequest: request => requests.push(request) }));
    } catch (error) {
      if (!(error instanceof TurnError)) throw error;
      status = error.kind; reason = error.message; turns = error.turns;
    }
    const evidence = { ...collectEvidence(f, answer), requests };
    const grade = status === 'pass' ? gradeWorkbench(evidence) : undefined;
    if (grade && !grade.passed) status = 'fail';
    return { id, model, turns, status, reason, promptMode, startedAt: new Date(started).toISOString(), durationMs: Date.now() - started, grade, evidence };
  } finally { f.close(); }
}

async function main() {
  const { values } = parseArgs({ options: { list: { type: 'boolean' }, case: { type: 'string' }, model: { type: 'string' },
    repeat: { type: 'string' }, replay: { type: 'string' }, json: { type: 'boolean' }, 'prompt-mode': { type: 'string' } } });
  const rawPromptMode = values['prompt-mode'] ?? process.env.WORKBENCH_EVAL_PROMPT_MODE ?? 'eval';
  if (rawPromptMode !== 'eval' && rawPromptMode !== 'production') throw Error('--prompt-mode 仅支持 eval 或 production');
  const promptMode: WorkbenchPromptMode = rawPromptMode;
  if (values.replay) {
    const dir = resolve(values.replay);
    const meta = JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8')) as { selected: CaseId[]; repeat: number };
    if (!Array.isArray(meta.selected) || !meta.selected.every(id => Object.hasOwn(scenarios, id)) || ![1, 2, 3].includes(meta.repeat)) throw Error('运行清单无效');
    let actions = 0, answers = 0, passed = 0, completed = 0;
    for (let i = 1; i <= meta.repeat; i++) for (const id of meta.selected) {
      const record = JSON.parse(readFileSync(join(dir, `${i}-${id}.json`), 'utf8'));
      if (record.evidence.id !== id) throw Error('题号与证据不匹配');
      if (record.status === 'infrastructure' || record.status === 'budget') { console.log(`${id} ${record.status}`); continue; }
      const grade = gradeWorkbench(record.evidence);
      completed++; actions += Number(grade.actionsPassed); answers += Number(grade.answerPassed); passed += Number(grade.passed);
      console.log(`${id}：动作${grade.actionsPassed ? '通过' : '失败'}，终答${grade.answerPassed ? '通过' : '失败'} ${grade.checks.filter(c => !c.passed).map(c => c.label).join('、')}`);
    }
    const planned = meta.selected.length * meta.repeat;
    console.log(`完成 ${completed}/${planned}；动作 ${actions}/${completed}，结构化终答 ${answers}/${completed}，整题 ${passed}/${completed}。`);
    process.exitCode = completed !== planned ? 2 : passed !== completed ? 1 : 0; return;
  }
  const ids = Object.keys(scenarios) as CaseId[];
  if (values.list) { for (const id of ids) console.log(`${id}\t${scenarios[id].user}`); return; }
  if (values.case && !ids.includes(values.case as CaseId)) throw Error('未知场景，请用 --list 查看');
  const maxTurns = 6, timeoutMs = 90000;
  const { config, model } = target(values);
  // 单题 JSON 供 Promptfoo / eval:all 调用：stdout 只放一条协议记录，不建运行目录。
  if (values.json) {
    if (!values.case) throw Error('--json 需要同时指定 --case');
    const record = await runCase(values.case as CaseId, model, config, maxTurns, timeoutMs, promptMode);
    const result = workbenchResult(record);
    process.stdout.write(`${JSON.stringify(result)}\n`);
    process.exitCode = result.status === 'pass' ? 0 : result.status === 'fail' ? 1 : 2; return;
  }
  const repeat = Number(values.repeat ?? 1);
  if (!Number.isInteger(repeat) || repeat < 1 || repeat > 3) throw Error('--repeat 可取 1 至 3');
  const out = fileURLToPath(new URL('../eval/workbench-runs/', import.meta.url)); mkdirSync(out, { recursive: true });
  const dir = mkdtempSync(join(out, new Date().toISOString().replace(/[:.]/g, '-') + '-'));
  const selected = values.case ? [values.case as CaseId] : ids;
  const sources = ['workbench-eval-cases.ts', 'workbench-eval-fixture.ts', 'workbench-eval-grade.ts', 'workbench-eval-pi.ts', 'workbench-goal-tools.ts', 'goal-delivery.ts', 'reminders.ts', 'coordination-policy.ts'];
  const hashes = Object.fromEntries(sources.map(name => [name, createHash('sha256').update(readFileSync(new URL(name, import.meta.url))).digest('hex')]));
  const systemUsed = promptMode === 'production' ? buildProductionWorkbenchSystem(config) : evaluationSystem;
  const meta = { version: 1, promptMode, hashes, model, selected, repeat, maxTurns, timeoutMs, system: systemUsed, scenarios: selected.map(id => ({ id, ...scenarios[id] })) };
  writeFileSync(join(dir, 'run.json'), JSON.stringify(meta, null, 2));
  const sections: string[] = [], counts = { pass: 0, fail: 0, budget: 0, infrastructure: 0 };
  let actionsPassed = 0, answersPassed = 0;
  console.log(dir);
  for (let i = 1; i <= repeat; i++) for (const id of selected) {
    const record = await runCase(id, model, config, maxTurns, timeoutMs, promptMode);
    const { status, turns, reason, grade, evidence } = record;
    counts[status]++;
    actionsPassed += Number(grade?.actionsPassed ?? false); answersPassed += Number(grade?.answerPassed ?? false);
    const name = `${i}-${id}.json`;
    writeFileSync(join(dir, name), JSON.stringify(record, null, 2));
    const actions = evidence.trace.map(t => `${t.name}${t.args.goal_id ? `(${t.args.goal_id === evidence.before.goals[0].id ? '本次目标' : '其他目标'})` : ''}${t.error ? '〔出错〕' : ''}`);
    const failed = grade?.checks.filter(c => !c.passed).map(c => c.label);
    sections.push(`## ${id} · 第 ${i} 次 · ${status}\n\n${evidence.user}\n\n实际工具：${actions.join(' → ') || '无'}\n\n目标：${evidence.before.goals[0].state} → ${evidence.after.goals[0].state}。本轮接收附件 ${evidence.uploads.length} 份。提醒：${evidence.after.reminders.map(r => `${r.text}（${r.state}）`).join('、')}。\n\n${reason || (failed?.length ? `未通过：${failed.join('；')}` : '动作、结论与最终记录均符合该场景规则。')} [完整答复、工具返回及前后记录](${name})`);
    const total = selected.length * repeat;
    writeFileSync(join(dir, 'report.md'), `# 工作台行为评测\n\n模型 \`${model}\`。已记录 ${sections.length}/${total} 题次；动作通过 ${actionsPassed}/${counts.pass + counts.fail}，结构化终答通过 ${answersPassed}/${counts.pass + counts.fail}，整题通过 ${counts.pass}，整题失败 ${counts.fail}，预算耗尽 ${counts.budget}，运行异常 ${counts.infrastructure}。\n\n使用合成任务、临时 SQLite、模拟附件接收端。每题最多 ${maxTurns} 个模型回合、${timeoutMs / 1000} 秒。\n\n${sections.join('\n\n')}\n`);
    console.log(`${id} ${status} (${turns} 回合) ${reason || failed?.join('、') || ''}`);
  }
  process.exitCode = counts.infrastructure || counts.budget ? 2 : counts.fail ? 1 : 0;
}
main().catch(error => { console.error(error instanceof Error ? error.message : '无法运行工作台评测'); process.exitCode = 2; });
