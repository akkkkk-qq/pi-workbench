/**
 * Windows 原生无头执行器（Headless Execution Workers）。
 *
 * 设计原则：
 * 1. 零 Herdr Tab 污染：一次性多步任务（脚本、调研、审计、独立修 bug、出报告）直接作为受控子进程运行，
 *    跑完即退出并由操作系统立即回收内存，绝不在 Herdr 中堆积僵尸窗格。
 * 2. Windows 直启：优先解析原生 .exe 或 node <cli.js>，通过 execFile/spawn 参数数组与 stdin 传递提示词，
 *    彻底规避 .ps1/.cmd 壳层转义与 Windows 8191 字符命令行长度上限。
 * 3. 可观测与崩溃对账：每轮 Run 写入 `<stateRoot>/headless/<taskId>/<runId>/` 下的
 *    `meta.json`（启动元数据）、`output.log`（流式输出，供 task_status 查看）与原子落盘的 `exit.json`（退出回执）。
 */
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { SimpleWorkerKind } from "./herdr.ts";

export interface HeadlessCommandSpec {
  readonly command: string;
  readonly args: readonly string[];
  /** true 时通过 stdin 写入 prompt 并关闭 stdin；false 时已拼入 args。 */
  readonly promptViaStdin: boolean;
  readonly env?: Record<string, string | undefined>;
}

export interface HeadlessMeta {
  readonly taskId: string;
  readonly runId: string;
  readonly workerKind: SimpleWorkerKind;
  readonly cwd: string;
  readonly pid: number | null;
  readonly command: string;
  readonly startedAt: number;
}

export interface HeadlessExitReceipt {
  readonly taskId: string;
  readonly runId: string;
  readonly workerKind: SimpleWorkerKind;
  readonly pid: number | null;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly timedOut: boolean;
  readonly aborted: boolean;
  readonly error: string | null;
  readonly startedAt: number;
  readonly finishedAt: number;
  readonly durationMs: number;
}

export interface HeadlessSpawnRequest {
  readonly taskId: string;
  readonly runId: string;
  readonly workerKind: SimpleWorkerKind;
  readonly cwd: string;
  readonly prompt: string;
  readonly stateRoot: string;
  readonly timeoutMs: number;
  readonly onExit: (receipt: HeadlessExitReceipt) => void;
}

export interface HeadlessRunHandle {
  readonly taskId: string;
  readonly runId: string;
  readonly pid: number | null;
  readonly logPath: string;
  readonly done: Promise<HeadlessExitReceipt>;
  abort(reason?: string): void;
}

export interface HeadlessExecutor {
  isAvailable(kind: SimpleWorkerKind): boolean;
  spawn(request: HeadlessSpawnRequest): HeadlessRunHandle;
}

const MAX_LOG_BYTES = 4 * 1024 * 1024;

export function headlessRunDir(stateRoot: string, taskId: string, runId: string): string {
  return join(stateRoot, "headless", taskId, runId);
}

export function headlessLogPath(stateRoot: string, taskId: string, runId: string): string {
  return join(headlessRunDir(stateRoot, taskId, runId), "output.log");
}

export function headlessMetaPath(stateRoot: string, taskId: string, runId: string): string {
  return join(headlessRunDir(stateRoot, taskId, runId), "meta.json");
}

export function headlessExitPath(stateRoot: string, taskId: string, runId: string): string {
  return join(headlessRunDir(stateRoot, taskId, runId), "exit.json");
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    writeFileSync(tmpPath, JSON.stringify(data, null, 2) + "\n", { encoding: "utf8", flag: "wx" });
    renameSync(tmpPath, filePath);
  } finally {
    try { rmSync(tmpPath, { force: true }); } catch { /* already renamed */ }
  }
}

export function readHeadlessMeta(stateRoot: string, taskId: string, runId: string): HeadlessMeta | null {
  const path = headlessMetaPath(stateRoot, taskId, runId);
  try {
    if (!existsSync(path)) return null;
    return JSON.parse(readFileSync(path, "utf8")) as HeadlessMeta;
  } catch {
    return null;
  }
}

export function readHeadlessExitReceipt(stateRoot: string, taskId: string, runId: string): HeadlessExitReceipt | null {
  const path = headlessExitPath(stateRoot, taskId, runId);
  try {
    if (!existsSync(path)) return null;
    return JSON.parse(readFileSync(path, "utf8")) as HeadlessExitReceipt;
  } catch {
    return null;
  }
}

export function readHeadlessOutputTail(stateRoot: string, taskId: string, runId: string, maxLines = 80): string {
  const path = headlessLogPath(stateRoot, taskId, runId);
  try {
    if (!existsSync(path)) return "";
    const text = readFileSync(path, "utf8").replace(/\r\n/g, "\n").trimEnd();
    if (!text) return "";
    const lines = text.split("\n");
    return lines.slice(-Math.max(1, maxLines)).join("\n");
  } catch {
    return "";
  }
}

export function isProcessAlive(pid: number | null | undefined): boolean {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

function firstExisting(candidates: readonly (string | undefined)[]): string | undefined {
  for (const item of candidates) {
    const trimmed = item?.trim();
    if (trimmed && existsSync(trimmed)) return trimmed;
  }
  return undefined;
}

function searchPathEntries(fileNames: readonly string[]): string | undefined {
  const pathEnv = process.env.PATH || process.env.Path || "";
  const sep = process.platform === "win32" ? ";" : ":";
  for (const rawDir of pathEnv.split(sep)) {
    const dir = rawDir.trim();
    if (!dir) continue;
    for (const name of fileNames) {
      const full = join(dir, name);
      if (existsSync(full)) return full;
    }
  }
  return undefined;
}

function npmGlobalRoots(): string[] {
  const roots = new Set<string>();
  if (process.env.NPM_CONFIG_PREFIX?.trim()) roots.add(process.env.NPM_CONFIG_PREFIX.trim());
  if (process.env.APPDATA?.trim()) roots.add(join(process.env.APPDATA.trim(), "npm"));
  if (existsSync("D:/npm-global")) roots.add("D:/npm-global");
  const pathEnv = process.env.PATH || process.env.Path || "";
  for (const entry of pathEnv.split(process.platform === "win32" ? ";" : ":")) {
    const clean = entry.trim();
    if (clean && /npm/i.test(clean) && existsSync(clean)) roots.add(clean);
  }
  return [...roots];
}

function workspacePiCliCandidate(): string | undefined {
  const agentDir = process.env.PI_CODING_AGENT_DIR?.trim();
  const candidates: string[] = [];
  if (agentDir) {
    candidates.push(join(dirname(resolve(agentDir)), "pi-current", "node_modules", "@earendil-works", "pi-coding-agent", "dist", "cli.js"));
  }
  candidates.push(join(process.cwd(), "pi-current", "node_modules", "@earendil-works", "pi-coding-agent", "dist", "cli.js"));
  candidates.push(join(dirname(process.cwd()), "pi-current", "node_modules", "@earendil-works", "pi-coding-agent", "dist", "cli.js"));
  return firstExisting(candidates);
}

/**
 * 解析各 Worker 类型在当前平台的直接无头执行命令（拒绝 .ps1/.cmd 壳层拼接）。
 * 找不到可用可执行文件时返回 null，调用方可据此回退到下一个候选 Worker。
 */
export function resolveHeadlessCommand(
  kind: SimpleWorkerKind,
  cwd: string,
  prompt: string,
): HeadlessCommandSpec | null {
  const npmRoots = npmGlobalRoots();

  if (kind === "claude") {
    const bin = firstExisting([
      process.env.WORKPI_CLAUDE_BIN,
      ...npmRoots.map((r) => join(r, "node_modules", "@anthropic-ai", "claude-code", "bin", process.platform === "win32" ? "claude.exe" : "claude")),
      searchPathEntries(process.platform === "win32" ? ["claude.exe"] : ["claude"]),
    ]);
    if (!bin) return null;
    return {
      command: bin,
      args: ["-p", "--output-format", "text", "--permission-mode", "bypassPermissions", "--no-session-persistence"],
      promptViaStdin: true,
    };
  }

  if (kind === "codex") {
    // --approve-for-me 已隐含 workspace-write 沙箱，新版 Codex 禁止与 --sandbox 同传；--ephemeral 避免无头任务污染历史会话。
    const codexExecArgs = ["exec", "--approve-for-me", "--ephemeral", "--skip-git-repo-check", "-C", cwd, "-"];
    const jsEntry = firstExisting([
      process.env.WORKPI_CODEX_CLI,
      ...npmRoots.map((r) => join(r, "node_modules", "@openai", "codex", "bin", "codex.js")),
    ]);
    if (jsEntry) {
      return {
        command: process.execPath,
        args: [jsEntry, ...codexExecArgs],
        promptViaStdin: true,
      };
    }
    const exe = searchPathEntries(process.platform === "win32" ? ["codex.exe"] : ["codex"]);
    if (!exe) return null;
    return {
      command: exe,
      args: codexExecArgs,
      promptViaStdin: true,
    };
  }

  if (kind === "agy") {
    const localAppData = process.env.LOCALAPPDATA?.trim() || join(homedir(), "AppData", "Local");
    const bin = firstExisting([
      process.env.WORKPI_AGY_BIN,
      join(localAppData, "agy", "bin", process.platform === "win32" ? "agy.exe" : "agy"),
      searchPathEntries(process.platform === "win32" ? ["agy.exe"] : ["agy"]),
    ]);
    if (!bin) return null;
    // agy.exe 的 -p 接收字符串参数（不读取纯文本 stdin），用 -p=<prompt> 避免首字符为 '-' 时被误判为选项；
    // 直接 CreateProcessW 调用无 cmd.exe 的 8191 字符限制，省去 --mode auto 避免旧版 Windows 沙箱告警。
    return {
      command: bin,
      args: ["--output-format", "text", "--dangerously-skip-permissions", `-p=${prompt}`],
      promptViaStdin: false,
    };
  }

  if (kind === "pi") {
    const piCli = firstExisting([
      process.env.WORKPI_PI_CLI,
      workspacePiCliCandidate(),
    ]);
    if (!piCli) return null;
    return {
      command: process.execPath,
      args: [piCli, "-p", "--no-session", "--no-extensions"],
      promptViaStdin: true,
      // 强制清除主实例角色，防止无头 Pi Worker 误启 Telegram/飞书/Watchdog/Relay。
      env: { PI_AGENT_WORKSPACE_ROLE: "worker" },
    };
  }

  return null;
}

function killProcessTree(child: ChildProcess): void {
  const pid = child.pid;
  if (process.platform === "win32" && pid) {
    // Windows 上先让 taskkill /T 遍历并强杀整棵进程树，避免先同步杀父进程导致孙进程脱离进程树。
    try {
      execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, timeout: 5_000 }, () => {
        if (isProcessAlive(pid)) {
          try { child.kill("SIGKILL"); } catch { /* already dead */ }
        }
      });
      return;
    } catch { /* fallback below */ }
  }
  try { child.kill("SIGTERM"); } catch { /* already dead */ }
  if (pid) {
    const escalate = setTimeout(() => {
      if (isProcessAlive(pid)) {
        try { child.kill("SIGKILL"); } catch { /* already dead */ }
      }
    }, 2_000);
    escalate.unref?.();
  }
}

export class SystemHeadlessExecutor implements HeadlessExecutor {
  isAvailable(kind: SimpleWorkerKind): boolean {
    return resolveHeadlessCommand(kind, process.cwd(), "") !== null;
  }

  spawn(request: HeadlessSpawnRequest): HeadlessRunHandle {
    const spec = resolveHeadlessCommand(request.workerKind, request.cwd, request.prompt);
    if (!spec) {
      throw new Error(`未找到 ${request.workerKind} 的原生无头可执行文件`);
    }

    const dir = headlessRunDir(request.stateRoot, request.taskId, request.runId);
    mkdirSync(dir, { recursive: true });
    const logPath = headlessLogPath(request.stateRoot, request.taskId, request.runId);
    const startedAt = Date.now();
    const logStream = createWriteStream(logPath, { flags: "w", encoding: "utf8" });
    let logFailed = false;
    logStream.on("error", () => {
      // 磁盘满或句柄异常时静默降级日志落盘，绝不以未捕获异常崩掉主进程。
      logFailed = true;
    });
    let logBytes = 0;
    let logTruncated = false;

    const appendLog = (chunk: Buffer | string): void => {
      if (logFailed || logStream.destroyed || logStream.writableEnded) return;
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      if (logTruncated) return;
      if (logBytes + buf.length > MAX_LOG_BYTES) {
        const remaining = Math.max(0, MAX_LOG_BYTES - logBytes);
        if (remaining > 0) logStream.write(buf.subarray(0, remaining));
        logStream.write("\n[headless-runner] 输出已达到 4MB 上限，后续日志截断\n");
        logTruncated = true;
        return;
      }
      logBytes += buf.length;
      logStream.write(buf);
    };

    const childEnv: NodeJS.ProcessEnv = { ...process.env, ...(spec.env ?? {}) };
    if (request.workerKind !== "pi") {
      // 防止非 Pi Worker 继承主实例标识
      delete childEnv.PI_AGENT_WORKSPACE_ROLE;
    }

    const child = spawn(spec.command, [...spec.args], {
      cwd: request.cwd,
      env: childEnv,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const meta: HeadlessMeta = {
      taskId: request.taskId,
      runId: request.runId,
      workerKind: request.workerKind,
      cwd: request.cwd,
      pid: child.pid ?? null,
      command: spec.command,
      startedAt,
    };
    try {
      writeJsonAtomic(headlessMetaPath(request.stateRoot, request.taskId, request.runId), meta);
    } catch (error) {
      // meta 落盘失败时立即清理已拉起的子进程和日志句柄，防止遗留孤儿进程。
      killProcessTree(child);
      logStream.destroy();
      throw error;
    }

    child.stdout?.on("data", appendLog);
    child.stderr?.on("data", appendLog);

    if (child.stdin) {
      child.stdin.on("error", () => { /* 进程提前退出时的 EPIPE 忽略，由 close/error 统一收口 */ });
      if (spec.promptViaStdin) {
        child.stdin.end(request.prompt, "utf8");
      } else {
        child.stdin.end();
      }
    }

    let settled = false;
    let killing = false;
    let timedOut = false;
    let aborted = false;
    let abortReason: string | null = null;
    let spawnError: string | null = null;
    let forceSettleHandle: NodeJS.Timeout | null = null;
    let resolveDone!: (receipt: HeadlessExitReceipt) => void;
    const done = new Promise<HeadlessExitReceipt>((res) => { resolveDone = res; });

    const scheduleForceSettle = (): void => {
      if (forceSettleHandle || settled) return;
      // 若孙进程占用 stdio 管道导致 close 迟迟不触发，兜底强行结算避免 done/exit.json 永挂。
      forceSettleHandle = setTimeout(() => {
        if (settled) return;
        try { child.stdout?.destroy(); } catch { /* ignore */ }
        try { child.stderr?.destroy(); } catch { /* ignore */ }
        finalize(child.exitCode ?? null, child.signalCode ?? "SIGKILL");
      }, 6_000);
      forceSettleHandle.unref?.();
    };

    const timeoutHandle = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      appendLog(`\n[headless-runner] 执行超时（${Math.round(request.timeoutMs / 1000)}s），正在终止进程树\n`);
      if (!killing) {
        killing = true;
        killProcessTree(child);
      }
      scheduleForceSettle();
    }, Math.max(1_000, request.timeoutMs));
    timeoutHandle.unref?.();

    const completeSettlement = (receipt: HeadlessExitReceipt): void => {
      try {
        writeJsonAtomic(headlessExitPath(request.stateRoot, request.taskId, request.runId), receipt);
      } catch { /* 写回执失败仍通知上层收口 */ }
      resolveDone(receipt);
      try {
        request.onExit(receipt);
      } catch { /* 上层回调异常不冒泡到未捕获异常 */ }
    };

    const finalize = (exitCode: number | null, signal: string | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutHandle);
      if (forceSettleHandle) {
        clearTimeout(forceSettleHandle);
        forceSettleHandle = null;
      }
      const finishedAt = Date.now();
      const receipt: HeadlessExitReceipt = {
        taskId: request.taskId,
        runId: request.runId,
        workerKind: request.workerKind,
        pid: child.pid ?? null,
        exitCode,
        signal,
        timedOut,
        aborted,
        error: spawnError ?? (timedOut ? `无头执行超时（${Math.round(request.timeoutMs / 1000)}s）` : aborted ? (abortReason ?? "任务已中止") : null),
        startedAt,
        finishedAt,
        durationMs: Math.max(0, finishedAt - startedAt),
      };
      if (logFailed || logStream.destroyed || logStream.writableFinished) {
        completeSettlement(receipt);
        return;
      }
      // 等待日志流刷盘后再结算，确保 done 之后立刻读 output.log 尾部不会截断最后几行（带 500ms 兜底防卡死）。
      let flushed = false;
      const finishOnce = (): void => {
        if (flushed) return;
        flushed = true;
        clearTimeout(flushGuard);
        completeSettlement(receipt);
      };
      const flushGuard = setTimeout(finishOnce, 500);
      flushGuard.unref?.();
      logStream.once("finish", finishOnce);
      logStream.once("close", finishOnce);
      logStream.once("error", finishOnce);
      logStream.end();
    };

    child.on("error", (err) => {
      spawnError = err instanceof Error ? err.message : String(err);
      appendLog(`\n[headless-runner] 启动异常: ${spawnError}\n`);
      if (child.pid && !killing) {
        killing = true;
        killProcessTree(child);
      }
      finalize(null, null);
    });
    child.on("close", (code, sig) => {
      finalize(code, sig);
    });

    return {
      taskId: request.taskId,
      runId: request.runId,
      pid: child.pid ?? null,
      logPath,
      done,
      abort(reason?: string) {
        if (settled) return;
        aborted = true;
        if (!abortReason) abortReason = reason ?? "已主动中止";
        if (killing) return;
        killing = true;
        appendLog(`\n[headless-runner] ${abortReason}\n`);
        killProcessTree(child);
        scheduleForceSettle();
      },
    };
  }
}
