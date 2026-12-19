// Process-identity checks for ending a run whose exit was never recorded.
// This module only *observes* processes: it never kills one, never writes a result
// receipt, and treats every unreadable answer as "unverifiable" rather than as proof.
import { execFile, execFileSync } from 'node:child_process';

export interface ProcessIdentity {
  pid: number;
  creationTime: string | null;
}

/**
 * `gone` and `pid_reused` both mean the recorded process is not running anymore.
 * `same_process_alive` means it is still running; `unverifiable` means we cannot tell.
 */
export type ProcessIdentityState = 'gone' | 'same_process_alive' | 'pid_reused' | 'unverifiable';

export interface ProcessObservation {
  claimed: ProcessIdentity;
  state: ProcessIdentityState;
  detail: string;
  /** 探针本身失败（超时、命令错误）：只说明这次读不到，不等于进程事实改变。 */
  probeFailed?: boolean;
}

/** Returns the birth time only for a live PID; an empty answer means "no such process". */
export interface ProcessProbe {
  inspect(pid: number): { exists: boolean; creationTime: string | null };
}

export function systemProcessProbe(platform: NodeJS.Platform = process.platform): ProcessProbe {
  return {
    inspect(pid: number) {
      if (!Number.isInteger(pid) || pid <= 0) throw new Error(`无效 PID：${pid}`);
      // `exit 0` on Windows and `|| true` elsewhere keep "no such process" (empty output)
      // distinguishable from "the probe itself failed", which throws and stays unverifiable.
      const output = platform === 'win32'
        ? execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
          `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue; if ($p) { $p.StartTime.ToUniversalTime().ToString('o') }; exit 0`],
          { encoding: 'utf8', windowsHide: true, timeout: 15_000 })
        : execFileSync('sh', ['-c', `ps -p ${pid} -o lstart= 2>/dev/null || true`], { encoding: 'utf8', timeout: 15_000 });
      const text = String(output).trim();
      return text ? { exists: true, creationTime: text } : { exists: false, creationTime: null };
    },
  };
}

function sameInstant(left: string, right: string): boolean {
  const a = Date.parse(left);
  const b = Date.parse(right);
  return Number.isFinite(a) && Number.isFinite(b) ? a === b : left === right;
}

/**
 * Compares the identity a runner recorded at launch with what the operating system
 * reports now. A PID that exists with a different birth time is a reused PID: the
 * recorded process is gone, and we refuse to treat the new occupant as ours.
 */
export function observeProcessIdentity(claimed: ProcessIdentity, probe: ProcessProbe): ProcessObservation {
  if (!Number.isInteger(claimed.pid) || claimed.pid <= 0) {
    return { claimed, state: 'unverifiable', detail: '进程身份缺少有效 PID' };
  }
  let seen: { exists: boolean; creationTime: string | null };
  try {
    seen = probe.inspect(claimed.pid);
  } catch (error) {
    return { claimed, state: 'unverifiable', probeFailed: true,
      detail: `无法查询 PID ${claimed.pid}：${error instanceof Error ? error.message : String(error)}` };
  }
  if (!seen.exists) return { claimed, state: 'gone', detail: `PID ${claimed.pid} 已不存在` };
  if (!claimed.creationTime) return { claimed, state: 'unverifiable', detail: `PID ${claimed.pid} 存在，但记录里没有创建时间，无法确认是否为同一进程` };
  if (!seen.creationTime) return { claimed, state: 'unverifiable', detail: `PID ${claimed.pid} 存在，但读取不到其创建时间` };
  if (sameInstant(claimed.creationTime, seen.creationTime)) {
    return { claimed, state: 'same_process_alive', detail: `PID ${claimed.pid} 仍在运行（创建时间 ${seen.creationTime} 与记录一致）` };
  }
  return { claimed, state: 'pid_reused', detail: `PID ${claimed.pid} 已被别的进程占用（创建时间 ${seen.creationTime}，记录为 ${claimed.creationTime}）` };
}

/** True only when the observation proves the recorded process is no longer running. */
export function provedGone(observation: ProcessObservation): boolean {
  return observation.state === 'gone' || observation.state === 'pid_reused';
}

/**
 * 子进程列表探针：用于“执行已停止”的证明。
 * 它只观察仍在运行的直接子进程，不做进程树推断；查询失败按不可核实处理。
 */
export interface DescendantProbe {
  list(pid: number): Array<{ pid: number; creationTime: string | null }>;
}

export function systemDescendantProbe(platform: NodeJS.Platform = process.platform): DescendantProbe {
  return {
    list(pid: number) {
      if (!Number.isInteger(pid) || pid <= 0) throw Error('子进程查询缺少有效父 PID');
      if (platform === 'win32') {
        // 参数列表调用，不经过 shell；输出为空表示没有直接子进程。
        const output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
          `$ErrorActionPreference='Stop'; Get-CimInstance Win32_Process -Filter "ParentProcessId=${pid}" -ErrorAction Stop | ForEach-Object { "$($_.ProcessId)|$($_.CreationDate.ToUniversalTime().ToString('o'))" }`],
          { encoding: 'utf8', windowsHide: true, timeout: 15_000 });
        return parseRows(String(output));
      }
      const output = execFileSync('sh', ['-c', 'ps -eo pid=,ppid='], { encoding: 'utf8', timeout: 15_000 });
      return String(output).split('\n').map(line => line.trim().split(/\s+/)).filter(parts => parts.length >= 2 && Number(parts[1]) === pid)
        .map(parts => ({ pid: Number(parts[0]), creationTime: null }));
    },
  };
}

function parseRows(output: string): Array<{ pid: number; creationTime: string | null }> {
  return output.split(/\r?\n/).map(line => line.trim()).filter(Boolean).map(line => {
    const [rawPid, rawTime] = line.split('|');
    const child = Number(rawPid);
    return Number.isInteger(child) && child > 0 ? { pid: child, creationTime: rawTime?.trim() || null } : null;
  }).filter((row): row is { pid: number; creationTime: string | null } => row !== null);
}

/** 后台只读快照：一次异步查询同时取得记录进程和直接子进程，不阻塞主 Pi 输入。 */
export async function systemProcessSnapshot(pids: number[], platform: NodeJS.Platform = process.platform): Promise<{
  processProbe: ProcessProbe; descendantProbe: DescendantProbe;
}> {
  const requested = new Set(pids);
  if ([...requested].some(pid => !Number.isInteger(pid) || pid <= 0)) throw Error('快照含无效 PID');
  const rows = new Map<number, { parent: number; creationTime: string | null }>();
  if (requested.size) {
    const filter = [...requested].map(pid => `ProcessId=${pid} OR ParentProcessId=${pid}`).join(' OR ');
    const file = platform === 'win32' ? 'powershell.exe' : 'ps';
    const args = platform === 'win32' ? ['-NoProfile', '-NonInteractive', '-Command',
      `$ErrorActionPreference='Stop'; Get-CimInstance Win32_Process -Filter '${filter}' -ErrorAction Stop | ForEach-Object { "$($_.ProcessId)|$($_.ParentProcessId)|$($_.CreationDate.ToUniversalTime().ToString('o'))" }`]
      : ['-eo', 'pid=,ppid=,lstart='];
    const output = await new Promise<string>((resolve, reject) => {
      execFile(file, args, {encoding: 'utf8', windowsHide: true, timeout: 15_000, maxBuffer: 8 * 1024 * 1024},
        (error, stdout) => error ? reject(error) : resolve(stdout));
    });
    for (const line of output.split(/\r?\n/).filter(line => line.trim())) {
      const parts = platform === 'win32' ? line.trim().split('|') : line.trim().split(/\s+/);
      const pid = Number(parts[0]), parent = Number(parts[1]);
      const creationTime = (platform === 'win32' ? parts[2] : parts.slice(2).join(' '))?.trim();
      // 非空但不可解析的结果不能当成空列表或“已退出”。
      if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(parent) || parent < 0 || !creationTime) throw Error('进程快照输出无效');
      rows.set(pid, {parent, creationTime});
    }
  }
  const requireRequested = (pid: number) => { if (!requested.has(pid)) throw Error('该 PID 不属于本次进程快照'); };
  return {
    processProbe: {inspect(pid) { requireRequested(pid); const row = rows.get(pid);
      return {exists: Boolean(row), creationTime: row?.creationTime ?? null}; }},
    descendantProbe: {list(pid) { requireRequested(pid); return [...rows].filter(([, row]) => row.parent === pid)
      .map(([child, row]) => ({pid: child, creationTime: row.creationTime})); }},
  };
}
