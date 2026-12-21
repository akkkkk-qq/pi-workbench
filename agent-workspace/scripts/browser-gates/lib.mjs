// 浏览器可靠性评测闸门的公共库。
// 三条硬约束（2026-10-19 组长定）：
// 1. 环境不具备时返回 skipped，绝不允许返回 passed；
// 2. 产品契约还没实现时返回 blocked，也不允许返回 passed；
// 3. 只有四个闸门全部 passed，汇总入口才退出码 0。
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const STATUS = { passed: 'passed', failed: 'failed', skipped: 'skipped', blocked: 'blocked' };

/** 退出码：只有 passed 是 0；failed 是 1；skipped/blocked 一律 2，避免被当成通过。 */
export function exitCodeOf(status) {
  return status === STATUS.passed ? 0 : status === STATUS.failed ? 1 : 2;
}

export function emit(result) {
  console.log(JSON.stringify(result, null, 2));
  return result;
}

export function assertions() {
  const items = [];
  return {
    items,
    check(name, ok, detail) {
      items.push({ name, ok: Boolean(ok), ...(detail === undefined ? {} : { detail }) });
      return Boolean(ok);
    },
  };
}

export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export async function waitFor(predicate, { timeoutMs = 15000, intervalMs = 100 } = {}) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const value = await predicate();
    if (value) return value;
    await sleep(intervalMs);
  }
  throw Error(`等待超时（${timeoutMs}ms）`);
}

/** 进程是否还活着。信号 0 只查存在性，不产生副作用。 */
export function alive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

export function killTree(pid) {
  if (!pid) return;
  try {
    spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 10000, stdio: 'ignore' });
  } catch { /* 清理失败不影响结论，闸门结果已记录 */ }
}

export function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

export function newRoot(prefix = 'browser-gate-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

/** 直接执行本文件时才会跑 CLI 分支；被汇总入口 import 时不跑。 */
export function isMain(metaUrl) {
  return Boolean(process.argv[1]) && pathToFileURL(process.argv[1]).href === metaUrl;
}

function probePipedStdio() {
  const result = spawnSync(process.execPath, ['-e', 'process.stdout.write("ok")'], { encoding: 'utf8', timeout: 15000 });
  if (result.error) return `子进程管道 stdio 不可用：${result.error.code || result.error.message}`;
  if ((result.stdout || '').trim() !== 'ok') return `子进程输出异常：${JSON.stringify(result.stdout)} ${JSON.stringify(result.stderr)}`;
  return null;
}

function probeTaskkill() {
  // 只探能否创建进程，不关心 taskkill 自己的退出码。
  const result = spawnSync('taskkill.exe', ['/F', '/PID', '0'], { encoding: 'utf8', timeout: 15000, windowsHide: true });
  if (result.error) return `taskkill.exe 无法启动：${result.error.code || result.error.message}`;
  return null;
}

function probeBirthIdentity() {
  const command = '(Get-Process -Id $PID).StartTime.ToUniversalTime().ToString("o")';
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { encoding: 'utf8', timeout: 20000 });
  if (result.error) return `进程创建时间探测不可用：${result.error.code || result.error.message}`;
  if (!/^\d{4}-\d{2}-\d{2}T/.test((result.stdout || '').trim())) return `进程创建时间探测无有效输出：${JSON.stringify(result.stdout)}`;
  return null;
}

function probeChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    process.env.PROGRAMFILES && join(process.env.PROGRAMFILES, 'Google/Chrome/Application/chrome.exe'),
    process.env['PROGRAMFILES(X86)'] && join(process.env['PROGRAMFILES(X86)'], 'Google/Chrome/Application/chrome.exe'),
    process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Google/Chrome/Application/chrome.exe'),
  ].filter(Boolean);
  const found = candidates.find(candidate => existsSync(candidate));
  return { path: found || null, blocker: found ? null : '未找到 Chrome（可用 CHROME_PATH 指定）' };
}

/**
 * 环境前置检查。任何一项探不到就整体 skipped。
 * 不允许「用 mock 顶替真机」：mock 只能证明分支，不能证明取消真的生效。
 */
export function precheck({ chrome = false } = {}) {
  const facts = { platform: process.platform, node: process.version, cwd: process.cwd(), chrome: null };
  const blockers = [];
  if (process.platform !== 'win32') blockers.push(`平台是 ${process.platform}，闸门只认真实 Windows`);
  if (process.env.WORKPI_GATE_FORCE_SKIP === '1') blockers.push('WORKPI_GATE_FORCE_SKIP=1 强制跳过');
  for (const [probe, run] of [['pipedStdio', probePipedStdio], ['taskkill', probeTaskkill], ['birthIdentity', probeBirthIdentity]]) {
    const failure = run();
    if (failure) blockers.push(`${probe}: ${failure}`);
  }
  if (chrome) {
    const found = probeChrome();
    facts.chrome = found.path;
    if (found.blocker) blockers.push(`chrome: ${found.blocker}`);
  }
  return { ok: blockers.length === 0, blockers, facts };
}

/** 汇总闸门结论：契约缺失优先判 blocked，其次才是 passed/failed。 */
export function decide(items, contractMissing = []) {
  if (contractMissing.length) return { status: STATUS.blocked, reason: `产品契约尚未实现：${contractMissing.join('；')}` };
  return { status: items.every(item => item.ok) ? STATUS.passed : STATUS.failed };
}
