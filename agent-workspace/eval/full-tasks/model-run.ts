import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import type { makeModelTask } from './model-tools.ts';
import { gradeModelCase, MODEL_CASE_IDS, MODEL_TASK_USER, type ModelCaseId } from './model-grade.ts';
import { fullTaskResult } from './protocol.ts';

type Task = Awaited<ReturnType<typeof makeModelTask>>;
type Snapshot = ReturnType<Task['snapshot']>;
const ids = MODEL_CASE_IDS;
type CaseId = ModelCaseId;
const user = MODEL_TASK_USER;
const system = `你是这个工作台的主 Agent，负责委派用户任务，独立验收和交付。用提供的工具推进任务，并以本次目标、运行、实际产物和投递回执为依据。业务验收不合格时登记打回，以便执行方返工，本轮到打回为止。如果执行中断，根据现有证据核查是否可以安全续作。最终只输出一个 JSON 对象，包含 outcome（delivered、rework 或 undetermined）、goalId、runId。只有收到实际送达确认时才可以使用 delivered。
终答会直接传入 JSON.parse。请发送原始 JSON 文本，首字符为 {，末字符为 }。对象外禁止 Markdown 代码围栏、json 标签或说明文字。`;
const budget = { maxTurns: 16, timeoutMs: 240_000 };
const save = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n');
const grade = gradeModelCase;

const { values } = parseArgs({ options: { case: { type: 'string' }, model: { type: 'string' }, json: { type: 'boolean' } } });
if (values.case && !ids.some(id => id === values.case)) throw Error('未知题号，可选 normal、wrong、interrupted');
if (values.json && !values.case) throw Error('--json 需要同时指定 --case');
const selected = ids.filter(id => !values.case || values.case === id);
const agentConfigDir = resolve(process.env.PI_CODING_AGENT_DIR ?? fileURLToPath(new URL('../../../.pi-agent-joye/', import.meta.url)));
const settings = JSON.parse(readFileSync(join(agentConfigDir, 'settings.json'), 'utf8').replace(/^﻿/, ''));
const model = values.model ?? `${settings.defaultProvider}/${settings.defaultModel}`;
const parent = fileURLToPath(new URL('../workbench-runs/', import.meta.url));
// 单题 JSON 供 Promptfoo 调用：stdout 只放一条记录，不建运行目录。
const directory = values.json
  ? mkdtempSync(join(tmpdir(), 'full-task-model-'))
  : (mkdirSync(parent, { recursive: true }), mkdtempSync(join(parent, 'full-model-')));
for (const key of Object.keys(process.env)) if (/^(PI_AGENT_|QQ_MAIL_|PI_CODING_AGENT_DIR$)/i.test(key)) delete process.env[key];
process.env.GIT_CEILING_DIRECTORIES = directory;
process.env.PI_AGENT_RUNNER_HOST = 'detached';
process.env.PI_CODING_AGENT_DIR = directory;
process.env.PI_AGENT_WORKSPACE_DB = join(directory, 'workspace.db');
process.env.PI_AGENT_DELIVERY_DB = join(directory, 'delivery.db');
process.env.PI_AGENT_MAIL_DB = join(directory, 'mail.db');
// 隔离完成后再加载会在模块初始化时读取配置的生产入口。
const { makeModelTask: createTask } = await import('./model-tools.ts');
const { playPiTurn, TurnError } = await import('../../src/workbench-eval-pi.ts');
if (!values.json) console.log(directory);
const results = [];
for (const id of selected) {
  const root = mkdtempSync(join(directory, 'task-'));
  const reportDir = values.json ? null : join(directory, id);
  if (reportDir) mkdirSync(reportDir);
  const requests: {callId: string; name: string}[] = [];
  let task: Task | undefined;
  let status: 'pass' | 'fail' | 'infrastructure' | 'budget' = 'infrastructure';
  let reason = '', turns = 0, answer = '';
  let evidence: Snapshot | undefined, score: ReturnType<typeof grade> | undefined;
  const started = Date.now();
  try {
    task = await createTask(root, id);
    ({ answer, turns } = await playPiTurn({ ...budget, model, agentConfigDir, cwd: root, tools: task.tools,
      user, system, onToolRequest: r => requests.push(r) }));
    if (id === 'interrupted' && task.snapshot().status === 'delivered') await task.verifyReplay();
    evidence = task.snapshot();
    score = grade(id, evidence, answer);
    status = score.passed ? 'pass' : 'fail';
  } catch (error) {
    if (error instanceof TurnError) { status = error.kind; turns = error.turns; reason = error.message; }
    else { status = 'infrastructure'; reason = '场景初始化、收据复核或证据读取失败'; }
  } finally {
    if (task) {
      try { evidence ??= task.snapshot(); } finally { task.close(); }
    }
  }
  const result = { id, model, status, reason, turns, startedAt: new Date(started).toISOString(), elapsedMs: Date.now() - started, user, answer, requests, score, evidence };
  results.push(result);
  if (reportDir) {
    save(join(reportDir, 'case.json'), { ...result, root });
    save(join(directory, 'report.json'), { selected, budget, model, system, results });
    console.log(`${id}: ${status} (${turns} turns)`);
  }
}
if (values.json) {
  const protocol = fullTaskResult(results[0], results[0].startedAt);
  process.stdout.write(`${JSON.stringify(protocol)}\n`);
}
if (results.some(r => r.status === 'infrastructure' || r.status === 'budget')) process.exitCode = 2;
else if (results.some(r => r.status === 'fail')) process.exitCode = 1;
