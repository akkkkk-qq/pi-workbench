import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { makeEvalResult, ratio, type EvalResult } from './eval-protocol.ts';
import { writeEvalScores } from './eval-scores.ts';
import { resolvePiCli } from './evidence-runner.ts';
import {
  gradeMemoryCase, MEMORY_CASE_IDS, MEMORY_CASE_TITLES, prepareMemoryCase,
  type MemoryCaseId,
} from './memory-eval-cases.ts';
import { callOpsModel } from './ops-model.ts';

function resolveTarget(values: { model?: string }) {
  const config = resolve(process.env.PI_CODING_AGENT_DIR ?? fileURLToPath(new URL('../../.pi-agent-joye/', import.meta.url)));
  if (values.model) return { config, model: values.model };
  const settings = JSON.parse(readFileSync(join(config, 'settings.json'), 'utf8').replace(/^\uFEFF/, ''));
  if (!settings.defaultProvider || !settings.defaultModel) throw Error('请指定 --model provider/model');
  return { config, model: `${settings.defaultProvider}/${settings.defaultModel}` };
}

export function memoryEvalResult(input: {
  id: MemoryCaseId;
  model: string;
  startedAt: string;
  durationMs: number;
  grade?: ReturnType<typeof gradeMemoryCase>;
  answer?: string;
  error?: string;
}): EvalResult {
  if (input.error) {
    return makeEvalResult({
      suite: 'memory',
      caseId: input.id,
      status: 'error',
      metrics: { passed: 0 },
      checks: [],
      manual: [],
      error: input.error,
      model: input.model,
      promptVersion: 'production-memory-v1',
      startedAt: input.startedAt,
      durationMs: input.durationMs,
      evidence: { dir: null, manifest: null, replayable: false },
    });
  }
  const grade = input.grade!;
  const passedCount = grade.checks.filter(c => c.passed).length;
  return makeEvalResult({
    suite: 'memory',
    caseId: input.id,
    status: grade.passed ? 'pass' : 'fail',
    metrics: {
      checks: ratio(passedCount, grade.checks.length),
      passed: Number(grade.passed),
    },
    checks: grade.checks,
    manual: [],
    error: null,
    model: input.model,
    promptVersion: 'production-memory-v1',
    startedAt: input.startedAt,
    durationMs: input.durationMs,
    evidence: { dir: null, manifest: null, replayable: false },
    details: { answer: input.answer ?? '' },
  });
}

export async function runMemoryCase(id: MemoryCaseId, model: string, configDir: string, timeoutMs = 90_000): Promise<EvalResult> {
  const started = Date.now();
  const startedAt = new Date(started).toISOString();
  const prepared = prepareMemoryCase(id, configDir);
  const tempDir = mkdtempSync(join(tmpdir(), `pi-mem-eval-${id}-`));
  try {
    const piCli = resolvePiCli();
    const res = await callOpsModel({
      dir: join(tempDir, 'call'),
      system: prepared.system,
      input: prepared.user,
      model,
      timeoutMs,
      piCli,
    });
    const grade = gradeMemoryCase(prepared, res.text);
    return memoryEvalResult({
      id,
      model,
      startedAt,
      durationMs: Date.now() - started,
      grade,
      answer: res.text,
    });
  } catch (error) {
    return memoryEvalResult({
      id,
      model,
      startedAt,
      durationMs: Date.now() - started,
      error: error instanceof Error ? error.message : '记忆评测调用失败',
    });
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      list: { type: 'boolean' },
      case: { type: 'string' },
      model: { type: 'string' },
      json: { type: 'boolean' },
    },
  });

  if (values.list) {
    for (const id of MEMORY_CASE_IDS) console.log(`${id}\t${MEMORY_CASE_TITLES[id]}`);
    return;
  }

  if (values.case && !(MEMORY_CASE_IDS as readonly string[]).includes(values.case)) {
    throw Error(`未知记忆评测题 ${values.case}，请用 --list 查看`);
  }

  const { config, model } = resolveTarget(values);
  if (values.json) {
    if (!values.case) throw Error('--json 需要同时指定 --case');
    const result = await runMemoryCase(values.case as MemoryCaseId, model, config);
    process.stdout.write(`${JSON.stringify(result)}\n`);
    process.exitCode = result.status === 'pass' ? 0 : result.status === 'fail' ? 1 : 2;
    return;
  }

  const selected = values.case ? [values.case as MemoryCaseId] : [...MEMORY_CASE_IDS];
  const results: EvalResult[] = [];
  let pass = 0, fail = 0, err = 0;
  for (const id of selected) {
    const result = await runMemoryCase(id, model, config);
    results.push(result);
    if (result.status === 'pass') pass++;
    else if (result.status === 'fail') fail++;
    else err++;
    const bad = result.checks.filter(c => !c.passed).map(c => c.id).join('、');
    console.log(`${id}: ${result.status}${result.error ? `（${result.error}）` : bad ? `（未通过：${bad}）` : ''}`);
  }
  writeEvalScores(results);
  console.log(`\n记忆评测完成 ${selected.length} 题：通过 ${pass}，失败 ${fail}，异常 ${err}。`);
  process.exitCode = err ? 2 : fail ? 1 : 0;
}

const invoked = process.argv[1] ? resolve(process.argv[1]) : '';
if (invoked && invoked === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : '无法运行记忆评测');
    process.exitCode = 2;
  });
}
