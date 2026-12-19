import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { evalRoot, loadEvalCases } from '../src/eval-cases.ts';
import { HARNESS_CASE_IDS, HARNESS_CASE_TITLES } from '../src/harness-eval-cases.ts';
import { MEMORY_CASE_IDS, MEMORY_CASE_TITLES } from '../src/memory-eval-cases.ts';
import { scenarios } from '../src/workbench-eval-cases.ts';
import { MODEL_CASE_IDS } from './full-tasks/model-grade.ts';
import {
  EVAL_PROTOCOL_VERSION, exitCodeForResults, makeEvalResult, validateEvalBatch, validateEvalResult,
  type EvalResult, type EvalSuite,
} from '../src/eval-protocol.ts';
import { writeEvalScores } from '../src/eval-scores.ts';
import {
  baselineFilePath, buildBehaviorBaseline, diffBehaviorBaseline,
  formatBehaviorBaselineDiff, readBehaviorBaseline, writeBehaviorBaseline, type BehaviorSuite,
} from '../src/eval-baseline.ts';

/**
 * 统一评测入口：先列出所有套件，再用 --run 逐题调用各套件自己的单题 JSON 出口。
 *
 * 默认不调用模型；--run 才会产生真实模型调用。每个子进程仍然使用本套件的隔离环境，
 * eval:all 只负责编排和汇总，不复制夹具，也不重新判分。
 */

const root = fileURLToPath(new URL('../', import.meta.url));
/** 基线与题库都以 eval/ 为根，而子进程 cwd 使用包根目录。 */
const evalDir = resolve(root, 'eval');
const SUITES: EvalSuite[] = ['fixed-decision', 'workbench', 'full-tasks', 'harness', 'memory'];

export interface SuiteCase {
  suite: EvalSuite;
  id: string;
  title: string;
}

export function discoverCases(): SuiteCase[] {
  return [
    ...loadEvalCases({ root: evalRoot() }).map(item => ({ suite: 'fixed-decision' as const, id: item.id, title: item.title })),
    ...Object.entries(scenarios).map(([id, scenario]) => ({ suite: 'workbench' as const, id, title: scenario.user })),
    ...MODEL_CASE_IDS.map(id => ({ suite: 'full-tasks' as const, id, title: id })),
    ...HARNESS_CASE_IDS.map(id => ({ suite: 'harness' as const, id, title: HARNESS_CASE_TITLES[id] })),
    ...MEMORY_CASE_IDS.map(id => ({ suite: 'memory' as const, id, title: MEMORY_CASE_TITLES[id] })),
  ];
}

export function inferredSuite(id: string): EvalSuite | null {
  if (id.includes('/')) return 'fixed-decision';
  if ((MODEL_CASE_IDS as readonly string[]).includes(id)) return 'full-tasks';
  if ((HARNESS_CASE_IDS as readonly string[]).includes(id)) return 'harness';
  if ((MEMORY_CASE_IDS as readonly string[]).includes(id)) return 'memory';
  if (Object.hasOwn(scenarios, id)) return 'workbench';
  return null;
}

export function selectCases(input: { suite?: string; caseId?: string }): SuiteCase[] {
  const suite = input.suite && input.suite !== 'all' ? input.suite as EvalSuite : undefined;
  if (suite && !SUITES.includes(suite)) throw new Error(`--suite 可选：all、${SUITES.join('、')}`);
  let target = suite;
  if (!target && input.caseId) {
    const inferred = inferredSuite(input.caseId);
    if (!inferred) throw new Error(`无法判断 ${input.caseId} 属于哪个套件；请同时指定 --suite`);
    target = inferred;
  }
  const selected = discoverCases()
    .filter(item => (!target || item.suite === target) && (!input.caseId || item.id === input.caseId));
  if (input.caseId && selected.length !== 1) throw new Error(`--case 需要精确匹配一道题；当前匹配 ${selected.length} 道`);
  return selected;
}

export function commandForCase(item: SuiteCase, model?: string): string[] {
  const script = item.suite === 'fixed-decision' ? resolve(root, 'src', 'eval-runner.ts')
    : item.suite === 'workbench' ? resolve(root, 'src', 'workbench-eval.ts')
      : item.suite === 'harness' ? resolve(root, 'src', 'harness-eval.ts')
        : item.suite === 'memory' ? resolve(root, 'src', 'memory-eval.ts')
          : resolve(root, 'eval', 'full-tasks', 'model-run.ts');
  return ['--import', 'tsx', script, '--case', item.id, '--json', ...(model ? ['--model', model] : [])];
}

function safeText(text: string): string {
  const cleaned = text.replace(/\b\d{6,}:[A-Za-z0-9_-]{20,}/g, '<bot-token>')
    .replace(/\b(?:sk|pk)-[A-Za-z0-9_-]{16,}/g, '<key>')
    .replace(/Bearer\s+\S+/gi, 'Bearer <token>')
    .trim();
  // 同时保留开头和结尾：模块加载错误在开头，凭据遮蔽信息通常在结尾。
  return cleaned.length > 600 ? `${cleaned.slice(0, 300)}\n…\n${cleaned.slice(-300)}` : cleaned;
}

function failedResult(item: SuiteCase, model: string | undefined, startedAt: string, durationMs: number, error: string): EvalResult {
  return makeEvalResult({
    suite: item.suite,
    caseId: item.id,
    status: 'error',
    metrics: {},
    checks: [],
    manual: [],
    error,
    model: model ?? null,
    promptVersion: null,
    startedAt,
    durationMs,
    evidence: { dir: null, manifest: null, replayable: false },
  });
}

/** 每个子进程返回一条协议记录；退出码仍由记录里的 status 决定，而不是只看进程码。 */
function runOne(item: SuiteCase, model?: string): Promise<EvalResult> {
  const startedAt = new Date().toISOString();
  const started = Date.now();
  return new Promise(resolvePromise => {
    const child = spawn(process.execPath, commandForCase(item, model), { cwd: root, env: process.env, windowsHide: true });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.once('error', error => resolvePromise(failedResult(item, model, startedAt, Date.now() - started, `无法启动评测子进程：${error.message}`)));
    child.once('close', code => {
      const line = stdout.trim().split(/\r?\n/).filter(Boolean).at(-1) ?? '';
      try {
        const value: unknown = JSON.parse(line);
        validateEvalResult(value);
        resolvePromise(value);
      } catch (error) {
        const reason = error instanceof Error ? error.message : '无法解析';
        resolvePromise(failedResult(item, model, startedAt, Date.now() - started,
          `评测子进程未返回有效协议（退出码 ${code}）：${safeText(stderr) || reason}`));
      }
    });
  });
}

const HELP = `用法：npm run eval:all -- [选项]

  --list                   只列出各套件与题号，不调用模型
  --run                    实际执行；不加时只列出匹配结果
  --suite <name>           fixed-decision、workbench、full-tasks、harness、memory 或 all
  --case <id>              精确匹配一道题；可省略 --suite 自动推断
  --model <provider/model> 传给各套件的评测模型
  --json                   只在 stdout 输出一条批量协议 JSON
  --write-baseline         仅用于 --run 且 --suite 为 workbench 或 full-tasks：
                           全部题目 pass 时写入 eval/baselines/<suite>.json
  --help                   显示本说明

eval:all 默认每题只跑一次；需要重复采样时仍使用各套件自己的 --repeat。
行为套件已有基线时，--run 会自动比较并把回归计入退出码；固定决策题基线仍用
npm run eval -- --finalize <runDir> --write-baseline 更新。
`;

async function main(): Promise<void> {
  const { values } = parseArgs({ options: {
    suite: { type: 'string' }, case: { type: 'string' }, model: { type: 'string' },
    run: { type: 'boolean' }, list: { type: 'boolean' }, json: { type: 'boolean' }, help: { type: 'boolean' },
    'write-baseline': { type: 'boolean' },
  } });
  if (values.help) { console.log(HELP); return; }
  const writeBaseline = Boolean(values['write-baseline']);
  if (writeBaseline && !values.run) throw new Error('--write-baseline 需要同时加 --run');
  if (writeBaseline && values.suite !== 'workbench' && values.suite !== 'full-tasks') {
    throw new Error('写行为基线需显式 --suite workbench 或 --suite full-tasks');
  }
  if (writeBaseline && values.case) throw new Error('不能只为单题写基线；请跑完整套件');
  const cases = selectCases({ suite: values.suite, caseId: values.case });
  if (!values.run) {
    for (const item of cases) console.log(`${item.suite}\t${item.id}\t${item.title}`);
    console.log(`\n共 ${cases.length} 题；未调用模型。加 --run 执行。`);
    return;
  }
  if (!cases.length) throw new Error('没有匹配的评测题');
  const results: EvalResult[] = [];
  for (const item of cases) {
    if (!values.json) console.log(`${item.suite}/${item.id} ...`);
    const result = await runOne(item, values.model);
    results.push(result);
    if (values.json) process.stderr.write(`${item.suite}/${item.id} ${result.status}\n`);
    else console.log(`${result.status}${result.error ? `：${result.error}` : ''}`);
  }
  writeEvalScores(results);

  // 基线只在 --run 完成后处理：先写盘，或与已有基线比较；诊断信息不污染 --json 的 stdout。
  const diagnostics: string[] = [];
  let regressions = 0;
  let writeFailed = false;
  if (writeBaseline) {
    const suite = values.suite as BehaviorSuite;
    const suiteResults = results.filter(result => result.suite === suite);
    const expectedIds = discoverCases().filter(item => item.suite === suite).map(item => item.id);
    const built = buildBehaviorBaseline({ suite, results: suiteResults, expectedIds });
    if (!built.baseline) {
      writeFailed = true;
      diagnostics.push(`未写入 ${suite} 基线：`);
      for (const problem of built.problems) diagnostics.push(`  - ${problem}`);
    } else {
      const path = writeBehaviorBaseline(evalDir, built.baseline);
      diagnostics.push(`已写入 ${path}（${suite}，${suiteResults.length} 题，model=${built.baseline.model ?? '默认模型'}）`);
    }
  } else {
    const suites = [...new Set(cases.map(item => item.suite))]
      .filter((suite): suite is BehaviorSuite => suite === 'workbench' || suite === 'full-tasks');
    for (const suite of suites) {
      const baseline = readBehaviorBaseline(evalDir, suite);
      if (!baseline) { diagnostics.push(`${suite}：未建立基线（可加 --run --write-baseline 生成）`); continue; }
      const suiteCases = cases.filter(item => item.suite === suite);
      const diff = diffBehaviorBaseline({
        path: baselineFilePath(evalDir, suite), baseline,
        results: results.filter(result => result.suite === suite),
        suiteIds: discoverCases().filter(item => item.suite === suite).map(item => item.id),
        selection: suiteCases.map(item => item.id),
      });
      regressions += diff.regressions.length;
      diagnostics.push(...formatBehaviorBaselineDiff({ suite, diff }));
    }
  }
  if (diagnostics.length) {
    if (values.json) for (const line of diagnostics) process.stderr.write(`${line}\n`);
    else { console.log(''); for (const line of diagnostics) console.log(line); }
  }

  if (values.json) {
    const batch = { protocolVersion: EVAL_PROTOCOL_VERSION, kind: 'batch' as const, results };
    validateEvalBatch(batch);
    process.stdout.write(`${JSON.stringify(batch)}\n`);
  } else {
    const passed = results.filter(item => item.status === 'pass').length;
    const failed = results.filter(item => item.status === 'fail').length;
    const errors = results.filter(item => item.status === 'error').length;
    console.log(`\n完成 ${results.length} 题；通过 ${passed}，失败 ${failed}，运行错误 ${errors}${regressions ? `，基线回归 ${regressions}` : ''}。`);
  }
  let code = exitCodeForResults(results);
  if (regressions || writeFailed) code = Math.max(code, 1) as 0 | 1 | 2;
  process.exitCode = code;
}

const invoked = process.argv[1] ? resolve(process.argv[1]) : '';
if (invoked && invoked === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(`eval:all 失败：${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 2;
  });
}
