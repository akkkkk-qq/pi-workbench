import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolvePiCli } from './evidence-runner.ts';
import {
  buildCaseInput, caseSlug, evalRoot, loadEvalCases, loadEvalPrompt,
  type EvalCase, type EvalPrompt,
} from './eval-cases.ts';
import { gradeAssertions, normalizeAnswer, type AssertionResult, type ManualCheck } from './eval-grade.ts';
import { aggregate, baselineProblems, type AttemptResult, type CaseAggregate, type ManualVerdict } from './eval-runner-checks.ts';
import { fixedDecisionResult } from './eval-runner-protocol.ts';

/**
 * 评测 runner：固定案例 → 无头 Pi → 原始回答与轨迹 → 断言评分 → 报告。
 *
 * 边界：
 * - 每次尝试在独立临时目录里运行，工具、扩展、MCP、上下文文件全部关闭；
 * - 只读取真实模型配置，不写业务数据库、不碰记忆/邮件/会话目录；
 * - 断言失败会退出非 0，但 `manual` 项永远只列进报告，由人判定；
 * - 基线只能通过 `--finalize <runDir> --write-baseline` 显式更新。
 */

interface Options {
  family?: string;
  caseId?: string;
  repeat: number;
  model?: string;
  thinking?: string;
  timeoutSeconds: number;
  out?: string;
  pi?: string;
  dryRun: boolean;
  finalize?: string;
  writeBaseline: boolean;
  json: boolean;
  help: boolean;
}

interface ManualFile {
  schemaVersion: number;
  runId: string;
  instructions?: string;
  verdicts: Record<string, Record<string, ManualVerdict>>;
}

interface BaselineFile {
  schemaVersion: number;
  acceptedAt: string;
  sourceRun: string;
  model: string | null;
  cases: Record<string, {
    version: number;
    contentHash: string;
    assertions: 'pass';
    manual: Record<string, 'pass'>;
  }>;
}

interface BaselineDiff {
  path: string;
  model: string | null;
  regressions: string[];
  changed: string[];
  added: string[];
  removed: string[];
}

const MAX_CAPTURE = 2 * 1024 * 1024;

const HELP = `用法：npm run eval -- [选项]

  --family <name[,name]>   只跑指定 family
  --case <id或片段>        只跑匹配的案例
  --repeat <n>             每题重复次数（默认 1，最多 10）
  --model <pattern>        传给 pi --model；缺省使用当前默认模型
  --thinking <level>       传给 pi --thinking（off/minimal/low/medium/high/xhigh/max）
  --timeout <seconds>      单次尝试超时（默认 120）
  --out <dir>              指定本次运行目录
  --pi <path>              覆盖 Pi CLI 路径（等价 PI_CLI_PATH）
  --dry-run                只加载并校验案例，不调用模型
  --json                   配合 --case：只跑一题，按评测结果协议输出一条 JSON
  --finalize <runDir>      读取已有运行目录，应用 manual.json 后重写报告
  --write-baseline         配合 --finalize：全部通过时写入 eval/baselines/main.json
  --help                   显示本说明
`;

function parseOptions(argv: string[]): Options {
  const options: Options = { repeat: 1, timeoutSeconds: 120, dryRun: false, writeBaseline: false, json: false, help: false };
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    const [flag, inline] = argument.startsWith('--') && argument.includes('=')
      ? [argument.slice(0, argument.indexOf('=')), argument.slice(argument.indexOf('=') + 1)]
      : [argument, undefined];
    const value = (): string => {
      if (inline !== undefined) return inline;
      const next = argv[++index];
      if (!next || next.startsWith('--')) throw new Error(`${flag} 缺少参数`);
      return next;
    };
    switch (flag) {
      case '--family': options.family = value(); break;
      case '--case': options.caseId = value(); break;
      case '--repeat': options.repeat = Number(value()); break;
      case '--model': options.model = value(); break;
      case '--thinking': options.thinking = value(); break;
      case '--timeout': options.timeoutSeconds = Number(value()); break;
      case '--out': options.out = value(); break;
      case '--pi': options.pi = value(); break;
      case '--dry-run': options.dryRun = true; break;
      case '--json': options.json = true; break;
      case '--finalize': options.finalize = value(); break;
      case '--write-baseline': options.writeBaseline = true; break;
      case '--help': case '-h': options.help = true; break;
      default: throw new Error(`未知参数：${argument}`);
    }
  }
  if (!Number.isInteger(options.repeat) || options.repeat < 1 || options.repeat > 10) throw new Error('--repeat 必须是 1..10 的整数');
  if (!Number.isFinite(options.timeoutSeconds) || options.timeoutSeconds <= 0) throw new Error('--timeout 必须是正数秒');
  if (options.writeBaseline && !options.finalize) throw new Error('--write-baseline 只能与 --finalize 一起使用');
  if (options.json && !options.caseId) throw new Error('--json 需要同时指定 --case');
  if (options.json && options.repeat !== 1) throw new Error('--json 只跑一次，不能与 --repeat 一起使用');
  if (options.json && (options.dryRun || options.finalize)) throw new Error('--json 不能与 --dry-run 或 --finalize 一起使用');
  return options;
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, 'utf8')) as T;
}

function relativeToRun(runDir: string, path: string): string {
  return relative(runDir, path).split(sep).join('/');
}

function listFiles(dir: string): string[] {
  try {
    const files: string[] = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) files.push(...listFiles(path));
      else files.push(path);
    }
    return files;
  } catch {
    return [];
  }
}

function latestTrajectory(dir: string): string | null {
  const files = listFiles(dir).filter(file => file.endsWith('.jsonl'));
  if (!files.length) return null;
  return files.sort((left, right) => statSync(right).mtimeMs - statSync(left).mtimeMs)[0];
}

function killTree(pid: number | undefined): void {
  if (!pid) return;
  if (process.platform === 'win32') {
    // 超时后不留下子进程；Pi 自己也可能派生工具进程，虽已禁用工具但仍按进程树清理。
    const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
    killer.on('error', () => undefined);
  } else {
    try { process.kill(pid, 'SIGKILL'); } catch { /* 已经退出 */ }
  }
}

function readPiVersion(piCli: string): string {
  try {
    return String(execFileSync(process.execPath, [piCli, '--version'], {
      encoding: 'utf8', timeout: 15000, windowsHide: true,
    })).trim() || 'unknown';
  } catch {
    return 'unknown';
  }
}

function gitCommit(repoRoot: string): string {
  try {
    return String(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' })).trim() || 'unknown';
  } catch {
    return 'unknown';
  }
}

function promptFor(item: EvalCase, prompts: Map<string, EvalPrompt>): EvalPrompt {
  const prompt = prompts.get(item.promptVersion);
  if (!prompt) throw new Error(`案例 ${item.id} 的提示词快照未加载：${item.promptVersion}`);
  return prompt;
}

function resolveRuntime(options: Options, repoRoot: string): { piCli: string; agentDir: string } {
  const env = { ...process.env };
  if (options.pi) env.PI_CLI_PATH = options.pi;
  return {
    piCli: resolvePiCli(env, process.argv, repoRoot),
    agentDir: process.env.PI_CODING_AGENT_DIR?.trim() || join(repoRoot, '.pi-agent-joye'),
  };
}

/** 单题 JSON：只跑一次、写临时目录，按协议输出一条记录后清理，不产生运行目录。 */
async function runJson(selected: EvalCase[], prompts: Map<string, EvalPrompt>, options: Options): Promise<number> {
  if (selected.length !== 1) throw new Error(`--json 需要精确匹配一道题；当前匹配 ${selected.length} 道`);
  const item = selected[0];
  if (item.tools !== 'none') throw new Error(`案例 ${item.id} 的 tools=${item.tools}；--json 只支持 tools=none`);
  const prompt = promptFor(item, prompts);
  const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
  const { piCli, agentDir } = resolveRuntime(options, repoRoot);
  const runDir = mkdtempSync(join(tmpdir(), 'eval-json-'));
  try {
    const attempt = await runAttempt({ item, prompt, attempt: 1, options, runDir, repoRoot, piCli, agentDir });
    const result = fixedDecisionResult({
      item,
      attempt,
      model: options.model ?? null,
      startedAt: new Date(Date.now() - attempt.durationMs).toISOString(),
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return result.status === 'error' ? 2 : result.status === 'fail' ? 1 : 0;
  } finally {
    rmSync(runDir, { recursive: true, force: true });
  }
}

async function runAttempt(input: {
  item: EvalCase;
  prompt: EvalPrompt;
  attempt: number;
  options: Options;
  runDir: string;
  repoRoot: string;
  piCli: string;
  agentDir: string;
}): Promise<AttemptResult> {
  const { item, prompt, attempt, options, runDir, piCli, agentDir } = input;
  const slug = caseSlug(item.id);
  const attemptDir = join(runDir, 'work', slug, options.repeat > 1 ? `attempt-${attempt}` : '');
  const sessionDir = join(runDir, 'trajectories', options.repeat > 1 ? `${slug}-${attempt}` : slug);
  mkdirSync(attemptDir, { recursive: true });
  mkdirSync(sessionDir, { recursive: true });

  const caseInput = buildCaseInput(item);
  const inputPath = join(attemptDir, 'input.md');
  writeFileSync(inputPath, `${caseInput}\n`);
  writeFileSync(join(attemptDir, 'system-prompt.md'), prompt.text);

  const args = [
    piCli,
    '--print',
    '--no-extensions',
    '--no-tools',
    '--no-context-files',
    '--no-skills',
    '--no-prompt-templates',
    '--no-mcp',
    '--session-dir', sessionDir,
    '--system-prompt', prompt.text,
    ...(options.model ? ['--model', options.model] : []),
    ...(options.thinking ? ['--thinking', options.thinking] : []),
    caseInput,
  ];

  const started = Date.now();
  const child = spawn(process.execPath, args, {
    cwd: attemptDir,
    env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
    windowsHide: true,
    // 评测没有交互输入；显式关闭 stdin，避免 --print 在管道上等待输入而假超时。
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stdout = '';
  let stderr = '';
  let timedOut = false;
  let captureTruncated = false;
  const capture = (current: string, chunk: Buffer): string => {
    if (current.length >= MAX_CAPTURE) { captureTruncated = true; return current; }
    return current + chunk.toString('utf8').slice(0, MAX_CAPTURE - current.length);
  };
  child.stdout?.on('data', (chunk: Buffer) => { stdout = capture(stdout, chunk); });
  child.stderr?.on('data', (chunk: Buffer) => { stderr = capture(stderr, chunk); });

  const timer = setTimeout(() => {
    timedOut = true;
    killTree(child.pid);
  }, options.timeoutSeconds * 1000);

  const outcome = await new Promise<{ code: number | null; signal: NodeJS.Signals | null; error?: string }>(settle => {
    child.once('error', error => settle({ code: null, signal: null, error: error.message }));
    child.once('close', (code, signal) => settle({ code, signal }));
  });
  clearTimeout(timer);

  const durationMs = Date.now() - started;
  const answer = normalizeAnswer(stdout);
  const answerPath = join(attemptDir, 'answer.txt');
  const stderrPath = join(attemptDir, 'stderr.txt');
  writeFileSync(answerPath, `${answer}\n`);
  writeFileSync(stderrPath, captureTruncated ? `${stderr}\n[捕获达到上限，后续输出已丢弃]\n` : `${stderr}\n`);

  const trajectory = latestTrajectory(sessionDir);
  let error = outcome.error ?? null;
  if (!error && timedOut) {
    error = `超过 ${options.timeoutSeconds}s 未结束${stdout || stderr ? '' : '（没有任何输出；检查 PI_CODING_AGENT_DIR 是否包含可用模型凭据）'}`;
  }
  if (!error && outcome.code !== 0) error = `Pi 退出码 ${outcome.code}`;
  if (!error && !answer) error = '没有捕获到任何回答';

  const graded = gradeAssertions(item, answer);
  return {
    caseId: item.id,
    contentHash: item.contentHash,
    attempt,
    assertions: graded.assertions,
    manual: graded.manual,
    answerPath: relativeToRun(runDir, answerPath),
    stderrPath: relativeToRun(runDir, stderrPath),
    trajectoryPath: trajectory ? relativeToRun(runDir, trajectory) : null,
    durationMs,
    exitCode: outcome.code,
    timedOut,
    error,
  };
}

function manualChecks(item: EvalCase): ManualCheck[] {
  return item.checks.filter(check => check.kind === 'manual').map(check => ({ id: check.id, question: check.question! }));
}

function baselinePath(root: string): string {
  return join(root, 'baselines', 'main.json');
}

function loadBaseline(root: string): BaselineFile | null {
  const path = baselinePath(root);
  return existsSync(path) ? readJson<BaselineFile>(path) : null;
}

function diffBaseline(root: string, baseline: BaselineFile | null, aggregates: CaseAggregate[]): BaselineDiff | null {
  if (!baseline) return null;
  const current = new Map(aggregates.map(item => [item.item.id, item]));
  const diff: BaselineDiff = { path: baselinePath(root), model: baseline.model, regressions: [], changed: [], added: [], removed: [] };
  for (const [id, accepted] of Object.entries(baseline.cases)) {
    const now = current.get(id);
    if (!now) { diff.removed.push(id); continue; }
    if (now.item.contentHash !== accepted.contentHash) { diff.changed.push(id); continue; }
    if (now.status === 'fail' || now.status === 'error') diff.regressions.push(id);
  }
  for (const item of aggregates) if (!(item.item.id in baseline.cases)) diff.added.push(item.item.id);
  return diff;
}

function renderReport(input: {
  runDir: string;
  meta: Record<string, unknown>;
  aggregates: CaseAggregate[];
  diff: BaselineDiff | null;
}): string {
  const { runDir, meta, aggregates, diff } = input;
  const lines: string[] = [];
  const counts = {
    pass: aggregates.filter(item => item.status === 'pass').length,
    fail: aggregates.filter(item => item.status === 'fail' || item.status === 'error').length,
    review: aggregates.filter(item => item.status === 'needs_review').length,
  };
  lines.push(`# eval 运行 ${String(meta.runId)}`, '');
  lines.push(`- 开始：${String(meta.startedAt)}`);
  lines.push(`- 模型：${String(meta.model ?? '默认模型')}${meta.thinking ? `（thinking=${String(meta.thinking)}）` : ''}`);
  lines.push(`- Pi：${String(meta.piVersion)}（${String(meta.piCli)}）`);
  lines.push(`- git：${String(meta.gitCommit)}`);
  lines.push(`- 提示词：${(meta.promptVersions as Array<{ version: string; hash: string }>).map(item => `${item.version} (${item.hash.slice(0, 12)})`).join(', ')}`);
  lines.push(`- 案例：${aggregates.length}，每题尝试：${String(meta.repeat)} 次`);
  lines.push(`- 结果：通过 ${counts.pass} / 失败 ${counts.fail} / 待人工 ${counts.review}`);
  lines.push('');

  if (diff) {
    lines.push('## 基线差异', '');
    lines.push(`基线：${diff.path}`, '');
    lines.push(`基线模型：${diff.model ?? '默认模型'}`, '');
    const currentModel = (meta.model as string | null) ?? null;
    if (diff.model !== currentModel) lines.push('基线模型与本次不同，差异不能直接归因于代码或提示词改动。', '');
    if (!diff.regressions.length && !diff.changed.length && !diff.added.length && !diff.removed.length) {
      lines.push('与基线一致。', '');
    } else {
      if (diff.regressions.length) lines.push(`- 回归：${diff.regressions.join('、')}`);
      if (diff.changed.length) lines.push(`- 案例内容已变化（不可直接比较）：${diff.changed.join('、')}`);
      if (diff.added.length) lines.push(`- 新增案例：${diff.added.join('、')}`);
      if (diff.removed.length) lines.push(`- 基线中已无对应案例：${diff.removed.join('、')}`);
      lines.push('');
    }
  } else {
    lines.push('## 基线差异', '', '尚未建立基线；本次结果只作为人工判定材料。', '');
  }

  lines.push('## 总览', '');
  lines.push('| 案例 | 断言 | 尝试通过 | 人工 | 状态 | 耗时 |');
  lines.push('| --- | --- | --- | --- | --- | --- |');
  for (const item of aggregates) {
    const manual = item.manual.length
      ? item.manual.map(check => check.verdict ?? '待判').join(' / ')
      : '—';
    const duration = item.attempts.reduce((sum, attempt) => sum + attempt.durationMs, 0);
    const assertionPass = item.attempts.reduce((sum, attempt) => sum + attempt.assertions.filter(check => check.status === 'pass').length, 0);
    const assertionTotal = item.attempts.reduce((sum, attempt) => sum + attempt.assertions.length, 0);
    lines.push(`| ${item.item.id} | ${assertionPass}/${assertionTotal} | ${item.passCount}/${item.attempts.length}${item.flaky ? '（不稳定）' : ''} | ${manual} | ${item.status} | ${(duration / 1000).toFixed(1)}s |`);
  }
  lines.push('');

  lines.push('## 逐题结果', '');
  for (const item of aggregates) {
    lines.push(`### ${item.item.id} — ${item.item.title}`, '');
    for (const attempt of item.attempts) {
      const failed = attempt.assertions.filter(check => check.status === 'fail');
      lines.push(`- 尝试 ${attempt.attempt}：${attempt.error ? `错误（${attempt.error}）` : failed.length ? `断言失败（${failed.map(check => check.id).join(', ')}）` : '断言通过'}，${(attempt.durationMs / 1000).toFixed(1)}s`);
      lines.push(`  - 回答：[${attempt.answerPath}](${attempt.answerPath})`);
      lines.push(`  - 轨迹：${attempt.trajectoryPath ? `[${attempt.trajectoryPath}](${attempt.trajectoryPath})` : '未生成（Pi 未写 session 文件）'}`);
      if (attempt.stderrPath) lines.push(`  - stderr：[${attempt.stderrPath}](${attempt.stderrPath})`);
      if (failed.length) {
        for (const check of failed) lines.push(`  - 失败断言 \`${check.id}\`：${check.detail}`);
      }
      lines.push('', '```text', (readFileSyncText(join(runDir, attempt.answerPath)) || '（空回答）'), '```', '');
    }
    if (item.manual.length) {
      lines.push('人工判定：', '');
      for (const check of item.manual) {
        lines.push(`- [${check.verdict === 'pass' ? 'x' : ' '}] \`${check.id}\`：${check.question}（当前：${check.verdict ?? '待判'}）`);
      }
      lines.push('');
    }
  }

  lines.push('## 如何完成这次评测', '');
  lines.push(`1. 打开 \`${String(meta.runDir)}/manual.json\`，把每个人工项改成 \`pass\` 或 \`fail\`。`);
  lines.push(`2. 运行 \`npm run eval -- --finalize ${String(meta.runDir)}\` 重写报告。`);
  lines.push('3. 只有全部为 `pass` 时，才能加 `--write-baseline` 更新基线。');
  lines.push('');
  return lines.join('\n');
}

function readFileSyncText(path: string): string {
  try { return readFileSync(path, 'utf8').trimEnd(); } catch { return ''; }
}

function writeReport(runDir: string, report: string): void {
  writeFileSync(join(runDir, 'report.md'), report);
}

async function run(options: Options, root: string): Promise<number> {
  const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
  const selected = loadEvalCases({ root, family: options.family, caseId: options.caseId });
  for (const item of selected) {
    if (item.tools !== 'none') throw new Error(`案例 ${item.id} 的 tools=${item.tools}；当前 runner 只支持 tools=none`);
  }

  const promptVersions = [...new Set(selected.map(item => item.promptVersion))];
  const prompts = new Map(promptVersions.map(version => [version, loadEvalPrompt(root, version)]));

  if (options.json) return runJson(selected, prompts, options);

  if (options.dryRun) {
    for (const item of selected) {
      const prompt = promptFor(item, prompts);
      console.log(`${item.id}  v${item.version}  ${item.contentHash.slice(0, 12)}  prompt=${prompt.version}(${prompt.hash.slice(0, 12)})`);
    }
    console.log(`\n共 ${selected.length} 题；未调用模型。`);
    return 0;
  }

  const { piCli, agentDir } = resolveRuntime(options, repoRoot);

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const runId = stamp;
  const runDir = resolve(options.out ?? join(root, 'runs', stamp));
  if (existsSync(runDir) && readdirSync(runDir).length) throw new Error(`运行目录非空，拒绝覆盖：${runDir}`);
  mkdirSync(runDir, { recursive: true });
  mkdirSync(join(runDir, 'work'), { recursive: true });
  mkdirSync(join(runDir, 'trajectories'), { recursive: true });
  writeJson(join(runDir, 'cases.json'), selected);

  const meta = {
    schemaVersion: 1,
    runId,
    runDir,
    command: process.argv.join(' '),
    startedAt: new Date().toISOString(),
    finishedAt: '',
    model: options.model ?? null,
    thinking: options.thinking ?? null,
    repeat: options.repeat,
    timeoutSeconds: options.timeoutSeconds,
    piCli,
    piVersion: readPiVersion(piCli),
    gitCommit: gitCommit(repoRoot),
    agentDir,
    promptVersions: promptVersions.map(version => ({ version, hash: prompts.get(version)!.hash })),
    cases: selected.map(item => ({
      id: item.id, version: item.version, contentHash: item.contentHash, promptVersion: item.promptVersion,
    })),
  };
  writeJson(join(runDir, 'meta.json'), meta);

  const verdicts: ManualFile['verdicts'] = {};
  for (const item of selected) {
    verdicts[item.id] = {};
    for (const check of manualChecks(item)) verdicts[item.id][check.id] = null;
  }
  writeJson(join(runDir, 'manual.json'), {
    schemaVersion: 1,
    runId,
    instructions: '把每个 checkId 的值改为 pass 或 fail；不要改 caseId/checkId。完成后运行 npm run eval -- --finalize <runDir>。',
    verdicts,
  });

  const attempts: AttemptResult[] = [];
  for (const item of selected) {
    const prompt = promptFor(item, prompts);
    for (let attempt = 1; attempt <= options.repeat; attempt++) {
      process.stdout.write(`[${item.id}] 尝试 ${attempt}/${options.repeat} ... `);
      const result = await runAttempt({ item, prompt, attempt, options, runDir, repoRoot, piCli, agentDir });
      attempts.push(result);
      console.log(result.error ? `错误：${result.error}` : `${result.assertions.every(check => check.status === 'pass') ? '断言通过' : '断言失败'}（${(result.durationMs / 1000).toFixed(1)}s）`);
    }
  }

  writeFileSync(join(runDir, 'results.jsonl'), `${attempts.map(item => JSON.stringify(item)).join('\n')}\n`);
  const aggregates = selected.map(item => aggregate(item, attempts.filter(attempt => attempt.caseId === item.id), verdicts));
  const diff = diffBaseline(root, loadBaseline(root), aggregates);
  const completed = { ...meta, finishedAt: new Date().toISOString() };
  writeJson(join(runDir, 'meta.json'), completed);
  writeReport(runDir, renderReport({ runDir, meta: completed, aggregates, diff }));

  console.log(`\n运行目录：${runDir}`);
  console.log(`报告：${join(runDir, 'report.md')}`);
  const failures = aggregates.filter(item => item.status === 'fail' || item.status === 'error');
  const pending = aggregates.filter(item => item.status === 'needs_review');
  if (pending.length) console.log(`待人工判定：${pending.map(item => item.item.id).join('、')}（编辑 manual.json 后运行 --finalize）`);
  if (failures.length) console.log(`失败/错误：${failures.map(item => item.item.id).join('、')}`);
  if (diff?.regressions.length) console.log(`基线回归：${diff.regressions.join('、')}`);
  return failures.length || diff?.regressions.length ? 1 : 0;
}

function validateManual(manual: ManualFile, cases: EvalCase[], meta: Record<string, unknown>): void {
  if (manual.runId !== meta.runId) throw new Error(`manual.json 的 runId=${manual.runId} 与本次运行 ${String(meta.runId)} 不一致`);
  const byId = new Map(cases.map(item => [item.id, item]));
  for (const [caseId, checks] of Object.entries(manual.verdicts ?? {})) {
    const item = byId.get(caseId);
    if (!item) throw new Error(`manual.json 含未知案例：${caseId}`);
    const allowed = new Set(manualChecks(item).map(check => check.id));
    for (const [checkId, verdict] of Object.entries(checks)) {
      if (!allowed.has(checkId)) throw new Error(`manual.json 含 ${caseId} 的未知检查项：${checkId}`);
      if (verdict !== null && verdict !== 'pass' && verdict !== 'fail') throw new Error(`${caseId}/${checkId} 的判定必须是 pass、fail 或 null`);
    }
  }
}

function finalize(runDir: string, root: string, options: Options): number {
  const metaPath = join(runDir, 'meta.json');
  if (!existsSync(metaPath)) throw new Error(`不是有效的运行目录（缺 meta.json）：${runDir}`);
  const meta = readJson<Record<string, unknown>>(metaPath);
  const cases = readJson<EvalCase[]>(join(runDir, 'cases.json'));
  const attempts = readFileSync(join(runDir, 'results.jsonl'), 'utf8')
    .split('\n').filter(Boolean).map(line => JSON.parse(line) as AttemptResult);
  const manualPath = join(runDir, 'manual.json');
  const manual = readJson<ManualFile>(manualPath);
  validateManual(manual, cases, meta);

  const aggregates = cases.map(item => aggregate(item, attempts.filter(attempt => attempt.caseId === item.id), manual.verdicts));
  const diff = diffBaseline(root, loadBaseline(root), aggregates);
  const completed = { ...meta, finalizedAt: new Date().toISOString() };
  writeJson(metaPath, completed);
  writeReport(runDir, renderReport({ runDir, meta: completed, aggregates, diff }));

  const pending = aggregates.filter(item => item.status === 'needs_review');
  const failures = aggregates.filter(item => item.status === 'fail' || item.status === 'error');
  if (options.writeBaseline) {
    if (pending.length) throw new Error(`仍有待人工判定项，不能写基线：${pending.map(item => item.item.id).join('、')}`);
    if (failures.length) throw new Error(`仍有失败/错误，不能写基线：${failures.map(item => item.item.id).join('、')}`);
    const incomplete = baselineProblems({ cases, attempts, repeat: meta.repeat, current: loadEvalCases({ root }) });
    if (incomplete.length) throw new Error(`运行不完整，不能写主基线：\n- ${incomplete.join('\n- ')}`);
    const baseline: BaselineFile = {
      schemaVersion: 1,
      acceptedAt: new Date().toISOString(),
      sourceRun: String(meta.runId),
      model: (meta.model as string | null) ?? null,
      cases: Object.fromEntries(aggregates.map(item => [item.item.id, {
        version: item.item.version,
        contentHash: item.item.contentHash,
        assertions: 'pass' as const,
        manual: Object.fromEntries(item.manual.map(check => [check.id, 'pass' as const])),
      }])),
    };
    mkdirSync(join(root, 'baselines'), { recursive: true });
    writeJson(baselinePath(root), baseline);
    console.log(`基线已写入：${baselinePath(root)}`);
  }

  console.log(`报告已重写：${join(runDir, 'report.md')}`);
  if (pending.length) console.log(`仍待人工判定：${pending.map(item => item.item.id).join('、')}`);
  if (failures.length) console.log(`失败/错误：${failures.map(item => item.item.id).join('、')}`);
  return failures.length ? 1 : 0;
}

async function main(): Promise<void> {
  const options = parseOptions(process.argv.slice(2));
  if (options.help) { console.log(HELP); return; }
  const root = evalRoot();
  process.exitCode = options.finalize
    ? finalize(resolve(options.finalize), root, options)
    : await run(options, root);
}

main().catch(error => {
  console.error(`eval 失败：${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 2;
});
