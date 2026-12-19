#!/usr/bin/env node
/**
 * 飞书桥接 Windows 后台监督器。
 *
 * 职责边界：
 * 1. 隐藏启动并看护单个 ws-standalone.mjs 子进程（通过 Node IPC 支持 Windows 优雅停机）；
 * 2. 有限崩溃恢复：意外退出按指数退避自动拉起，超出短时间崩溃上限时停止重试并标记 crash_loop；
 * 3. 通过原子状态文件 supervisor-state.json 与 stop.request 配合 launcher/feishu.ps1，
 *    避免裸 PID 误杀或残留孤儿 Pi RPC 子进程；
 * 4. 启动前做简单日志轮转（超过 5MB 归档为 service.log.1），避免长期运行撑爆磁盘。
 */

import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const WORKBENCH_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const LOG_ROTATE_BYTES = 5 * 1024 * 1024; // 5 MB

export function parseSupervisorArgs(argv) {
  const opts = {
    home: process.env.PI_FEISHU_AGENT_HOME || join(WORKBENCH_ROOT, '.pi-agent-joye', 'feishu-agent'),
    entry: join(WORKBENCH_ROOT, 'vendor', 'pi-feishu-agent', 'ws-standalone.mjs'),
    cwd: process.env.FEISHU_PI_CWD || WORKBENCH_ROOT,
    instanceId: randomUUID(),
    maxRapidCrashes: 5,
    crashWindowMs: 120_000,
    stableResetMs: 60_000,
    baseBackoffMs: 2_000,
    maxBackoffMs: 30_000,
    pollMs: 400,
    shutdownTimeoutMs: 5_000,
  };

  const numFlags = new Set([
    'maxRapidCrashes',
    'crashWindowMs',
    'stableResetMs',
    'baseBackoffMs',
    'maxBackoffMs',
    'pollMs',
    'shutdownTimeoutMs',
  ]);
  const map = new Map([
    ['--home', 'home'],
    ['--entry', 'entry'],
    ['--cwd', 'cwd'],
    ['--instance-id', 'instanceId'],
    ['--max-rapid-crashes', 'maxRapidCrashes'],
    ['--crash-window-ms', 'crashWindowMs'],
    ['--stable-reset-ms', 'stableResetMs'],
    ['--base-backoff-ms', 'baseBackoffMs'],
    ['--max-backoff-ms', 'maxBackoffMs'],
    ['--poll-ms', 'pollMs'],
    ['--shutdown-timeout-ms', 'shutdownTimeoutMs'],
  ]);

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    const eq = token.indexOf('=');
    const flag = eq === -1 ? token : token.slice(0, eq);
    const key = map.get(flag);
    if (!key) throw new Error(`未知参数：${token}`);
    const val = eq === -1 ? argv[++i] : token.slice(eq + 1);
    if (val === undefined) throw new Error(`缺少参数值：${flag}`);
    if (numFlags.has(key)) {
      const n = Number(val);
      if (!Number.isFinite(n) || n < 0) throw new Error(`${flag} 需要非负数字`);
      opts[key] = n;
    } else {
      opts[key] = val;
    }
  }
  return opts;
}

function writeJsonAtomic(filePath, obj) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
  renameSync(tmp, filePath);
}

function rotateLogIfNeeded(logPath) {
  try {
    if (!existsSync(logPath)) return;
    const size = statSync(logPath).size;
    if (size < LOG_ROTATE_BYTES) return;
    const backup = `${logPath}.1`;
    rmSync(backup, { force: true });
    renameSync(logPath, backup);
  } catch {}
}

function killProcessTree(pid) {
  if (!pid) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
  } else {
    try { process.kill(pid, 'SIGKILL'); } catch {}
  }
}

export function runSupervisor(opts) {
  mkdirSync(opts.home, { recursive: true });
  const statePath = join(opts.home, 'supervisor-state.json');
  const stopPath = join(opts.home, 'stop.request');
  const serviceLogPath = join(opts.home, 'service.log');
  const supervisorLogPath = join(opts.home, 'supervisor.log');

  const log = (msg) => {
    const line = `[${new Date().toISOString()}] [feishu-supervisor] ${msg}\n`;
    try { appendFileSync(supervisorLogPath, line, 'utf8'); } catch {}
  };

  // 启动前先清理上次遗留的旧停机请求，避免刚启动就误停
  try { rmSync(stopPath, { force: true }); } catch {}

  const startedAt = new Date().toISOString();
  let child = null;
  let childStartedMs = 0;
  let childStartedAt = null;
  let restarts = 0;
  let consecutiveFastCrashes = 0;
  let crashTimestamps = [];
  let stopping = false;
  let restartTimer = null;
  let pollTimer = null;

  const publishState = (patch = {}) => {
    const payload = {
      schemaVersion: 1,
      instanceId: opts.instanceId,
      supervisorPid: process.pid,
      childPid: child?.pid ?? null,
      entry: opts.entry,
      cwd: opts.cwd,
      status: patch.status || (child ? 'running' : 'stopped'),
      restarts,
      startedAt,
      childStartedAt,
      lastExitCode: patch.lastExitCode ?? null,
      lastExitSignal: patch.lastExitSignal ?? null,
      lastError: patch.lastError ?? null,
      updatedAt: new Date().toISOString(),
    };
    try { writeJsonAtomic(statePath, payload); } catch (e) { log(`写入状态失败: ${e.message}`); }
  };

  const stopAll = (reason = 'stop_requested') => {
    if (stopping) return;
    stopping = true;
    log(`收到停机请求 (${reason})，开始优雅退出`);
    if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; }
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    publishState({ status: 'stopping' });

    const finishExit = (code = 0) => {
      try { rmSync(stopPath, { force: true }); } catch {}
      publishState({ status: 'stopped' });
      log('监督器已停止');
      process.exit(code);
    };

    if (!child || child.exitCode !== null || child.killed) {
      finishExit(0);
      return;
    }

    const activeChild = child;
    let settled = false;
    const forceTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      log(`子进程 PID=${activeChild.pid} 优雅退出超时 (${opts.shutdownTimeoutMs}ms)，强制清理进程树`);
      killProcessTree(activeChild.pid);
      finishExit(0);
    }, opts.shutdownTimeoutMs);

    activeChild.once('exit', () => {
      if (settled) return;
      settled = true;
      clearTimeout(forceTimer);
      child = null;
      finishExit(0);
    });

    // Windows 优先走 Node IPC 优雅停机；非 Windows 或无 IPC 时发 SIGTERM
    let ipcSent = false;
    if (activeChild.connected) {
      try {
        activeChild.send({ type: 'shutdown' });
        ipcSent = true;
      } catch {}
    }
    if (!ipcSent) {
      try { activeChild.kill('SIGTERM'); } catch {}
    }
  };

  const spawnChild = () => {
    if (stopping) return;
    rotateLogIfNeeded(serviceLogPath);
    const logFd = openSync(serviceLogPath, 'a');
    childStartedMs = Date.now();
    childStartedAt = new Date(childStartedMs).toISOString();

    try {
      child = spawn(process.execPath, [opts.entry, 'start'], {
        cwd: opts.cwd,
        windowsHide: true,
        stdio: ['ignore', logFd, logFd, 'ipc'],
        env: {
          ...process.env,
          PI_FEISHU_AGENT_HOME: opts.home,
          FEISHU_PI_CWD: opts.cwd,
          PI_AGENT_WORKSPACE_ROLE: 'worker',
        },
      });
    } catch (err) {
      closeSync(logFd);
      log(`启动子进程失败: ${err.message}`);
      publishState({ status: 'crash_loop', lastError: err.message });
      process.exit(1);
    }
    closeSync(logFd);

    log(`已启动飞书桥接子进程 PID=${child.pid} (第 ${restarts + 1} 次启动)`);
    publishState({ status: 'running' });

    const spawned = child;
    spawned.on('exit', (code, signal) => {
      if (child === spawned) child = null;
      const uptimeMs = Date.now() - childStartedMs;
      log(`子进程 PID=${spawned.pid} 退出: code=${code} signal=${signal} uptime=${uptimeMs}ms`);
      if (stopping) return;

      const now = Date.now();
      crashTimestamps = crashTimestamps.filter((t) => now - t <= opts.crashWindowMs);
      crashTimestamps.push(now);

      if (uptimeMs >= opts.stableResetMs) {
        consecutiveFastCrashes = 1;
      } else {
        consecutiveFastCrashes += 1;
      }

      if (crashTimestamps.length >= opts.maxRapidCrashes) {
        const errMsg = `短时间 (${Math.round(opts.crashWindowMs / 1000)}s) 内崩溃 ${crashTimestamps.length} 次，达到上限，停止自动拉起`;
        log(errMsg);
        publishState({
          status: 'crash_loop',
          lastExitCode: code,
          lastExitSignal: signal,
          lastError: errMsg,
        });
        if (pollTimer) clearInterval(pollTimer);
        process.exit(1);
      }

      restarts += 1;
      const delay = Math.min(opts.maxBackoffMs, opts.baseBackoffMs * (2 ** Math.max(0, consecutiveFastCrashes - 1)));
      log(`${delay}ms 后自动拉起第 ${restarts} 次重启`);
      publishState({
        status: 'backing_off',
        lastExitCode: code,
        lastExitSignal: signal,
      });
      restartTimer = setTimeout(() => {
        restartTimer = null;
        spawnChild();
      }, delay);
    });
  };

  const checkStopRequest = () => {
    if (stopping || !existsSync(stopPath)) return;
    try {
      const raw = readFileSync(stopPath, 'utf8').trim();
      if (!raw) { stopAll('stop_file'); return; }
      const req = JSON.parse(raw);
      if (req.all === true || !req.instanceId || req.instanceId === opts.instanceId) {
        stopAll(req.reason || 'stop_file');
      }
    } catch {
      stopAll('stop_file');
    }
  };

  pollTimer = setInterval(checkStopRequest, opts.pollMs);
  pollTimer.unref?.();

  process.on('SIGTERM', () => stopAll('SIGTERM'));
  process.on('SIGINT', () => stopAll('SIGINT'));

  spawnChild();
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const opts = parseSupervisorArgs(process.argv.slice(2));
  runSupervisor(opts);
}
