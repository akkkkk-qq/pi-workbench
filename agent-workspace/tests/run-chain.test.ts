// Isolated regression tests for the run chain: result contract, bounded 429 retry,
// progress evidence and hash-based drift proof.
//
// Each case drives the real `run-supervisor.mjs` against a fake worker process, so
// the tested path is the same one production uses: request.json → supervisor →
// business result → immutable result.json. Nothing here touches real goals, real
// receipts or the live outbox.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { classifyFailure, parseRetryAfter, retryPermission, retryTraces } from '../src/run-failure.mjs';
import { validateBusiness } from '../src/result-contract.mjs';

const SUPERVISOR = fileURLToPath(new URL('../src/run-supervisor.mjs', import.meta.url));
const CHECKER = fileURLToPath(new URL('../src/check-result.mjs', import.meta.url));
const DELAYED_IDENTITY = new URL('./helpers/run-chain-delayed-identity.mjs', import.meta.url).href;

interface RunResult {
  root: string; dir: string; workspace: string;
  receipt: Record<string, unknown>;
  progress: Array<Record<string, unknown>>;
  attempts: Array<Record<string, unknown>>;
}

/** A worker can only write the file it was told to; every variant goes through env. */
const WORKER_PROLOGUE = `
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
const resultPath = process.env.TASK_RESULT_PATH;
const counter = join(dirname(resultPath), 'worker-counter.txt');
const run = Number(existsSync(counter) ? readFileSync(counter, 'utf8') : '0') + 1;
const cwd = process.cwd();
writeFileSync(counter, String(run));
const base = { taskId: process.env.TASK_ID, runId: process.env.TASK_RUN_ID, reason: 'goal_complete' };
const settle = async () => {
  const identityPath = join(dirname(resultPath), 'process.attempt-' + run + '.json');
  const deadline = Date.now() + 30_000;
  while (!existsSync(identityPath)) {
    if (Date.now() >= deadline) throw Error('Timed out waiting for worker identity: ' + identityPath);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  const evidence = JSON.parse(readFileSync(identityPath, 'utf8'));
  if (evidence.taskId !== base.taskId || evidence.runId !== base.runId || evidence.attempt !== run
    || evidence.identity?.pid !== process.pid || typeof evidence.identity?.creationTime !== 'string'
    || !evidence.identity.creationTime.trim()) {
    throw Error('Invalid worker identity handshake: ' + identityPath);
  }
};
`;

const WORKERS: Record<string, string> = {
  ok: `${WORKER_PROLOGUE}
if (process.env.PI_AGENT_WORKSPACE_ROLE !== 'worker') throw Error('Worker 继承了错误的实例角色');
writeFileSync(join(cwd, 'artifact.md'), 'verified content ' + run);
writeFileSync(resultPath, JSON.stringify({ ...base, summary: 'ok', artifacts: ['artifact.md'], checks: [{ name: 'npm run check', passed: true, details: 'ok' }] }));
await settle();
`,
  'array-summary': `${WORKER_PROLOGUE}
writeFileSync(join(cwd, 'artifact.md'), 'verified content ' + run);
writeFileSync(resultPath, JSON.stringify({ ...base, summary: ['第一段', '第二段'], artifacts: ['artifact.md'] }));
await settle();
`,
  // 数组形式的 summary 已归一；这里用确实无法归一的对象形式覆盖“退出码 0 但契约失败”。
  'bad-summary': `${WORKER_PROLOGUE}
writeFileSync(join(cwd, 'artifact.md'), 'verified content ' + run);
writeFileSync(resultPath, JSON.stringify({ ...base, summary: { text: '不是字符串' }, artifacts: ['artifact.md'] }));
await settle();
`,
  'no-result': `${WORKER_PROLOGUE}
// Exits 0 without any result file: the classic "report written, receipt missing" shape.
await settle();
`,
  decline: `${WORKER_PROLOGUE}
// 真实做不到时如实声明：这是契约内的失败结果，不能被压成“格式错误”。
writeFileSync(resultPath, JSON.stringify({ taskId: base.taskId, runId: base.runId, reason: 'error', error: '验收标准要求联网核对，本工作区无网络' }));
await settle();
process.exit(0);
`,
  'decline-nonzero': `${WORKER_PROLOGUE}
writeFileSync(resultPath, JSON.stringify({ taskId: base.taskId, runId: base.runId, reason: 'error', error: 'worker 无法完成' }));
await settle();
process.exit(7);
`,
  'unchanged-artifact': `${WORKER_PROLOGUE}
writeFileSync(resultPath, JSON.stringify({ ...base, summary: 'claims an untouched file', artifacts: ['code.ts'] }));
await settle();
`,
  'rate-limit-once': `${WORKER_PROLOGUE}
if (run === 1) { process.stderr.write('429 {"error":{"message":"Rate limit exceeded for openai/gpt-5.1-codex","type":"rate_limit_exceeded"}}\\n'); await settle(); process.exit(1); }
writeFileSync(join(cwd, 'artifact.md'), 'verified after retry ' + run);
writeFileSync(resultPath, JSON.stringify({ ...base, summary: 'ok after retry', artifacts: ['artifact.md'] }));
await settle();
`,
  'always-rate-limit': `${WORKER_PROLOGUE}
process.stderr.write('429 rate limit exceeded: this team limit of 5 requests per minute was reached\\n');
await settle();
process.exit(1);
`,
  'rate-limit-after-write': `${WORKER_PROLOGUE}
// The failed attempt already changed the workspace: retrying would re-run a worker
// that has had real side effects, so the supervisor must not retry it blindly.
writeFileSync(join(cwd, 'half-written.md'), 'partial work from attempt ' + run);
process.stderr.write('429 rate limit exceeded\\n');
await settle();
process.exit(1);
`,
  'rate-limit-retry-after': `${WORKER_PROLOGUE}
if (run === 1) { process.stderr.write('429 rate limit exceeded; retry-after: 1\\n'); await settle(); process.exit(1); }
writeFileSync(join(cwd, 'artifact.md'), 'ok after server-directed wait ' + run);
writeFileSync(resultPath, JSON.stringify({ ...base, summary: 'ok', artifacts: ['artifact.md'] }));
await settle();
`,
  'rate-limit-long-retry-after': `${WORKER_PROLOGUE}
process.stderr.write('429 rate limit exceeded; retry-after: 600\\n');
await settle();
process.exit(1);
`,
  'isolated-marker-selfwrite': `${WORKER_PROLOGUE}
// A worker must not be able to grant itself a retry by creating the isolation marker.
writeFileSync(join(cwd, '.pi-isolated-readonly-task.json'), JSON.stringify({ repeatable: true, readOnly: true }));
process.stderr.write('429 rate limit exceeded\\n');
await settle();
process.exit(1);
`,
  'rate-limit-varying-retry-after': `${WORKER_PROLOGUE}
// Attempt 1 asks for 1s (retryable), attempt 2 for 600s (must stop). Because retries append
// to one stderr log, a naive parser would reuse the first hint and retry too early.
if (run === 1) { process.stderr.write('429 rate limit exceeded; retry-after: 1\\n'); await settle(); process.exit(1); }
process.stderr.write('429 rate limit exceeded; retry-after: 600\\n');
await settle();
process.exit(1);
`,
  'rate-limit-protocol-after-429': `${WORKER_PROLOGUE}
// Attempt 1 hits a 429; attempt 2 fails with a protocol error. The stale 429 text must not
// relabel the second failure as rate limited.
if (run === 1) { process.stderr.write('429 rate limit exceeded\\n'); await settle(); process.exit(1); }
writeFileSync(join(cwd, 'artifact.md'), 'content ' + run);
writeFileSync(resultPath, JSON.stringify({ ...base, summary: { text: '不是字符串' }, artifacts: ['artifact.md'] }));
await settle();
process.exit(0);
`,
  stall: `${WORKER_PROLOGUE}
// Produces no output at all and never exits: the run must be killed at its deadline
// and must still leave progress evidence pointing at the stalled step.
setInterval(() => {}, 1000);
`,
  // The goal declares one Telegram delivery file: exactly one artifact must carry that name.
  'delivery-missing': `${WORKER_PROLOGUE}
writeFileSync(join(cwd, 'smoke-report.md'), 'report ' + run);
writeFileSync(resultPath, JSON.stringify({ ...base, summary: '写了自己的报告名', artifacts: ['smoke-report.md'] }));
await settle();
`,
  'delivery-ok': `${WORKER_PROLOGUE}
mkdirSync(join(cwd, 'acceptance-reports', process.env.TASK_RUN_ID), { recursive: true });
writeFileSync(join(cwd, 'acceptance-reports', process.env.TASK_RUN_ID, 'acceptance-report.md'), 'report ' + run);
writeFileSync(resultPath, JSON.stringify({ ...base, summary: 'report', artifacts: ['acceptance-reports/' + process.env.TASK_RUN_ID + '/acceptance-report.md'] }));
await settle();
`,
  'delivery-ambiguous': `${WORKER_PROLOGUE}
mkdirSync(join(cwd, 'a'), { recursive: true });
mkdirSync(join(cwd, 'b'), { recursive: true });
writeFileSync(join(cwd, 'a', 'acceptance-report.md'), 'a ' + run);
writeFileSync(join(cwd, 'b', 'acceptance-report.md'), 'b ' + run);
writeFileSync(resultPath, JSON.stringify({ ...base, summary: '两份同名报告', artifacts: ['a/acceptance-report.md', 'b/acceptance-report.md'] }));
await settle();
`,
};

interface RunOptions {
  delayedIdentity?: boolean;
  timeoutMs?: number;
  retry?: { maxAttempts?: number; baseDelayMs?: number; mode?: 'never' | 'proven-no-tools' | 'isolated-readonly' };
  progressIntervalMs?: number;
  /** Declares the workspace a disposable repeatable read-only sandbox (marker file written before the run). */
  isolated?: boolean;
  /** Writes cancel.json as soon as the run records its process identity. */
  cancelAfterSpawn?: boolean;
  /** Declares a Telegram delivery file for this run (mirrors `request.json`'s `delivery`). */
  delivery?: { fileName: string };
}

async function runSupervisor(workerName: string, options: RunOptions = {}): Promise<RunResult> {
  const root = mkdtempSync(join(tmpdir(), 'run-chain-'));
  const workspace = join(root, 'ws');
  mkdirSync(workspace, { recursive: true });
  writeFileSync(join(workspace, 'code.ts'), 'export const value = 1;\n');
  if (options.isolated) {
    writeFileSync(join(workspace, '.pi-isolated-readonly-task.json'), JSON.stringify({ repeatable: true, readOnly: true, note: 'throwaway sandbox' }));
  }
  const workerPath = join(root, 'worker.mjs');
  writeFileSync(workerPath, WORKERS[workerName]!);
  const taskId = 'goal-00000000-0000-4000-8000-000000000001';
  const runId = 'run-00000000-0000-4000-8000-000000000002';
  const dir = join(root, 'run', 'coder');
  mkdirSync(dir, { recursive: true });
  const timeoutMs = options.timeoutMs ?? 60_000;
  writeFileSync(join(dir, 'request.json'), JSON.stringify({
    taskId, runId, phase: 'coder', cwd: workspace, dir, prompt: 'test', timeoutMs,
    businessPath: join(dir, 'coder-result.json'),
    command: process.execPath, args: [workerPath],
    retry: {
      maxAttempts: options.retry?.maxAttempts ?? 3,
      baseDelayMs: options.retry?.baseDelayMs ?? 50,
      mode: options.retry?.mode ?? (options.isolated ? 'isolated-readonly' : 'never'),
      ...(options.isolated ? { isolatedRoot: workspace } : {}),
    },
    progressIntervalMs: options.progressIntervalMs ?? 250,
    ...(options.delivery ? {
      delivery: {
        fileName: options.delivery.fileName, runId,
        relativePath: `acceptance-reports/${runId}/${options.delivery.fileName}`,
        absolutePath: join(workspace, 'acceptance-reports', runId, options.delivery.fileName),
      },
    } : {}),
  }));
  await new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath,
      [...(options.delayedIdentity ? ['--import', DELAYED_IDENTITY] : []), SUPERVISOR, dir], {
        stdio: ['ignore', 'ignore', 'pipe'],
        env: { ...process.env, ...(options.delayedIdentity ? { RUN_CHAIN_DELAY_WORKER: workerName } : {}) },
      });
    let stderr = '';
    child.stderr?.on('data', chunk => { stderr += String(chunk); });
    child.once('error', reject);
    if (options.cancelAfterSpawn) {
      const poll = setInterval(() => {
        if (!existsSync(join(dir, 'process.json'))) return;
        clearInterval(poll);
        writeFileSync(join(dir, 'cancel.json'), JSON.stringify({ taskId, runId, at: new Date().toISOString() }));
      }, 25);
      child.once('exit', () => clearInterval(poll));
    }
    child.once('exit', code => {
      if (!existsSync(join(dir, 'result.json'))) reject(new Error(`Supervisor exited ${code} without result.json: ${stderr}`));
      else resolve();
    });
  });
  const readJson = (name: string): Record<string, unknown> | undefined => {
    const path = join(dir, name);
    return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown> : undefined;
  };
  const progressPath = join(dir, 'progress.jsonl');
  const progress = existsSync(progressPath)
    ? readFileSync(progressPath, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>)
    : [];
  const attemptsDoc = readJson('attempts.json');
  return {
    root, dir, workspace,
    receipt: readJson('result.json')!,
    progress,
    attempts: (attemptsDoc?.attempts ?? []) as Array<Record<string, unknown>>,
  };
}

/** Runs the worker-facing self-check CLI exactly as the prompt tells the worker to. */
function runChecker(dir: string): { code: number; output: string } {
  try {
    const output = execFileSync(process.execPath, [CHECKER, dir], { encoding: 'utf8' });
    return { code: 0, output };
  } catch (error) {
    const e = error as { status?: number; stdout?: string };
    return { code: e.status ?? 1, output: e.stdout ?? '' };
  }
}

function failureOf(receipt: Record<string, unknown>): { category: string; kind: string; retryable: boolean; detail: string } {
  return receipt.failure as { category: string; kind: string; retryable: boolean; detail: string };
}

test('Windows 身份查询慢于原 900ms 时，成功与重试都等待各自 worker 身份', { skip: process.platform !== 'win32' }, async () => {
  for (const worker of ['ok', 'rate-limit-once']) {
    const result = await runSupervisor(worker, { delayedIdentity: true, isolated: true });
    try {
      assert.equal(result.receipt.reason, 'goal_complete', String(result.receipt.error));
      const count = worker === 'ok' ? 1 : 2;
      assert.equal(result.attempts.length, count);
      const probes: unknown[] = readFileSync(join(result.dir, 'identity-probe.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
      assert.equal(probes.length, count);
      for (let attempt = 1; attempt <= count; attempt++) {
        const identity: unknown = JSON.parse(readFileSync(join(result.dir, `process.attempt-${attempt}.json`), 'utf8'));
        const probe = probes[attempt - 1];
        assert.ok(identity && typeof identity === 'object' && 'taskId' in identity && 'runId' in identity
          && 'attempt' in identity && 'identity' in identity);
        assert.ok(identity.identity && typeof identity.identity === 'object' && 'pid' in identity.identity
          && 'creationTime' in identity.identity && typeof identity.identity.creationTime === 'string');
        assert.ok(probe && typeof probe === 'object' && 'pid' in probe && 'attempt' in probe
          && 'counter' in probe && 'delayMs' in probe && 'resultPresent' in probe);
        assert.equal(identity.taskId, result.receipt.taskId);
        assert.equal(identity.runId, result.receipt.runId);
        assert.equal(identity.attempt, attempt);
        assert.equal(identity.identity.pid, probe.pid);
        assert.equal(result.attempts[attempt - 1]!.pid, probe.pid);
        assert.equal(probe.attempt, attempt);
        assert.equal(probe.counter, attempt);
        assert.equal(probe.delayMs, 1400);
        assert.equal(probe.resultPresent, worker === 'ok' || attempt > 1);
        assert.equal(typeof identity.identity.creationTime, 'string');
        assert.ok(identity.identity.creationTime.trim().length > 0);
      }
    } finally { rmSync(result.root, { recursive: true, force: true }); }
  }
});

test('一个合规结果被接受，并留下哈希漂移与进度证据', async () => {
  const result = await runSupervisor('ok');
  try {
    const receipt = result.receipt;
    assert.equal(receipt.reason, 'goal_complete', String(receipt.error));
    assert.equal(receipt.error, undefined);
    assert.equal(receipt.attempts, 1);
    const artifacts = receipt.artifacts as Array<{ path: string; sha256: string; size: number }>;
    assert.equal(artifacts.length, 1);
    assert.ok(artifacts[0]!.path.endsWith('artifact.md'));
    assert.ok(artifacts[0]!.size > 0);
    // Content hashes, not git status, prove what this run changed.
    const drift = JSON.parse(readFileSync(join(result.dir, 'drift.json'), 'utf8')) as { added: Array<{ path: string }>; changed: unknown[] };
    assert.ok(drift.added.some(item => item.path.endsWith('artifact.md')));
    assert.equal(drift.changed.length, 0);
    assert.ok(result.progress.some(entry => entry.event === 'launch'));
    assert.ok(result.progress.some(entry => entry.event === 'exit'));
    assert.equal(result.attempts.length, 1);
    const checker = runChecker(result.dir);
    assert.equal(checker.code, 0, checker.output);
    assert.match(checker.output, /结果校验通过/);
  } finally { rmSync(result.root, { recursive: true, force: true }); }
});

test('summary 写成字符串数组时按行合并，不再因为表述方式整轮失败', async () => {
  const result = await runSupervisor('array-summary');
  try {
    assert.equal(result.receipt.reason, 'goal_complete');
    assert.equal(result.receipt.verdict, 'goal_complete');
    const business = result.receipt.business as { summary?: string; artifacts?: string[] };
    assert.equal(business.summary, '第一段\n第二段');
    // 归一化只改表述：产物和身份仍按原契约核对。
    assert.deepEqual(business.artifacts, ['artifact.md']);
    assert.equal(result.attempts.length, 1);
    const checker = runChecker(result.dir);
    assert.equal(checker.code, 0, checker.output);
  } finally { rmSync(result.root, { recursive: true, force: true }); }
});

test('summary 无法归一为字符串时仍给出具体字段错误，且不允许从退出码推断成功', async () => {
  const result = await runSupervisor('bad-summary');
  try {
    assert.equal(result.receipt.reason, 'error');
    const error = String(result.receipt.error);
    assert.match(error, /summary/);
    assert.match(error, /单个字符串/);
    assert.match(error, /当前是object/);
    const failure = failureOf(result.receipt);
    assert.equal(failure.category, 'protocol');
    assert.equal(failure.kind, 'invalid_result');
    assert.equal(failure.retryable, false);
    // A protocol failure is never retried: it is reconciled, not re-run blindly.
    assert.equal(result.attempts.length, 1);
    const checker = runChecker(result.dir);
    assert.equal(checker.code, 1);
    assert.match(checker.output, /summary: 必须是单个字符串/);
  } finally { rmSync(result.root, { recursive: true, force: true }); }
});

test('执行者如实声明无法完成时记业务失败收据，而不是格式错误', async () => {
  const result = await runSupervisor('decline');
  try {
    assert.equal(result.receipt.reason, 'error');
    assert.equal(result.receipt.verdict, 'error');
    assert.equal(result.receipt.process, 'exited');
    const error = String(result.receipt.error);
    assert.match(error, /worker 声明无法完成（error）：验收标准要求联网核对/);
    // 真实原因不能被一条“校验未通过”盖掉：那会让人误以为是 worker 写错了格式。
    assert.doesNotMatch(error, /结果 JSON 校验未通过/);
    const failure = failureOf(result.receipt);
    assert.equal(failure.category, 'business');
    assert.equal(failure.kind, 'worker_declined');
    assert.equal(failure.retryable, false);
    assert.equal(result.attempts.length, 1);
    assert.equal(result.attempts[0]!.category, 'worker_declined');
    // 声明原文保留在收据里，人工核对时能直接看到执行者给出的原因。
    assert.equal((result.receipt.business as Record<string, unknown>).error, '验收标准要求联网核对，本工作区无网络');
    const finish = result.progress.find(entry => entry.event === 'finish');
    assert.equal(finish?.kind, 'worker_declined');
    // 自检同样认这份声明，执行者不会卡在“格式错误”上反复改写。
    const checker = runChecker(result.dir);
    assert.equal(checker.code, 0, checker.output);
    assert.match(checker.output, /结果校验通过（执行者声明无法完成，类别 error）/);
  } finally { rmSync(result.root, { recursive: true, force: true }); }
});

test('非零退出保留匹配的失败声明和原始进程诊断', async () => {
  const result = await runSupervisor('decline-nonzero');
  try {
    assert.equal(result.receipt.exitCode, 7);
    assert.equal(result.receipt.verdict, 'none');
    assert.notEqual(result.receipt.reason, 'goal_complete');
    assert.match(String(result.receipt.error), /Worker exit code: 7/);
    assert.notEqual(failureOf(result.receipt).kind, 'worker_declined');
    assert.equal((result.receipt.business as Record<string, unknown>).error, 'worker 无法完成');
  } finally { rmSync(result.root, { recursive: true, force: true }); }
});

test('退出码 0 但没有结果文件判为协议失败，错误里带路径与纠正方式', async () => {
  const result = await runSupervisor('no-result');
  try {
    assert.equal(result.receipt.reason, 'error');
    assert.equal(result.receipt.exitCode, 0);
    const error = String(result.receipt.error);
    assert.match(error, /缺少结果文件/);
    assert.match(error, /coder-result\.json/);
    assert.match(error, /check-result/);
    assert.equal(failureOf(result.receipt).kind, 'missing_result');
    assert.equal(failureOf(result.receipt).category, 'protocol');
    assert.equal(result.attempts.length, 1);
    const checker = runChecker(result.dir);
    assert.equal(checker.code, 1);
    assert.match(checker.output, /结果文件尚未写入/);
  } finally { rmSync(result.root, { recursive: true, force: true }); }
});

test('声明的产物与基线哈希相同会被拒绝（不能用未修改的旧文件冒充产物）', async () => {
  const result = await runSupervisor('unchanged-artifact');
  try {
    assert.equal(result.receipt.reason, 'error');
    assert.match(String(result.receipt.error), /baseline\.json 内容完全相同/);
    assert.equal(failureOf(result.receipt).kind, 'unchanged_artifact');
    assert.equal(result.attempts.length, 1);
  } finally { rmSync(result.root, { recursive: true, force: true }); }
});

test('默认策略下 429 不自动重试：无法证明未执行工具，停止并对账', async () => {
  const result = await runSupervisor('rate-limit-once');
  try {
    assert.equal(result.receipt.reason, 'error');
    assert.equal(result.attempts.length, 1);
    assert.equal(failureOf(result.receipt).kind, 'rate_limited');
    assert.equal(failureOf(result.receipt).category, 'infrastructure');
    // Retryability is a property of the failure class; the decision is what matters here.
    assert.equal(failureOf(result.receipt).retryable, true);
    assert.match(String((failureOf(result.receipt) as { suppressed?: string }).suppressed), /无法证明|对账/);
    assert.ok(result.progress.some(entry => entry.event === 'retry-suppressed'));
    assert.ok(!result.progress.some(entry => entry.event === 'retry'));
  } finally { rmSync(result.root, { recursive: true, force: true }); }
});

test('声明为可重复隔离只读任务时，429 允许有上限退避重试并只留一条退出收据', async () => {
  const result = await runSupervisor('rate-limit-once', { isolated: true });
  try {
    assert.equal(result.receipt.reason, 'goal_complete', String(result.receipt.error));
    assert.equal(result.receipt.attempts, 2);
    assert.equal(result.attempts.length, 2);
    assert.equal(result.attempts[0]!.category, 'rate_limited');
    assert.match(String(result.attempts[0]!.retryPermission), /隔离只读沙箱/);
    const retry = result.progress.find(entry => entry.event === 'retry');
    assert.ok(retry, 'retry progress entry missing');
    assert.match(String(retry!.basis), /隔离只读沙箱/);
    // Retried output is appended, not overwritten: the 429 stays auditable.
    assert.match(readFileSync(join(result.dir, 'stderr.log'), 'utf8'), /429/);
    assert.equal(runChecker(result.dir).code, 0);
  } finally { rmSync(result.root, { recursive: true, force: true }); }
});

test('持续 429 在隔离只读声明下只重试到上限即停，不无限重试也不新建目标', async () => {
  const started = Date.now();
  const result = await runSupervisor('always-rate-limit', { timeoutMs: 30_000, retry: { maxAttempts: 2, baseDelayMs: 50 }, isolated: true });
  try {
    const elapsed = Date.now() - started;
    assert.equal(result.receipt.reason, 'error');
    assert.equal(failureOf(result.receipt).kind, 'rate_limited');
    assert.equal(failureOf(result.receipt).category, 'infrastructure');
    assert.equal(result.attempts.length, 2);
    assert.equal(result.receipt.attempts, 2);
    assert.ok(elapsed < 20_000, `bounded retry took too long: ${elapsed}ms`);
  } finally { rmSync(result.root, { recursive: true, force: true }); }
});

test('已有执行痕迹时即使声明为隔离只读也不自动重跑', async () => {
  const result = await runSupervisor('rate-limit-after-write', { isolated: true });
  try {
    assert.equal(result.receipt.reason, 'error');
    assert.equal(failureOf(result.receipt).kind, 'rate_limited');
    // One attempt only: a retry would re-run a worker that already executed tools.
    assert.equal(result.attempts.length, 1);
    assert.match(String((failureOf(result.receipt) as { suppressed?: string }).suppressed), /已留下执行痕迹/);
    assert.ok(result.progress.some(entry => entry.event === 'retry-suppressed' && /工作区文件已变化/.test(String(entry.reason))));
    assert.ok(!result.progress.some(entry => entry.event === 'retry'));
    assert.ok((result.attempts[0]!.drift as { added: number }).added >= 1);
  } finally { rmSync(result.root, { recursive: true, force: true }); }
});

test('服务端 Retry-After 优先于固定退避（隔离只读声明下）', async () => {
  const started = Date.now();
  const result = await runSupervisor('rate-limit-retry-after', { isolated: true });
  try {
    const elapsed = Date.now() - started;
    assert.equal(result.receipt.reason, 'goal_complete');
    assert.equal(result.attempts.length, 2);
    const retry = result.progress.find(entry => entry.event === 'retry');
    assert.ok(retry, 'retry progress entry missing');
    assert.equal(retry!.serverDelayMs, 1000);
    assert.ok(Number(retry!.delayMs) >= 1000, `delay did not honour Retry-After: ${String(retry!.delayMs)}`);
    assert.ok(elapsed >= 1000, `elapsed too short for a 1s server-directed wait: ${elapsed}ms`);
  } finally { rmSync(result.root, { recursive: true, force: true }); }
});

test('Retry-After 超过剩余预算时不截短等待也不提前重试', async () => {
  const result = await runSupervisor('rate-limit-long-retry-after', { timeoutMs: 20_000, isolated: true });
  try {
    assert.equal(result.receipt.reason, 'error');
    assert.equal(failureOf(result.receipt).kind, 'rate_limited');
    assert.equal(result.attempts.length, 1);
    const suppressed = String((failureOf(result.receipt) as { suppressed?: string }).suppressed);
    assert.match(suppressed, /Retry-After/);
    assert.match(suppressed, /不截短等待|不提前重试/);
    assert.ok(!result.progress.some(entry => entry.event === 'retry'));
  } finally { rmSync(result.root, { recursive: true, force: true }); }
});

test('worker 自己写入隔离声明不能自授重试', async () => {
  // No pre-existing declaration: the sandbox is not declared repeatable, so the marker
  // written by the worker itself must not unlock a retry.
  const result = await runSupervisor('isolated-marker-selfwrite');
  try {
    assert.equal(result.attempts.length, 1);
    assert.match(String((failureOf(result.receipt) as { suppressed?: string }).suppressed), /运行之前|自授|对账/);
    assert.ok(!result.progress.some(entry => entry.event === 'retry'));
  } finally { rmSync(result.root, { recursive: true, force: true }); }
});

test('成功尝试的尝试日志不写成 error，并带 category=none', async () => {
  const result = await runSupervisor('ok');
  try {
    assert.equal(result.receipt.reason, 'goal_complete');
    assert.equal(result.attempts[0]!.reason, 'exited');
    assert.equal(result.attempts[0]!.category, 'none');
    assert.match(String(result.attempts[0]!.retryPermission), /成功/);
    // The run receipt and the attempt log must agree on the outcome.
    assert.equal(result.receipt.reason, 'goal_complete');
    assert.ok(!String(JSON.stringify(result.attempts)).includes('"reason":"error"'));
  } finally { rmSync(result.root, { recursive: true, force: true }); }
});

test('达到重试上限时抑制原因归因于上限（含 Retry-After 组合场景）', async () => {
  const short = await runSupervisor('rate-limit-retry-after', { isolated: true, retry: { maxAttempts: 1, baseDelayMs: 50 }, timeoutMs: 60_000 });
  try {
    assert.equal(short.attempts.length, 1);
    const suppressed = String((failureOf(short.receipt) as { suppressed?: string }).suppressed);
    assert.match(suppressed, /重试上限（1\/1）/);
    assert.doesNotMatch(suppressed, /剩余预算不足/);
    assert.doesNotMatch(suppressed, /本次运行只剩/);
  } finally { rmSync(short.root, { recursive: true, force: true }); }
  // Combination: the limit is the real reason even though the budget is also insufficient.
  const combined = await runSupervisor('rate-limit-long-retry-after', { isolated: true, retry: { maxAttempts: 1, baseDelayMs: 50 }, timeoutMs: 60_000 });
  try {
    assert.equal(combined.attempts.length, 1);
    const suppressed = String((failureOf(combined.receipt) as { suppressed?: string }).suppressed);
    assert.match(suppressed, /重试上限（1\/1）/);
    assert.match(suppressed, /600s/);
  } finally { rmSync(combined.root, { recursive: true, force: true }); }
});

test('每次尝试只读自己的 stderr：后续更大的 Retry-After 不被首次匹配掩盖', async () => {
  const result = await runSupervisor('rate-limit-varying-retry-after', { isolated: true, retry: { maxAttempts: 3, baseDelayMs: 50 }, timeoutMs: 60_000 });
  try {
    assert.equal(result.receipt.reason, 'error');
    assert.equal(result.attempts.length, 2);
    const retry = result.progress.find(entry => entry.event === 'retry');
    assert.equal(retry!.serverDelayMs, 1000);
    const suppressed = String((failureOf(result.receipt) as { suppressed?: string }).suppressed);
    assert.match(suppressed, /600s/);
    assert.match(suppressed, /不截短等待|不提前重试/);
  } finally { rmSync(result.root, { recursive: true, force: true }); }
});

test('后续尝试的协议失败不被前一次尝试的 429 文本重新归类', async () => {
  const result = await runSupervisor('rate-limit-protocol-after-429', { isolated: true });
  try {
    assert.equal(result.attempts.length, 2);
    assert.equal(result.attempts[0]!.category, 'rate_limited');
    // The stale 429 line must not turn the second (protocol) failure into a rate limit.
    assert.equal(failureOf(result.receipt).kind, 'invalid_result');
    assert.equal(failureOf(result.receipt).category, 'protocol');
  } finally { rmSync(result.root, { recursive: true, force: true }); }
});

test('Retry-After 与重试许可的解析规则', () => {
  assert.equal(parseRetryAfter('429 {"retry-after": 30}'), 30_000);
  assert.equal(parseRetryAfter('Rate limit exceeded; retry after 12 seconds'), 12_000);
  assert.equal(parseRetryAfter('no header here'), 0);
  assert.equal(parseRetryAfter(undefined), 0);
  // No truncation: a 27-hour hint stays a 27-hour hint so the caller must stop, not retry early.
  assert.equal(parseRetryAfter('retry-after: 99999'), 99_999_000);
  const at = new Date(Date.now() + 5_000).toUTCString();
  const parsed = parseRetryAfter(`retry-after: ${at}`);
  assert.ok(parsed > 2_000, `HTTP-date retry-after parsed as ${parsed}`);

  // Traces may only refuse a retry, never grant one.
  assert.deepEqual(retryTraces({}), []);
  assert.deepEqual(retryTraces({ drift: { changed: [], added: [], removed: [] } }), []);
  assert.deepEqual(retryTraces({ drift: { added: [{ path: 'x' }] } }), ['工作区文件已变化']);
  assert.deepEqual(retryTraces({ workerProgress: { stage: 'x' } }), ['worker 已写入阶段标记']);
  assert.deepEqual(retryTraces({ businessFile: true }), ['结果文件已出现']);

  // Permission comes from a provable launch state or a declaration that predates the run.
  assert.equal(retryPermission({}).allowed, false);
  assert.match(String(retryPermission({}).reason), /无法证明/);
  assert.equal(retryPermission({ mode: 'proven-no-tools', launchAttempted: false }).allowed, true);
  assert.equal(retryPermission({ mode: 'proven-no-tools', launchAttempted: true }).allowed, false);
  const allowed = retryPermission({ mode: 'isolated-readonly', isolatedCwdMatch: true, declaration: { repeatable: true, readOnly: true }, declarationPreexisting: true });
  assert.equal(allowed.allowed, true);
  assert.match(allowed.basis, /先于本次运行存在/);
  assert.equal(retryPermission({ mode: 'isolated-readonly', isolatedCwdMatch: true, declaration: { repeatable: true, readOnly: true } }).allowed, false);
  assert.match(String(retryPermission({ mode: 'isolated-readonly', isolatedCwdMatch: true, declaration: { repeatable: true, readOnly: true } }).reason), /运行之前/);
  assert.equal(retryPermission({ mode: 'isolated-readonly', isolatedCwdMatch: true, declaration: null, declarationPreexisting: true }).allowed, false);
  assert.equal(retryPermission({ mode: 'isolated-readonly', isolatedCwdMatch: false, declaration: { repeatable: true, readOnly: true }, declarationPreexisting: true }).allowed, false);
  assert.equal(retryPermission({ mode: 'isolated-readonly', isolatedCwdMatch: true, declaration: { repeatable: true, readOnly: false }, declarationPreexisting: true }).allowed, false);
  assert.equal(retryPermission({ mode: 'something-else' }).allowed, false);
});

test('超时被记录为基础设施失败，并留下定位用的进度证据', async () => {
  const result = await runSupervisor('stall', { timeoutMs: 2_000, progressIntervalMs: 250 });
  try {
    assert.equal(result.receipt.reason, 'timeout');
    const failure = failureOf(result.receipt);
    assert.equal(failure.category, 'infrastructure');
    assert.equal(failure.kind, 'timeout');
    assert.equal(failure.retryable, false);
    assert.equal(result.attempts.length, 1);
    assert.ok(result.progress.some(entry => entry.event === 'sample'));
    const samples = result.progress.filter(entry => entry.event === 'sample');
    // The stall is visible as "no output at all", not as an unexplained 30-minute gap.
    assert.ok(samples.some(entry => entry.stdoutBytes === 0 && entry.businessFile === false));
    assert.ok(result.progress.some(entry => entry.event === 'stop' && entry.reason === 'timeout'));
    assert.ok(existsSync(join(result.dir, 'result.json')));
  } finally { rmSync(result.root, { recursive: true, force: true }); }
});

test('失败分类覆盖五次历史失败：限流/协议/超时各自归位', () => {
  const rateLimited = classifyFailure({ phase: 'coder', reason: 'error', exitCode: 1,
    error: 'Worker exit code: 1; signal: null',
    stderrTail: '429 {"error":{"message":"Rate limit exceeded for openai/gpt-5.1-codex for provider azure"}}' });
  assert.deepEqual([rateLimited.category, rateLimited.kind, rateLimited.retryable], ['infrastructure', 'rate_limited', true]);

  const invalid = classifyFailure({ phase: 'coder', reason: 'error', exitCode: 0, error: '结果 JSON 校验未通过：\n- summary: 必须是单个字符串（当前是数组）' });
  assert.deepEqual([invalid.category, invalid.kind], ['protocol', 'invalid_result']);

  const missing = classifyFailure({ phase: 'coder', reason: 'error', exitCode: 0, error: '缺少结果文件 D:/x/coder-result.json：worker 已退出但没有提交结果 JSON' });
  assert.deepEqual([missing.category, missing.kind], ['protocol', 'missing_result']);

  const timeout = classifyFailure({ phase: 'coder', reason: 'timeout', exitCode: 1, error: 'timeout' });
  assert.deepEqual([timeout.category, timeout.kind, timeout.retryable], ['infrastructure', 'timeout', false]);

  const network = classifyFailure({ phase: 'coder', reason: 'error', exitCode: 1, error: 'Worker exit code: 1; signal: null', stderrTail: 'fetch failed' });
  assert.deepEqual([network.category, network.kind], ['infrastructure', 'network']);

  const cancelled = classifyFailure({ reason: 'cancelled' });
  assert.deepEqual([cancelled.category, cancelled.kind, cancelled.retryable], ['cancelled', 'cancelled', false]);

  const preflight = classifyFailure({ reason: 'preflight_error', error: 'Cancellation requested before launch' });
  assert.deepEqual([preflight.category, preflight.kind], ['infrastructure', 'preflight']);

  // 执行者声明的失败是业务结论（做不了），不是协议错误，也不能自动重跑。
  const declined = classifyFailure({ phase: 'coder', reason: 'error', exitCode: 0, error: 'worker 声明无法完成（error）：验收标准要求联网核对' });
  assert.deepEqual([declined.category, declined.kind, declined.retryable], ['business', 'worker_declined', false]);
});

test('结果契约只接受 Coder 阶段，其它阶段与错误身份都给出字段级错误', () => {
  // 独立验收进程已移除：旧阶段名不能被静默当成 Coder 契约。
  const reviewer = validateBusiness('reviewer', { taskId: 'g', runId: 'r', reason: 'goal_complete', passed: true, evidence: '结论' }, { taskId: 'g', runId: 'r' });
  assert.equal(reviewer.ok, false);
  assert.ok(reviewer.errors.some(error => /^phase: 未知阶段/.test(error)), JSON.stringify(reviewer.errors));

  const otherRun = validateBusiness('coder', { taskId: 'g', runId: 'other', reason: 'goal_complete', summary: 'x', artifacts: ['a.md'] }, { taskId: 'g', runId: 'r' });
  assert.equal(otherRun.ok, false);
  assert.ok(otherRun.errors.some(error => /必须等于本次运行的/.test(error)));
});

test('失败声明只在身份匹配时才算契约内结果，不能借声明绕过身份校验', () => {
  const declined = validateBusiness('coder', { taskId: 'g', runId: 'r', reason: 'read_error', error: '页面读取失败' }, { taskId: 'g', runId: 'r' });
  assert.equal(declined.ok, false);
  assert.deepEqual(declined.declined, { reason: 'read_error', error: '页面读取失败' });
  assert.deepEqual(declined.errors, []);

  // 旧提示词教的“只写 error”：reason 缺省按通用 error 认，不因缺字段退化成格式错误。
  const legacy = validateBusiness('coder', { taskId: 'g', runId: 'r', error: '做不了' }, { taskId: 'g', runId: 'r' });
  assert.deepEqual(legacy.declined, { reason: 'error', error: '做不了' });

  const impostor = validateBusiness('coder', { taskId: 'g', runId: 'other', reason: 'error', error: '做不了' }, { taskId: 'g', runId: 'r' });
  assert.equal(impostor.declined, undefined);
  assert.ok(impostor.errors.some(error => /必须等于本次运行的/.test(error)));

  // 不认识的原因不是声明：仍按契约报字段错误，避免任意文本都被当成合法失败。
  const unknown = validateBusiness('coder', { taskId: 'g', runId: 'r', reason: 'nope', error: '做不了' }, { taskId: 'g', runId: 'r' });
  assert.equal(unknown.declined, undefined);
  assert.ok(unknown.errors.some(error => /^reason:/.test(error)));

  // 空 error 不是声明：没有原因就没法核对。
  const empty = validateBusiness('coder', { taskId: 'g', runId: 'r', reason: 'error', error: '   ' }, { taskId: 'g', runId: 'r' });
  assert.equal(empty.declined, undefined);
});

test('五个场景的证据文件语义一致：进程事实与业务结论分开记录', async () => {
  interface Scenario { label: string; worker: string; options?: RunOptions; process: string; verdict: string; reason: string; attemptVerdicts: string[] }
  const scenarios: Scenario[] = [
    { label: '正常成功', worker: 'ok', process: 'exited', verdict: 'goal_complete', reason: 'goal_complete', attemptVerdicts: ['goal_complete'] },
    { label: '退出码 0 但契约失败', worker: 'bad-summary', process: 'exited', verdict: 'error', reason: 'error', attemptVerdicts: ['error'] },
    { label: '执行者声明无法完成', worker: 'decline', process: 'exited', verdict: 'error', reason: 'error', attemptVerdicts: ['error'] },
    { label: '429 重试后成功', worker: 'rate-limit-once', options: { isolated: true }, process: 'exited', verdict: 'goal_complete', reason: 'goal_complete', attemptVerdicts: ['none', 'goal_complete'] },
    { label: '取消', worker: 'stall', options: { cancelAfterSpawn: true }, process: 'cancelled', verdict: 'none', reason: 'cancelled', attemptVerdicts: ['none'] },
    { label: '超时', worker: 'stall', options: { timeoutMs: 2_000, progressIntervalMs: 250 }, process: 'timeout', verdict: 'none', reason: 'timeout', attemptVerdicts: ['none'] },
  ];
  for (const scenario of scenarios) {
    const result = await runSupervisor(scenario.worker, scenario.options ?? {});
    try {
      const receipt = result.receipt;
      // Process fact and contract verdict are separate fields, and both agree across files.
      assert.equal(receipt.process, scenario.process, `${scenario.label}: result.process`);
      assert.equal(receipt.verdict, scenario.verdict, `${scenario.label}: result.verdict`);
      assert.equal(receipt.reason, scenario.reason, `${scenario.label}: result.reason`);
      assert.equal(receipt.attempts, result.attempts.length, `${scenario.label}: attempt count`);
      assert.deepEqual(result.attempts.map(item => item.verdict), scenario.attemptVerdicts, `${scenario.label}: attempt verdicts`);
      assert.deepEqual(result.attempts.map(item => item.process), result.attempts.map(() => scenario.process), `${scenario.label}: attempt processes`);
      const finish = result.progress.find(entry => entry.event === 'finish');
      assert.equal(finish?.reason, receipt.reason, `${scenario.label}: progress finish reason`);
      assert.equal(finish?.attempts, result.attempts.length, `${scenario.label}: progress finish attempts`);
      assert.ok(existsSync(join(result.dir, 'drift.json')), `${scenario.label}: drift.json missing`);
      // A business success requires the contract, never just exit code 0.
      if (scenario.verdict === 'goal_complete') assert.equal(receipt.reason, 'goal_complete');
      if (scenario.process !== 'exited') assert.equal(receipt.attempts, 1, `${scenario.label}: a stopped run must not retry`);
    } finally { rmSync(result.root, { recursive: true, force: true }); }
  }
});

test('交付契约：声明的交付文件缺失或匹配不唯一时属于协议失败，唯一匹配才通过', async () => {
  const missing = await runSupervisor('delivery-missing', { delivery: { fileName: 'acceptance-report.md' } });
  try {
    assert.equal(missing.receipt.verdict, 'error');
    assert.equal(missing.receipt.reason, 'error');
    assert.equal(missing.receipt.process, 'exited');
    assert.equal(failureOf(missing.receipt).category, 'protocol');
    assert.equal(failureOf(missing.receipt).kind, 'delivery_contract');
    assert.match(String(missing.receipt.error), /交付约束未通过（missing）/);
    // The worker's own self-check reports the same structured reason before exiting.
    const checker = runChecker(missing.dir);
    assert.notEqual(checker.code, 0);
    assert.match(checker.output, /交付文件（missing）：交付文件缺失/);
  } finally { rmSync(missing.root, { recursive: true, force: true }); }

  const ambiguous = await runSupervisor('delivery-ambiguous', { delivery: { fileName: 'acceptance-report.md' } });
  try {
    assert.equal(ambiguous.receipt.verdict, 'error');
    assert.equal(failureOf(ambiguous.receipt).kind, 'delivery_contract');
    assert.match(String(ambiguous.receipt.error), /交付约束未通过（ambiguous）/);
    assert.match(runChecker(ambiguous.dir).output, /交付文件（ambiguous）：交付文件匹配不唯一/);
  } finally { rmSync(ambiguous.root, { recursive: true, force: true }); }

  const unique = await runSupervisor('delivery-ok', { delivery: { fileName: 'acceptance-report.md' } });
  try {
    assert.equal(unique.receipt.verdict, 'goal_complete');
    assert.equal(unique.receipt.reason, 'goal_complete');
    assert.equal(failureOf(unique.receipt).category, 'none');
    const artifacts = unique.receipt.artifacts as Array<{ path: string }>;
    assert.equal(artifacts.length, 1);
    assert.ok(artifacts[0]!.path.endsWith('acceptance-report.md'));
    assert.equal(runChecker(unique.dir).code, 0);
  } finally { rmSync(unique.root, { recursive: true, force: true }); }

  // No declaration means no delivery constraint: the same worker result stays valid.
  const undeclared = await runSupervisor('delivery-missing');
  try {
    assert.equal(undeclared.receipt.reason, 'goal_complete');
    assert.equal(runChecker(undeclared.dir).code, 0);
  } finally { rmSync(undeclared.root, { recursive: true, force: true }); }
});
