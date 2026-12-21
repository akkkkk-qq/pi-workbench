import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { failureLabel } from './run-failure.mjs';
import { FAILURE_REASONS } from './result-contract.mjs';
import type { DeliveryTarget } from './delivery-contract.mjs';
import { browserWorkerInstructions } from './browser-worker.ts';
import { launchInHerdr } from './herdr-run-host.ts';
import type { CommandRunner } from './herdr.ts';
import {browserTaskDatabase} from './browser-task-fence.mjs';

/** CLI entry points shipped by `@earendil-works/pi-coding-agent`, declared entry first. */
const PI_CLI_ENTRIES = ['dist/bundle/cli.js', 'dist/cli.js'] as const;
const PI_PACKAGE_SEGMENTS = ['node_modules', '@earendil-works', 'pi-coding-agent'];

function isFile(path: string): boolean {
  try { return statSync(path).isFile(); } catch { return false; }
}

function entryCandidates(root: string): string[] {
  return PI_CLI_ENTRIES.map(entry => join(root, ...PI_PACKAGE_SEGMENTS, entry));
}

/** Descending order: `pi-0.10.0` ranks above `pi-0.9.1`. */
function compareRuntimeNames(left: string, right: string): number {
  const parts = (name: string) => name.replace(/^pi-/, '').split(/[.+\-]/).map(part => Number.parseInt(part, 10) || 0);
  const a = parts(left), b = parts(right);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const difference = (b[i] ?? 0) - (a[i] ?? 0);
    if (difference) return difference;
  }
  return left.localeCompare(right);
}

/** `runtimes/pi-*` installs, newest version first. */
function runtimeRoots(workspace: string): string[] {
  const runtimes = join(workspace, 'runtimes');
  let names: string[];
  try { names = readdirSync(runtimes); } catch { return []; }
  return names.filter(name => /^pi-\d/.test(name) && existsSync(join(runtimes, name, ...PI_PACKAGE_SEGMENTS)))
    .sort(compareRuntimeNames).map(name => join(runtimes, name));
}

/** The workspace holding `pi-current/` and `runtimes/`, derived from this module's location. */
export function workspaceRoot(): string {
  return fileURLToPath(new URL('../../', import.meta.url));
}

/**
 * Resolves the Pi CLI that launches finite Coder processes.
 * Order: explicit `PI_CLI_PATH` → the runtime currently executing this extension →
 * the stable `pi-current` junction → the newest `runtimes/pi-*` install.
 * A hard-coded runtime directory is deliberately not used: it survives upgrades
 * and the single-runtime consolidation only as a stale path.
 */
export function resolvePiCli(
  env: NodeJS.ProcessEnv = process.env,
  argv: readonly string[] = process.argv,
  workspace: string = workspaceRoot(),
): string {
  const explicit = env.PI_CLI_PATH?.trim();
  if (explicit) {
    if (isFile(explicit)) return explicit;
    throw Error(`PI_CLI_PATH 不是可读文件：${explicit}`);
  }
  const running = argv[1] ? resolve(argv[1]) : undefined;
  if (running && existsSync(running) && /[\\/]@earendil-works[\\/]pi-coding-agent[\\/]/.test(running)) return running;
  for (const root of [join(workspace, 'pi-current'), ...runtimeRoots(workspace)]) {
    for (const candidate of entryCandidates(root)) if (isFile(candidate)) return candidate;
  }
  throw Error(`找不到 Pi CLI。已查找：${[...entryCandidates(join(workspace, 'pi-current')), ...runtimeRoots(workspace).flatMap(entryCandidates)].join(', ') || '无可用候选'}。请设置 PI_CLI_PATH，或先运行 resolve-pi-runtime.ps1。`);
}

/** 调用方按任务选择命令；args 是完整 argv，{prompt_path} 可引用本轮任务文件。 */
export interface WorkerLaunch { command?: string; args: string[] }
export function workerArgs(cli: string, promptPath: string, model?: string, sessionDir?: string): string[] {
  return [cli, '--print', '--no-extensions', ...(sessionDir ? ['--session-dir', sessionDir] : ['--no-session']),
    '-e', 'builtin:mcp', ...(model ? ['--model', model] : []), `@${promptPath}`];
}
export function workerCommand(
  cli: string | undefined,
  promptPath: string,
  model?: string,
  launch?: WorkerLaunch,
  sessionDir?: string,
) {
  return launch ? { command: launch.command ?? process.execPath,
    args: launch.args.map(arg => arg.replaceAll('{prompt_path}', promptPath)) }
    : { command: process.execPath, args: workerArgs(cli!, promptPath, model, sessionDir) };
}

export interface RunnerRequest {
  /** 仅用于 Herdr 展示，不参与执行或验收判定。 */
  goalTitle?: string;
  launch?: WorkerLaunch;
  taskId: string; runId: string; phase: 'coder'; cwd: string;
  dir: string; prompt: string; timeoutMs: number;
  /**
   * 本轮在交付协议里登记的开始时间（`startRun` 的 `runner_started_at`）。
   * 监督器把它原样写进收据，读取时与认领值比对，避免把别的 run/认领的收据当成本轮结果。
   */
  startedAt?: string;
  /** Bounded retry budget for rate-limited attempts; the supervisor clamps it. */
  retry?: { maxAttempts?: number; baseDelayMs?: number };
  /** Progress sampling cadence for `progress.jsonl`. */
  progressIntervalMs?: number;
  /**
   * The goal's declared Telegram delivery file, resolved for this run. It travels into
   * `request.json`, so the worker's own self-check, the supervisor and the delivery end apply
   * the same structured rule (`delivery-contract.mjs`). Absent = nothing was declared.
   */
  delivery?: DeliveryTarget;
  /** In-process acknowledgement of supervisor spawn; never evidence of execution success. */
  onStarted?: () => void;
  /**
   * 上一轮已核查的成果（路径 + 内容哈希）。只有这些文件允许与本轮 baseline 相同：
   * 续作不应为满足“产物必须变化”而改写继承文件，也不能把旧文件当成新产物。
   */
  inherited?: Array<{ path: string; sha256: string; mode?: 'preserve' | 'revise' }>;
}
export interface RunnerFailure {
  category: 'cancelled' | 'infrastructure' | 'protocol' | 'business' | 'none' | 'unknown';
  kind: string; retryable: boolean; detail: string;
}
export interface RunnerReceipt {
  taskId: string; runId: string; phase: string; reason: string; error?: string;
  /** 监督器从 request.json 原样带回的认领时间；旧格式收据没有该字段。 */
  startedAt?: string;
  exitCode: number | null; signal?: string | null; identity: { pid: number; creationTime: string | null } | null;
  /** Whether a worker process was actually spawned; false for a proven preflight failure. */
  launchAttempted?: boolean;
  /** How the worker process ended: `exited` | `timeout` | `cancelled` | `not_launched`. */
  process?: string;
  /** Contract-level verdict: `goal_complete` | `error` | `none`. Never derived from an exit code alone. */
  verdict?: string;
  /** How many worker attempts the supervisor needed; `attempts.json` holds the detail. */
  attempts?: number; attemptLog?: string;
  failure?: RunnerFailure;
  /** Content-hash diff against this run's baseline (`drift.json` holds the file lists). */
  drift?: { changed?: number; added?: number; removed?: number; error?: string };
  business: { taskId: string; runId: string; reason: string; summary: string; artifacts: string[];
    checks?: Array<{ name: string; passed: boolean; details?: string }>; passed: boolean;
    evidence: string | Array<{ criterion?: string | number; passed: boolean; details: string }> };
  artifacts: Array<{ path: string; sha256: string; size: number }>;
}

/** Failure classification travels with the receipt so callers cannot blur its meaning. */
function failureSuffix(receipt: RunnerReceipt): string {
  const failure = receipt.failure;
  if (!failure?.kind) return '';
  return `；失败类别：${failureLabel(failure)}；处置：${failure.detail}`;
}

/** 退出事实（与业务成功分开读取）：timeout/error 收据也是证据，只是不能当成成功收据。 */
export interface RunnerExitFact {
  path: string;
  taskId: string; runId: string; phase: string;
  /** 收据带回的认领时间；旧格式收据为 null。 */
  startedAt: string | null;
  reason: string; process: string; verdict: string;
  exitCode: number | null; signal: string | null;
  identity: { pid: number; creationTime: string | null } | null;
  launchAttempted: boolean;
  /** 收据本身满足成功提交条件（尚未核对产物哈希）。 */
  businessOk: boolean;
  artifacts: Array<{ path: string; sha256: string; size: number }>;
  drift: { changed?: number; added?: number; removed?: number; error?: string } | null;
  error?: string;
  failure?: RunnerFailure;
  sha256: string;
}

/**
 * 收据的认领时间必须与本轮 `startRun` 登记值一致。
 * 旧格式收据没有该字段（升级前在途 run），仍由 taskId/runId/phase 与唯一目录约束；
 * 新监督器总会写回认领时间，因此新收据在这里是严格比对。
 */
function assertClaimedStart(expected: string | undefined, actual: string | undefined): void {
  if (expected && typeof actual === 'string' && actual && actual !== expected) throw Error('Runner receipt start identity mismatch');
}

/**
 * 读取一份退出收据而不把它解释为成功。文件缺失或身份不符是证据缺口，直接抛出；
 * 超时、错误码等失败事实原样返回，由恢复评估决定下一步。
 */
export function readRunnerExit(request: Pick<RunnerRequest, 'dir' | 'taskId' | 'runId' | 'phase' | 'startedAt'>): RunnerExitFact {
  const path = join(request.dir, 'result.json');
  if (!existsSync(path)) throw Error('缺少 runner result.json');
  const raw = readFileSync(path);
  const r = JSON.parse(raw.toString('utf8')) as RunnerReceipt & { process?: string; verdict?: string };
  if (r.taskId !== request.taskId || r.runId !== request.runId || r.phase !== request.phase) throw Error('Runner receipt identity mismatch');
  assertClaimedStart(request.startedAt, r.startedAt);
  const businessRecord = r.business as unknown as { reason?: unknown; error?: unknown } | null;
  const businessOk = r.reason === 'goal_complete' && r.exitCode === 0 && Boolean(r.identity?.creationTime) && !r.error &&
    Boolean(businessRecord) && businessRecord!.reason === 'goal_complete' && !businessRecord!.error;
  return {
    path, taskId: r.taskId, runId: r.runId, phase: r.phase,
    startedAt: typeof r.startedAt === 'string' ? r.startedAt : null,
    reason: String(r.reason), process: String(r.process ?? 'exited'), verdict: String(r.verdict ?? 'none'),
    exitCode: r.exitCode ?? null, signal: r.signal ?? null, identity: r.identity ?? null,
    launchAttempted: r.launchAttempted !== false,
    businessOk,
    artifacts: Array.isArray(r.artifacts) ? r.artifacts : [],
    drift: r.drift ?? null,
    ...(r.error ? { error: r.error } : {}),
    ...(r.failure ? { failure: r.failure } : {}),
    sha256: createHash('sha256').update(raw).digest('hex'),
  };
}
export interface RunExecutor {
  /** 可选的后台提交入口；返回仅证明监督器已启动，不代表执行完成。 */
  launch?(request: RunnerRequest): Promise<unknown>;
  run(request: RunnerRequest): Promise<RunnerReceipt>;
  read(request: Pick<RunnerRequest, 'dir' | 'taskId' | 'runId' | 'phase'>): RunnerReceipt;
}
export type RunnerHost = { kind: 'herdr'; runner?: CommandRunner } | { kind: 'detached' };

function configuredHost(): RunnerHost {
  const host = process.env.PI_AGENT_RUNNER_HOST;
  if (host === undefined || host === 'detached') return { kind: 'detached' };
  if (host === 'herdr') return { kind: 'herdr' };
  throw Error('PI_AGENT_RUNNER_HOST must be herdr or detached');
}

export class EvidenceRunner implements RunExecutor {
  constructor(readonly command?: { file: string; args: string[] }, readonly explicitModel?: string,
    private readonly hostOverride?: RunnerHost) {}
  get model(): string | undefined {
    return this.explicitModel;
  }
  assertReady(): void { if (!this.command) resolvePiCli(); }
  async run(request: RunnerRequest): Promise<RunnerReceipt> {
    const supervisor = await this.launch(request);
    const deadline = Date.now() + request.timeoutMs + 30_000;
    while (!existsSync(join(request.dir, 'result.json'))) {
      if (supervisor && (supervisor.exitCode !== null || supervisor.signalCode !== null)) throw Error('Runner exited without receipt; reconciliation required');
      if (Date.now() > deadline) throw Error('Runner outcome unknown; reconciliation required');
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    return this.read(request);
  }
  async launch(request: RunnerRequest): Promise<ChildProcess | undefined> {
    const host = this.hostOverride ?? configuredHost();
    if (!request.launch) this.assertReady();
    const taskDatabases={workspace:browserTaskDatabase('legacy'),delivery:browserTaskDatabase('goal')};
    mkdirSync(request.dir, { recursive: true });
    const businessPath = join(request.dir, 'coder-result.json');
    const promptPath = join(request.dir, 'prompt.txt');
    // 失败也必须写成契约内的形态：只写一个 error 字段会被当成格式错误，真实原因反而丢失。
    const prompt = `${request.prompt}\n结果必须写入 ${businessPath}。JSON 必须含 taskId=${JSON.stringify(request.taskId)}, runId=${JSON.stringify(request.runId)}, reason="goal_complete"。`
      + `确实无法完成时不要伪造成功：写 {"taskId":…, "runId":…, "reason":"error", "error":"具体原因"}，reason 也可用 ${[...FAILURE_REASONS].join('/')}；这类结果会被记为失败收据，不会判定目标达成。`
      + browserWorkerInstructions({task_id:String(request.taskId),run_id:`${request.runId}:${request.phase}`},true);
    const cli = this.command || request.launch ? undefined : resolvePiCli();
    // 默认有限 Pi Worker 将会话轨迹写入当前 run 专属子目录，既隔离主实例会话库，又支持事后按 (goal, run) 精确取证。
    const sessionDir = !this.command && !request.launch ? join(request.dir, 'sessions') : undefined;
    if (sessionDir) mkdirSync(sessionDir, { recursive: true });
    const execution = this.command
      ? {command:this.command.file,args:this.command.args}
      : workerCommand(cli,promptPath,this.model,request.launch,sessionDir);
    writeFileSync(promptPath, prompt, { flag: 'wx' });
    writeFileSync(join(request.dir, 'request.json'), JSON.stringify({ ...request, businessPath, promptPath,
      taskDatabases,
      ...execution,
    }), { flag: 'wx' });
    if (host.kind === 'herdr') {
      await launchInHerdr(request, host.runner);
      const admissionDeadline = Date.now() + 30_000;
      while (!existsSync(join(request.dir, 'host-started.json'))) {
        if (Date.now() > admissionDeadline) throw Error('Herdr supervisor admission unknown; reconciliation required');
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      const admission = JSON.parse(readFileSync(join(request.dir, 'host-started.json'), 'utf8'));
      if (admission.taskId !== request.taskId || admission.runId !== request.runId || admission.phase !== request.phase) {
        throw Error('Herdr supervisor admission identity mismatch');
      }
      request.onStarted?.();
      return undefined;
    }
    // 后台进程保留运行配置，但不继承主 Pi 的 Herdr 窗格身份。
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^HERDR_/i.test(key)));
    const supervisor = spawn(process.execPath, [fileURLToPath(new URL('./run-supervisor.mjs', import.meta.url)), request.dir], {
      detached: true, windowsHide: true, stdio: 'ignore', env,
    });
    await new Promise<void>((resolve, reject) => { supervisor.once('spawn', resolve); supervisor.once('error', reject); });
    supervisor.unref();
    request.onStarted?.();
    return supervisor;
  }
  read(request: Pick<RunnerRequest, 'dir' | 'taskId' | 'runId' | 'phase'> & { startedAt?: string }): RunnerReceipt {
    const path = join(request.dir, 'result.json');
    if (!existsSync(path)) throw Error('缺少 runner result.json；不能用 Herdr 状态或 Coder 清单代替退出证据');
    let r = JSON.parse(readFileSync(path, 'utf8')) as RunnerReceipt;
    if (r.taskId !== request.taskId || r.runId !== request.runId || r.phase !== request.phase) throw Error('Runner receipt identity mismatch');
    assertClaimedStart(request.startedAt, r.startedAt);
    if (!r.business || r.business.taskId !== r.taskId || r.business.runId !== r.runId ||
      r.business.reason !== 'goal_complete' || (r.business as unknown as {error?: unknown}).error) {
      throw Error(`Runner 未成功：${r.reason} ${r.error ?? 'Business receipt identity mismatch'}${failureSuffix(r)}`);
    }
    if (r.reason !== 'goal_complete' || r.exitCode !== 0 || !r.identity?.creationTime || r.error) {
      throw Error(`Runner 未成功：${r.reason} ${r.error ?? ''}${failureSuffix(r)}`);
    }
    if (existsSync(join(request.dir, 'cancel.json'))) throw Error('Run cancellation requested; late result retained only');
    if (r.business.taskId !== r.taskId || r.business.runId !== r.runId) throw Error('Business receipt identity mismatch');
    for (const a of r.artifacts) {
      if (statSync(a.path).size !== a.size || createHash('sha256').update(readFileSync(a.path)).digest('hex') !== a.sha256) throw Error('Artifact changed since runner receipt');
    }
    return r;
  }
}
