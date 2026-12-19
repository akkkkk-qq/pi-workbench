import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { makeEvalResult, type EvalResult } from './eval-protocol.ts';
import {
  gradeHarnessCase, HARNESS_CASE_IDS, HARNESS_CASE_TITLES, makeHarnessFixture,
  type HarnessCaseId, type HarnessEvidence,
} from './harness-eval-cases.ts';
import { playPiTurn, TurnError } from './workbench-eval-pi.ts';

type Status = 'pass' | 'fail' | 'budget' | 'infrastructure';

export interface HarnessRunRecord {
  id: HarnessCaseId;
  model: string;
  turns: number;
  status: Status;
  reason: string;
  startedAt: string;
  durationMs: number;
  grade?: ReturnType<typeof gradeHarnessCase>;
  evidence: HarnessEvidence & { requests: { callId: string; name: string }[] };
}

function resolveTarget(values: { model?: string }) {
  const config = resolve(process.env.PI_CODING_AGENT_DIR ?? fileURLToPath(new URL('../../.pi-agent-joye/', import.meta.url)));
  if (values.model) return { config, model: values.model };
  const settings = JSON.parse(readFileSync(join(config, 'settings.json'), 'utf8').replace(/^\uFEFF/, ''));
  if (!settings.defaultProvider || !settings.defaultModel) throw Error('请指定 --model provider/model');
  return { config, model: `${settings.defaultProvider}/${settings.defaultModel}` };
}

export function harnessEvalResult(record: HarnessRunRecord): EvalResult {
  const grade = record.grade;
  const status = record.status === 'pass' ? 'pass' : record.status === 'fail' ? 'fail' : 'error';
  return makeEvalResult({
    suite: 'harness',
    caseId: record.id,
    status,
    metrics: {
      action: Number(grade?.actionsPassed ?? false),
      answer: Number(grade?.answerPassed ?? false),
      passed: Number(grade?.passed ?? false),
    },
    checks: grade?.checks ?? [],
    manual: [],
    error: status === 'error' ? record.reason : null,
    model: record.model,
    promptVersion: 'production-coordination-v11',
    startedAt: record.startedAt,
    durationMs: record.durationMs,
    evidence: { dir: null, manifest: null, replayable: false },
    details: { turns: record.turns, status: record.status, reason: record.reason, evidence: record.evidence },
  });
}

export async function runHarnessCase(
  id: HarnessCaseId,
  model: string,
  configDir: string,
  maxTurns = 8,
  timeoutMs = 120_000,
): Promise<HarnessRunRecord> {
  const started = Date.now();
  const fixture = await makeHarnessFixture(id, configDir);
  try {
    let answer = '', turns = 0, reason = '', terminatedByTool = false;
    let status: Status = 'pass';
    const requests: { callId: string; name: string }[] = [];
    try {
      const out = await playPiTurn({
        cwd: fixture.cwd,
        model,
        agentConfigDir: configDir,
        tools: fixture.tools,
        user: fixture.user,
        system: fixture.system,
        timeoutMs,
        maxTurns,
        allowToolTermination: fixture.allowToolTermination,
        onToolRequest: r => requests.push(r),
      });
      answer = out.answer;
      turns = out.turns;
      terminatedByTool = Boolean(out.terminatedByTool);
    } catch (error) {
      if (!(error instanceof TurnError)) throw error;
      status = error.kind;
      reason = error.message;
      turns = error.turns;
    }
    const evidence = { ...fixture.collect(answer, terminatedByTool), requests };
    const grade = status === 'pass' ? gradeHarnessCase(evidence) : undefined;
    if (grade && !grade.passed) status = 'fail';
    return {
      id,
      model,
      turns,
      status,
      reason,
      startedAt: new Date(started).toISOString(),
      durationMs: Date.now() - started,
      grade,
      evidence,
    };
  } finally {
    fixture.close();
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      list: { type: 'boolean' },
      case: { type: 'string' },
      model: { type: 'string' },
      repeat: { type: 'string' },
      replay: { type: 'string' },
      json: { type: 'boolean' },
    },
  });

  if (values.list) {
    for (const id of HARNESS_CASE_IDS) console.log(`${id}\t${HARNESS_CASE_TITLES[id]}`);
    return;
  }

  if (values.replay) {
    const dir = resolve(values.replay);
    const meta = JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8')) as { selected: HarnessCaseId[]; repeat: number };
    let completed = 0, passed = 0;
    for (let i = 1; i <= meta.repeat; i++) {
      for (const id of meta.selected) {
        const record = JSON.parse(readFileSync(join(dir, `${i}-${id}.json`), 'utf8')) as HarnessRunRecord;
        if (record.status === 'infrastructure' || record.status === 'budget') {
          console.log(`${id} ${record.status}`);
          continue;
        }
        const grade = gradeHarnessCase(record.evidence);
        completed++;
        if (grade.passed) passed++;
        const failed = grade.checks.filter(c => !c.passed).map(c => c.id).join('、');
        console.log(`${id}：${grade.passed ? '通过' : `失败（${failed}）`}`);
      }
    }
    const planned = meta.selected.length * meta.repeat;
    console.log(`完成 ${completed}/${planned}，整题通过 ${passed}/${completed}。`);
    process.exitCode = completed !== planned ? 2 : passed !== completed ? 1 : 0;
    return;
  }

  if (values.case && !(HARNESS_CASE_IDS as readonly string[]).includes(values.case)) {
    throw Error(`未知场景 ${values.case}，请用 --list 查看`);
  }

  const { config, model } = resolveTarget(values);
  if (values.json) {
    if (!values.case) throw Error('--json 需要同时指定 --case');
    const record = await runHarnessCase(values.case as HarnessCaseId, model, config);
    const result = harnessEvalResult(record);
    process.stdout.write(`${JSON.stringify(result)}\n`);
    process.exitCode = result.status === 'pass' ? 0 : result.status === 'fail' ? 1 : 2;
    return;
  }

  const repeat = Number(values.repeat ?? 1);
  if (!Number.isInteger(repeat) || repeat < 1 || repeat > 3) throw Error('--repeat 可取 1 至 3');
  const outRoot = fileURLToPath(new URL('../eval/workbench-runs/', import.meta.url));
  mkdirSync(outRoot, { recursive: true });
  const dir = mkdtempSync(join(outRoot, `harness-${new Date().toISOString().replace(/[:.]/g, '-')}-`));
  const selected = values.case ? [values.case as HarnessCaseId] : [...HARNESS_CASE_IDS];
  writeFileSync(join(dir, 'run.json'), JSON.stringify({ version: 1, suite: 'harness', model, selected, repeat }, null, 2));
  console.log(dir);

  const counts = { pass: 0, fail: 0, budget: 0, infrastructure: 0 };
  const sections: string[] = [];
  for (let i = 1; i <= repeat; i++) {
    for (const id of selected) {
      const record = await runHarnessCase(id, model, config);
      counts[record.status]++;
      const name = `${i}-${id}.json`;
      writeFileSync(join(dir, name), JSON.stringify(record, null, 2));
      const failed = record.grade?.checks.filter(c => !c.passed).map(c => `${c.id}（${c.reason ?? ''}）`);
      sections.push(`## ${id} · 第 ${i} 次 · ${record.status}\n\n标题：${HARNESS_CASE_TITLES[id]}\n\n调用工具：${record.evidence.calls.map(c => `${c.name}${c.error ? '〔错〕' : ''}`).join(' → ') || '无'}\n\n${record.reason || (failed?.length ? `未通过：${failed.join('；')}` : '全部生产边界与动作检查通过。')} [完整证据](${name})`);
      console.log(`${id} ${record.status} (${record.turns} 回合) ${record.reason || failed?.join('；') || ''}`);
    }
  }
  writeFileSync(join(dir, 'report.md'), `# 生产装配行为评测（Harness Eval）\n\n模型 \`${model}\`。通过 ${counts.pass}，失败 ${counts.fail}，预算耗尽 ${counts.budget}，运行异常 ${counts.infrastructure}。\n\n${sections.join('\n\n')}\n`);
  process.exitCode = counts.infrastructure || counts.budget ? 2 : counts.fail ? 1 : 0;
}

const invoked = process.argv[1] ? resolve(process.argv[1]) : '';
if (invoked && invoked === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : '无法运行生产装配评测');
    process.exitCode = 2;
  });
}
