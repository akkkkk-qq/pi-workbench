// This process survives the calling Pi turn. It owns one finite worker at a time.
//
// Evidence rules kept from the original design:
//   * `baseline.json`, the per-attempt `process.attempt-N.json`, `drift.json` and the final
//     `result.json` are immutable records. `process.json` is explicitly the *current* attempt's
//     identity so the orchestrator can still prove liveness while retries are in flight.
//   * Exit code 0, a written report file or non-empty stdout never turn into success here: only a
//     contract-valid business result does.
// Added for the run-chain repair:
//   * a bounded, deadline-aware retry for rate-limited (429/quota) failures only;
//   * `progress.jsonl` with per-attempt samples plus worker-written stage markers, so a timeout
//     can be located instead of just extended;
//   * `drift.json`, a content-hash diff against the run baseline, so "verified without changing
//     code" is proven by hashes rather than by an unchanged `git status`.
import { spawn, execFileSync } from 'node:child_process';
import { closeSync, existsSync, openSync, readFileSync, statSync } from 'node:fs';
import { join, resolve, isAbsolute } from 'node:path';
import { appendLine, baseline, diffBaseline, hash, immutable, read, replace } from './run-files.mjs';
import { canonicalPath, samePath } from './fs-paths.mjs';
import { checkDeliveryArtifacts } from './delivery-contract.mjs';
import { formatContractErrors, normalizeBusiness, validateArtifacts, validateBusiness } from './result-contract.mjs';
import { classifyFailure, failureLabel, parseRetryAfter, retryPermission, retryTraces } from './run-failure.mjs';

/** A rate-limit retry is only worth starting when this much budget is left. */
const MIN_ATTEMPT_MS = 5_000;

const dir = process.argv[2];
const spec = read(join(dir, 'request.json'));
const progressPath = join(dir, 'progress.jsonl');
const stdoutPath = join(dir, 'stdout.log');
const stderrPath = join(dir, 'stderr.log');
// 监督器自己的启动时间用于预算与身份；收据里的 startedAt 是 run 的认领时间。
const supervisorStartedAt = new Date().toISOString();
const startedAtMs = Date.parse(supervisorStartedAt);
/** 认领时间由 request.json 带入并原样写回；缺失时（旧调用方）退回监督器启动时间。 */
const receiptStartedAt = typeof spec.startedAt === 'string' && spec.startedAt ? spec.startedAt : supervisorStartedAt;
/** One budget covers every attempt and backoff; the caller waits for `timeoutMs` + a margin. */
const deadlineMs = startedAtMs + Math.max(Number(spec.timeoutMs) || 0, 1);
const retry = normalizeRetry(spec.retry);
const sampleIntervalMs = Math.max(250, Math.min(Number(spec.progressIntervalMs) || 5_000, 60_000));

let identity = null, exitCode = null, signal = null, reason = 'error', error;
let business = null, artifacts = [], launchAttempted = false, before = null, failure = null;
/** Process fact (how the worker ended) is recorded separately from the contract verdict. */
let processOutcome = 'not_launched', verdict = 'none';
const attempts = [];

// 监督器自身身份单独落盘：taskkill 成功或父 PID 消失都不足以证明执行已停止，
// 续作评估需要同时核实 worker 与监督器都不在运行。记录失败不阻断执行，缺失会成为停止证明的缺口。
try {
  immutable(join(dir, 'supervisor.json'), { version: 1, taskId: spec.taskId, runId: spec.runId,
    identity: { pid: process.pid, creationTime: birthTime(process.pid) }, startedAt: supervisorStartedAt });
} catch (e) {
  try { note({ event: 'supervisor-identity-failed', error: e.message }); } catch { /* best effort */ }
}

function normalizeRetry(value) {
  const maxAttempts = Number(value?.maxAttempts);
  const baseDelayMs = Number(value?.baseDelayMs);
  const mode = value?.mode === 'proven-no-tools' || value?.mode === 'isolated-readonly'
    ? value.mode
    : 'never';
  const isolatedRoot = typeof value?.isolatedRoot === 'string' && value.isolatedRoot.trim() ? value.isolatedRoot : null;
  return {
    maxAttempts: Number.isFinite(maxAttempts) ? Math.max(1, Math.min(Math.trunc(maxAttempts), 5)) : 3,
    baseDelayMs: Number.isFinite(baseDelayMs) ? Math.max(0, Math.min(Math.trunc(baseDelayMs), 60_000)) : 4_000,
    mode,
    isolatedRoot,
    // The repeatable/read-only declaration must predate the run, so it cannot be self-granted.
    declarationPath: isolatedRoot ? join(isolatedRoot, '.pi-isolated-readonly-task.json') : null,
  };
}
function readJsonOrNull(path) {
  if (!path || !existsSync(path)) return null;
  try { const value = JSON.parse(readFileSync(path, 'utf8')); return value && typeof value === 'object' ? value : null; } catch { return null; }
}
/** True only when the isolation marker was already part of the pre-run baseline. */
function declarationWasPresentBeforeRun() {
  if (!retry.declarationPath || !before) return false;
  // 基线以系统最终路径为键，声明文件也要按同一形态查找，否则短名会让隔离声明“不存在”。
  try { return before[canonicalPath(retry.declarationPath)] !== undefined; } catch { return false; }
}
function size(path) { try { return statSync(path).size; } catch { return null; } }
/** Bytes written by exactly one attempt; appended retries must not mask a later hint. */
function readSlice(path, from, to) {
  try {
    const buffer = readFileSync(path);
    const start = Math.max(0, Math.min(Number.isFinite(from) ? from : 0, buffer.length));
    const end = Number.isFinite(to) ? Math.max(start, Math.min(to, buffer.length)) : buffer.length;
    return buffer.subarray(start, end).toString('utf8');
  } catch { return ''; }
}
function note(entry) {
  try { appendLine(progressPath, { at: new Date().toISOString(), elapsedMs: Date.now() - startedAtMs, ...entry }); }
  catch { /* progress evidence is best-effort; it must never abort the run */ }
}
/** Optional worker-written stage marker: the only way to locate a stall inside one worker step. */
function workerProgress() {
  const path = join(dir, 'worker-progress.json');
  if (!existsSync(path)) return null;
  try {
    const value = JSON.parse(readFileSync(path, 'utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) return { raw: String(value).slice(0, 200) };
    return {
      ...(typeof value.stage === 'string' ? { stage: value.stage.slice(0, 120) } : {}),
      ...(typeof value.note === 'string' ? { note: value.note.slice(0, 200) } : {}),
      ...(typeof value.at === 'string' ? { at: value.at } : {}),
    };
  } catch { return { error: 'worker-progress.json 无法解析' }; }
}
function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }
/** Exponential backoff with a deterministic cap: never grows past the remaining budget. */
function backoffDelay(attempt, baseDelayMs) {
  return Math.min(baseDelayMs * 2 ** (attempt - 1), Math.max(baseDelayMs, deadlineMs - Date.now() - MIN_ATTEMPT_MS));
}
function birthTime(pid) {
  // 高峰期 PowerShell 首次查询可能超过超时；重试一次仍失败才认定为不可用（不可用不等于可重跑）。
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      if (process.platform === 'win32') {
        return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
          `(Get-Process -Id ${Number(pid)} -ErrorAction Stop).StartTime.ToUniversalTime().ToString('o')`],
          { encoding: 'utf8', windowsHide: true, timeout: 10000 }).trim();
      }
      return execFileSync('ps', ['-p', String(pid), '-o', 'lstart='], { encoding: 'utf8' }).trim();
    } catch { /* 下一次重试 */ }
  }
  return null; // A fast exit is not grounds for inventing identity.
}

async function runAttempt(attempt) {
  const record = { attempt, startedAt: new Date().toISOString(), exitCode: null, signal: null,
    // `process`/`reason`: how the process ended (exited | timeout | cancelled).
    // `verdict`: the contract-level conclusion for this attempt (goal_complete | error | none).
    process: 'exited', reason: 'exited', verdict: 'none', pid: null };
  // Where this attempt's own output starts: retries append, so a later Retry-After hint
  // must be read from its own slice instead of from the accumulated file.
  record.stderrFrom = size(stderrPath) ?? 0;
  record.stdoutFrom = size(stdoutPath) ?? 0;
  // The first attempt keeps the exclusive-create guard; later attempts append so every byte a
  // retried worker produced stays in the same evidence file.
  const out = openSync(stdoutPath, attempt === 1 ? 'wx' : 'a');
  const err = openSync(stderrPath, attempt === 1 ? 'wx' : 'a');
  let proc;
  try {
    // 从不可变请求继承主 Pi 的实际任务库，覆盖 Herdr daemon 的旧环境。
    const taskDatabases=spec.taskDatabases;
    if(taskDatabases && (!isAbsolute(taskDatabases.workspace || '') || !isAbsolute(taskDatabases.delivery || '')))throw Error('Worker task database binding is invalid');
    launchAttempted = true;
    proc = spawn(spec.command, spec.args, {
      cwd: spec.cwd, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', out, err],
      env: {
        ...process.env, PI_AGENT_WORKSPACE_ROLE: 'worker', TASK_ID: spec.taskId, TASK_RUN_ID: spec.runId,
        ...(taskDatabases?{PI_AGENT_WORKSPACE_DB:taskDatabases.workspace,PI_AGENT_DELIVERY_DB:taskDatabases.delivery}:{}),
        ...(spec.promptPath ? {TASK_PROMPT_PATH:spec.promptPath} : {}),
        TASK_RESULT_PATH: spec.businessPath, TASK_PROGRESS_PATH: join(dir, 'worker-progress.json'),
      },
    });
  } finally { closeSync(out); closeSync(err); }
  const exited = new Promise((resolve, reject) => {
    proc.once('error', reject);
    proc.once('exit', (code, sig) => resolve({ code, sig }));
  });
  exited.catch(() => {});
  if (proc.pid) {
    identity = { pid: proc.pid, creationTime: birthTime(proc.pid) };
    record.pid = proc.pid;
    immutable(join(dir, `process.attempt-${attempt}.json`),
      { taskId: spec.taskId, runId: spec.runId, identity, startedAt: record.startedAt, attempt });
    replace(join(dir, 'process.json'),
      { taskId: spec.taskId, runId: spec.runId, identity, startedAt: record.startedAt, attempt });
  }
  let stopping = null;
  const timer = setInterval(() => {
    if (stopping || proc.exitCode !== null || proc.signalCode !== null) return;
    const cancelled = existsSync(join(dir, 'cancel.json'));
    if (!cancelled && Date.now() < deadlineMs) return;
    stopping = cancelled ? 'cancelled' : 'timeout';
    note({ event: 'stop', attempt, reason: stopping, stdoutBytes: size(stdoutPath), stderrBytes: size(stderrPath), workerProgress: workerProgress() });
    try {
      // The still-owned child has not exited; never kill a PID loaded from disk.
      if (process.platform === 'win32') execFileSync('taskkill.exe', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true, timeout: 10000, stdio: 'ignore' });
      else process.kill(-proc.pid, 'SIGKILL');
    } catch (e) { record.stopError = `Stop not confirmed: ${e.message}`; }
  }, 250);
  const sampler = setInterval(() => note({
    event: 'sample', attempt, stdoutBytes: size(stdoutPath), stderrBytes: size(stderrPath),
    businessFile: existsSync(spec.businessPath), workerProgress: workerProgress(),
  }), sampleIntervalMs);
  note({ event: 'launch', attempt, pid: proc.pid, remainingMs: Math.max(0, deadlineMs - Date.now()) });
  try { const exit = await exited; record.exitCode = exit.code; record.signal = exit.sig; }
  finally { clearInterval(timer); clearInterval(sampler); }
  if (existsSync(join(dir, 'cancel.json'))) stopping = 'cancelled';
  // `exited` = the process ended on its own. Only a stop or a failed validation is an
  // error, so a successful attempt never carries an "error" reason in the attempt log.
  record.process = stopping ?? 'exited';
  record.reason = record.process;
  record.finishedAt = new Date().toISOString();
  record.stderrTo = size(stderrPath) ?? record.stderrFrom;
  record.stdoutTo = size(stdoutPath) ?? record.stdoutFrom;
  note({ event: 'exit', attempt, exitCode: record.exitCode, signal: record.signal, reason: record.reason,
    stdoutBytes: size(stdoutPath), stderrBytes: size(stderrPath), workerProgress: workerProgress() });
  return record;
}

function readBusiness() {
  if (!existsSync(spec.businessPath)) {
    throw Error(`缺少结果文件 ${spec.businessPath}：worker 已退出但没有提交结果 JSON；退出码 0 或报告文件都不能作为成功证据。请写入该结果文件后再退出，可用 check-result 自检。`);
  }
  try { return normalizeBusiness(JSON.parse(readFileSync(spec.businessPath, 'utf8'))); }
  catch (e) { throw Error(`结果文件不是有效 JSON（${spec.businessPath}）：${e.message}`); }
}

try {
  if (existsSync(join(dir, 'cancel.json'))) throw Error('Cancellation requested before launch');
  before = baseline(spec.cwd, dir);
  immutable(join(dir, 'baseline.json'), before);
  for (let attempt = 1; ; attempt += 1) {
    const record = await runAttempt(attempt);
    attempts.push(record);
    // The exit observation belongs to the receipt even when the attempt was stopped
    // (cancel/timeout): cancellation proof must never lose the observed exit code.
    exitCode = record.exitCode; signal = record.signal;
    processOutcome = record.process;
    if (record.reason === 'cancelled' || record.reason === 'timeout') {
      reason = record.reason; error = record.reason;
      break;
    }
    let contractFailed = false;
    try {
      if (exitCode !== 0) {
        // 非零退出仍按进程故障处理；身份匹配的失败声明随收据留存，供人工核对。
        if (Number.isInteger(exitCode) && identity?.creationTime) {
          const declared = readJsonOrNull(spec.businessPath);
          if (validateBusiness(spec.phase, declared, { taskId: spec.taskId, runId: spec.runId }).declined) {
            business = declared;
          }
        }
        throw Error(`Worker exit code: ${exitCode}; signal: ${signal}`);
      }
      if (!identity?.creationTime) throw Error('Process birth identity unavailable');
      business = readBusiness();
      const shape = validateBusiness(spec.phase, business, { taskId: spec.taskId, runId: spec.runId });
      if (shape.declined) {
        // 执行者声明无法完成：身份已验证，这是契约内的失败结果，不是格式错误。
        // 记失败收据交人工决定（调整标准返工，或取消目标）；任何情况下都不算成功。
        reason = 'error';
        error = `worker 声明无法完成（${shape.declined.reason}）：${shape.declined.error}`;
        verdict = 'error';
        record.verdict = 'error';
        record.category = 'worker_declined';
        break;
      }
      if (!shape.ok) { contractFailed = true; throw Error(`结果 JSON 校验未通过：\n${formatContractErrors(shape.errors)}`); }
      const files = validateArtifacts('coder', business, { cwd: spec.cwd, dir, baselineFile: join(dir, 'baseline.json'), inherited: spec.inherited });
      if (!files.ok) { contractFailed = true; throw Error(`结果 JSON 校验未通过：\n${formatContractErrors(files.errors)}`); }
      // The declared Telegram file is part of the contract, not a formatting preference:
      // a missing or ambiguous delivery file must fail the run here as well, not only in
      // the worker's own pre-exit self-check (which a worker may skip).
      const delivery = checkDeliveryArtifacts(spec.delivery, files.artifacts);
      if (!delivery.ok) { contractFailed = true; throw Error(`交付约束未通过（${delivery.code}）：${delivery.detail}`); }
      artifacts = files.artifacts;
      // Only a contract-valid result is a business success; exit code 0 alone never is.
      reason = 'goal_complete'; error = undefined;
      verdict = 'goal_complete';
      record.verdict = 'goal_complete';
      record.category = 'none';
      record.retryPermission = '成功，无需重试';
      break;
    } catch (e) {
      error = e.message;
      // A contract failure is the only case where a verdict of `error` is justified:
      // the result was produced and rejected. Everything else (限流/超时/取消) has no verdict.
      record.verdict = contractFailed ? 'error' : 'none';
      verdict = record.verdict;
      // Classification and Retry-After must both read **this attempt's** output only:
      // an old 429 line in the appended log must not relabel a later protocol failure, and
      // must not mask a larger Retry-After from the current attempt.
      const attemptStderr = readSlice(stderrPath, record.stderrFrom, record.stderrTo);
      const attemptStderrTail = attemptStderr.length > 4_000 ? attemptStderr.slice(-4_000) : attemptStderr;
      const classified = classifyFailure({ phase: spec.phase, reason: 'error', error, exitCode: record.exitCode,
        stderrTail: attemptStderrTail, business });
      record.category = classified.kind;
      // A retry re-runs the whole worker. Permission must come from something provable or
      // declared (see retryPermission); traces of the failed attempt can only refuse it —
      // their absence is never evidence of "no side effects".
      const activityDrift = before ? diffBaseline(before, baseline(spec.cwd, dir)) : undefined;
      if (activityDrift) record.drift = { changed: activityDrift.changed.length, added: activityDrift.added.length, removed: activityDrift.removed.length };
      const traces = retryTraces({ drift: activityDrift, workerProgress: workerProgress(), businessFile: existsSync(spec.businessPath) });
      const permission = retryPermission({
        mode: retry.mode,
        launchAttempted,
        isolatedCwdMatch: retry.isolatedRoot !== null && samePath(spec.cwd, retry.isolatedRoot),
        declaration: retry.declarationPath ? readJsonOrNull(retry.declarationPath) : null,
        // The declaration must predate this run; otherwise a worker could grant itself a retry.
        declarationPreexisting: declarationWasPresentBeforeRun(),
      });
      const serverDelay = parseRetryAfter(`${error}\n${attemptStderrTail}`);
      const delay = Math.max(backoffDelay(attempt, retry.baseDelayMs), serverDelay);
      const remainingMs = deadlineMs - Date.now();
      record.retryPermission = permission.allowed ? permission.basis : `${permission.basis}：不允许`;
      const suppress = (reason) => {
        note({ event: 'retry-suppressed', attempt, category: classified.kind, reason });
        failure = { ...classified, suppressed: reason };
      };
      if (classified.retryable && !permission.allowed) {
        suppress(permission.reason);
        break;
      }
      if (classified.retryable && traces.length) {
        suppress(`尽管${permission.basis}，该次尝试已留下执行痕迹（${traces.join('、')}），不自动重跑，先对账`);
        break;
      }
      // A server-directed wait is never shortened: either we can honour it, or we stop and
      // report the limit. Retrying earlier than the gateway allowed would just burn budget.
      // No retry left. Name the actual reason, never a plausible-sounding one; the
      // attempt limit outranks the budget, because it applies even with time to spare.
      if (classified.retryable && attempt >= retry.maxAttempts) {
        suppress(`已达本次运行的重试上限（${attempt}/${retry.maxAttempts}）${serverDelay > 0 ? `，服务端另要求等待 ${Math.ceil(serverDelay / 1000)}s` : ''}：停止并报告限流`);
        break;
      }
      if (classified.retryable && serverDelay > 0 && serverDelay > remainingMs) {
        suppress(`服务端 Retry-After 需要 ${Math.ceil(serverDelay / 1000)}s，但本次运行只剩 ${Math.max(0, Math.floor(remainingMs / 1000))}s：不截短等待、不提前重试，停止并报告限流`);
        break;
      }
      if (classified.retryable && remainingMs > delay + MIN_ATTEMPT_MS) {
        note({ event: 'retry', attempt, category: classified.kind, delayMs: delay, serverDelayMs: serverDelay,
          basis: permission.basis, detail: classified.detail, error });
        await sleep(delay);
        continue;
      }
      if (classified.retryable && serverDelay > 0) {
        suppress(`服务端 Retry-After ${Math.ceil(serverDelay / 1000)}s 等待后剩余预算不足以再执行一次（剩 ${Math.max(0, Math.floor(remainingMs / 1000))}s）：不提前重试，停止并报告限流`);
        break;
      }
      failure = classified;
      break;
    }
  }
} catch (e) {
  error = e.message;
  if (!launchAttempted) reason = 'preflight_error';
  if (!launchAttempted) { processOutcome = 'not_launched'; verdict = 'none'; }
}

if (!failure) failure = classifyFailure({ phase: spec.phase, reason, error, exitCode, business });
let drift = null;
if (before) {
  try {
    const diff = diffBaseline(before, baseline(spec.cwd, dir));
    drift = { changed: diff.changed.length, added: diff.added.length, removed: diff.removed.length };
    immutable(join(dir, 'drift.json'), { version: 1, taskId: spec.taskId, runId: spec.runId, phase: spec.phase,
      at: new Date().toISOString(), changed: diff.changed, added: diff.added, removed: diff.removed, unchanged: diff.unchanged });
  } catch (e) { drift = { error: e.message }; }
}
try {
  replace(join(dir, 'attempts.json'), { version: 1, taskId: spec.taskId, runId: spec.runId, phase: spec.phase,
    budgetMs: spec.timeoutMs, maxAttempts: retry.maxAttempts, retryMode: retry.mode, attempts });
} catch (e) { drift = { ...(drift ?? {}), attemptsLogError: e.message }; }
note({ event: 'finish', reason, category: failure.category, kind: failure.kind, attempts: attempts.length });
immutable(join(dir, 'result.json'), { version: 1, taskId: spec.taskId, runId: spec.runId,
  phase: spec.phase, startedAt: receiptStartedAt, supervisorStartedAt,
  finishedAt: new Date().toISOString(), identity, exitCode, signal,
  reason, process: processOutcome, verdict, error, launchAttempted, business, artifacts, drift,
  attempts: attempts.length, attemptLog: 'attempts.json', failure,
  commandHash: hash(JSON.stringify([spec.command, spec.args])) });
