// 共用 ego CLI 执行器；下方旧页面适配器冻结，不注册到主工作台。
//
// 几条来自实测的硬约束：
//   - 设置与脚本结果都从 stdout/stderr 里取，ego 会把脚本的 console 输出写到 stderr。
//   - 每次调用都是新进程；任务空间、标签页、页面标签跨进程持久，变量不持久。
//   - 杀掉 CLI 不会结束任务：标签页还在、空间仍归 agent。所以取消必须显式 finish()，
//     主入口由登记生命周期核对 finish 回执；用户标签受保护，空间不消失不等于 finish 失败。
//   - ego-browser 可能不在当前进程 PATH 里，解析器也检查安装器维护的稳定 junction。

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';

/** ego 安装器维护的稳定入口：junction 指向当前版本，升级后自动跟随。 */
export const EGO_JUNCTION = join('.local', 'share', 'ego', 'active_version_dir', 'ego-browser.exe');

/** 脚本结果标记。ego 的 console 输出与错误输出可能混在一起，只认带标记的行。 */
export const RESULT_MARKER = '##EGO##';

export class EgoNotFoundError extends Error {
  constructor(searched) {
    super(`ego-browser not found; looked in: ${searched.join(', ')}`);
    this.name = 'EgoNotFoundError';
    this.searched = searched;
  }
}

export class EgoScriptError extends Error {
  constructor(message, detail) {
    super(message);
    this.name = 'EgoScriptError';
    this.detail = detail;
  }
}

/**
 * 找 ego-browser：先看 PATH（安装完成后新起的进程），再看稳定 junction。
 * 不按版本目录硬编码，避免升级后失效。
 */
export function resolveEgoBinary({
  envPath = process.env.Path ?? process.env.PATH ?? '',
  platform = process.platform,
  home = homedir(),
  exists = existsSync,
} = {}) {
  const exe = platform === 'win32' ? 'ego-browser.exe' : 'ego-browser';
  const searched = [];
  for (const dir of envPath.split(platform === 'win32' ? ';' : ':')) {
    if (!dir) continue;
    const candidate = join(dir, exe);
    searched.push(candidate);
    if (exists(candidate)) return { path: candidate, source: 'path' };
  }
  const junction = join(home, EGO_JUNCTION);
  searched.push(junction);
  if (exists(junction)) return { path: junction, source: 'junction' };
  throw new EgoNotFoundError(searched);
}

/**
 * 跑一段 ego 脚本。runner 可注入，单测不需要真的启动 ego。
 * 返回 { ok, exitCode, result, stdout, stderr, durationMs }。
 */
export function createEgoRunner({
  binary,
  spawnImpl = spawn,
  timeoutMs = 120_000,
  tmpRoot = tmpdir(),
  retainScripts = false,
  maxOutputBytes = 512 * 1024,
} = {}) {
  if (!binary) throw new Error('createEgoRunner requires { binary }');

  return async function runScript(source, { signal } = {}) {
    if (signal?.aborted) throw new EgoScriptError('ego script aborted before start', { started: false });
    mkdirSync(tmpRoot, { recursive: true });
    const dir = mkdtempSync(join(tmpRoot, 'work-pi-ego-'));
    const file = join(dir, `task-${randomUUID()}.mjs`);
    try {
      writeFileSync(file, source, 'utf8');
      const entry = `await import(${JSON.stringify(pathToFileURL(file).href)})`;
      const startedAt = Date.now();
      const { code, stdout, stderr } = await new Promise((resolve, reject) => {
        const child = spawnImpl(binary, ['nodejs', '-e', entry], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
        let out = '';
        let err = '';
        let settled = false;
        const cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); };
        const fail = (error) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(error);
          try { child.kill('SIGKILL'); } catch { /* CLI 退出不证明网页操作已取消。 */ }
        };
        const abort = () => fail(new EgoScriptError('ego script aborted; browser outcome unknown', { outcome: 'unknown', file }));
        const timer = setTimeout(() => fail(new EgoScriptError('ego script timed out; browser outcome unknown', { timeoutMs, outcome: 'unknown', file })), timeoutMs);
        signal?.addEventListener('abort', abort, { once: true });
        if (signal?.aborted) abort();
        let outputBytes = 0;
        const collect = (d, isError) => {
          if (settled) return;
          outputBytes += Buffer.byteLength(d);
          if (outputBytes > maxOutputBytes) {
            fail(new EgoScriptError('ego output limit exceeded; browser outcome unknown', { outcome: 'unknown', file }));
            return;
          }
          if (isError) err += d.toString(); else out += d.toString();
        };
        child.stdout?.on('data', (d) => collect(d, false));
        child.stderr?.on('data', (d) => collect(d, true));
        child.on('error', fail);
        child.on('close', (exitCode) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve({ code: exitCode, stdout: out, stderr: err });
        });
      });

      const merged = `${stdout}\n${stderr}`;
      const line = merged.split(/\r?\n/).reverse().find((l) => l.startsWith(RESULT_MARKER));
      let result = null;
      if (line) {
        try { result = JSON.parse(line.slice(RESULT_MARKER.length)); } catch { result = null; }
      }
      return {
        ok: code === 0 && result !== null,
        exitCode: code,
        result,
        stdout,
        stderr,
        durationMs: Date.now() - startedAt,
      };
    } finally {
      try { if (!retainScripts) rmSync(dir, { recursive: true, force: true }); } catch { /* 留下也无害 */ }
    }
  };
}

const q = (value) => JSON.stringify(value);

/**
 * 冻结的实验页面适配器，仅保留兼容测试；主入口使用官方 skill 与登记生命周期。所有脚本都以 `taskSpace(idOrName)` 进入，保持「一个任务一个空间」。
 */
export function createEgoAdapter({ runner } = {}) {
  if (!runner) throw new Error('createEgoAdapter requires { runner }');

  async function openSpace(name) {
    const source = `
const task = await taskSpace(${q(name)});
const pages = await task.pages();
console.log(${q(RESULT_MARKER)} + JSON.stringify({ spaceId: task.spaceId, name: task.name, ownership: task.ownership, labels: pages.map((p) => p.label) }));
`;
    const run = await runner(source);
    if (!run.ok) throw new EgoScriptError('openSpace failed', run);
    return run.result;
  }

  async function goto(spaceId, url, { label = 'p1' } = {}) {
    const source = `
const task = await taskSpace(${q(spaceId)});
const page = task.page(${q(label)});
await page.goto(${q(url)});
console.log(${q(RESULT_MARKER)} + JSON.stringify({ spaceId: task.spaceId, label: ${q(label)}, url: await page.url() }));
`;
    const run = await runner(source);
    if (!run.ok) throw new EgoScriptError('goto failed', run);
    return run.result;
  }

  async function snapshot(spaceId, { label = 'p1' } = {}) {
    const source = `
const task = await taskSpace(${q(spaceId)});
const snapshot = await task.page(${q(label)}).snapshot();
console.log(${q(RESULT_MARKER)} + JSON.stringify({ spaceId: task.spaceId, snapshot: String(snapshot) }));
`;
    const run = await runner(source);
    if (!run.ok) throw new EgoScriptError('snapshot failed', run);
    return run.result;
  }

  /** 把控制权交给用户：之后不得再驱动页面，也不得调用 finish()。 */
  async function handOff(spaceId) {
    const source = `
const task = await taskSpace(${q(spaceId)});
await task.handOff();
console.log(${q(RESULT_MARKER)} + JSON.stringify({ spaceId: task.spaceId, ownership: task.ownership }));
`;
    const run = await runner(source);
    if (!run.ok) throw new EgoScriptError('handOff failed', run);
    return run.result;
  }

  /**
   * 取消：在一段独立脚本里 finish({keep: []})，然后用 listTaskSpaces() 确认空间真的消失。
   * 命令退出码不算证据——CLI 被杀时退出码同样「成功」，但任务并没有结束。
   */
  async function cancel(spaceId, { keep = [], now = Date.now } = {}) {
    const startedAt = now();
    const source = `
const task = await taskSpace(${q(spaceId)});
await task.finish({ keep: ${JSON.stringify(keep)} });
const spaces = await listTaskSpaces();
console.log(${q(RESULT_MARKER)} + JSON.stringify({ spaceId: ${q(spaceId)}, remaining: spaces.some((s) => s.id === ${q(spaceId)}) }));
`;
    let finishError = null;
    try {
      const run = await runner(source);
      if (!run.ok) finishError = 'finish_failed';
    } catch (error) {
      finishError = String(error && error.name ? error.name : error);
    }

    // 独立确认：空间是否还在
    const listSource = `
const spaces = await listTaskSpaces();
console.log(${q(RESULT_MARKER)} + JSON.stringify({ ids: spaces.map((s) => s.id) }));
`;
    let remaining = true;
    try {
      const run = await runner(listSource);
      if (run.ok) remaining = run.result.ids.includes(spaceId);
    } catch { remaining = true; }

    const definitiveMs = now() - startedAt;
    if (remaining) {
      return {
        outcome: 'cancelled',
        landedState: 'unknown',
        reason: finishError ?? 'space_still_present',
        confirmationSource: 'timed_out',
        browserGone: false,
        pendingPreserved: false,
        definitiveMs,
      };
    }
    return {
      outcome: 'cancelled',
      landedState: 'closed',
      reason: 'space_absent',
      confirmationSource: 'space-absent',
      browserGone: true,
      pendingPreserved: false,
      definitiveMs,
    };
  }

  async function listSpaces() {
    const source = `
const spaces = await listTaskSpaces();
console.log(${q(RESULT_MARKER)} + JSON.stringify({ spaces: spaces.map((s) => ({ id: s.id, name: s.name, ownership: s.ownership })) }));
`;
    const run = await runner(source);
    if (!run.ok) throw new EgoScriptError('listSpaces failed', run);
    return run.result.spaces;
  }

  return { openSpace, goto, snapshot, handOff, cancel, listSpaces };
}
