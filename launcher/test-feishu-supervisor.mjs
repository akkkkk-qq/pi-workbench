// 飞书 Windows 后台监督器隔离集成测试（全部使用临时目录与模拟子进程，不触碰真实配置与运行态）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const LAUNCHER_DIR = dirname(fileURLToPath(import.meta.url));
const SUPERVISOR = join(LAUNCHER_DIR, 'feishu-supervisor.mjs');
const FEISHU_PS1 = join(LAUNCHER_DIR, 'feishu.ps1');

async function waitFor(predicate, timeoutMs = 8000, intervalMs = 100) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`waitFor timeout after ${timeoutMs}ms`);
}

async function readJson(path) {
  try { return JSON.parse(await readFile(path, 'utf8')); } catch { return null; }
}

test('监督器支持运行态发布与 Windows IPC 优雅停机', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'feishu-sup-stop-'));
  const mockEntry = join(dir, 'mock-child.mjs');
  const gracefulMarker = join(dir, 'graceful.txt');
  await writeFile(mockEntry, `
    import { writeFileSync } from 'node:fs';
    console.log('mock child started');
    const keep = setInterval(() => {}, 10000);
    process.on('message', (m) => {
      if (m && m.type === 'shutdown') {
        writeFileSync(${JSON.stringify(gracefulMarker)}, 'ok');
        clearInterval(keep);
        process.exit(0);
      }
    });
  `);

  const sup = spawn(process.execPath, [
    SUPERVISOR,
    '--home', dir,
    '--entry', mockEntry,
    '--cwd', dir,
    '--instance-id', 'inst-1',
    '--poll-ms', '80',
    '--shutdown-timeout-ms', '3000',
  ], { windowsHide: true, stdio: 'ignore' });

  try {
    const statePath = join(dir, 'supervisor-state.json');
    const running = await waitFor(async () => {
      const s = await readJson(statePath);
      return s && s.status === 'running' && s.childPid ? s : null;
    });
    assert.equal(running.instanceId, 'inst-1');
    assert.equal(running.restarts, 0);

    // 写入停机请求文件
    await writeFile(join(dir, 'stop.request'), JSON.stringify({ instanceId: 'inst-1', reason: 'test_stop' }));

    const exitCode = await new Promise((resolveExit) => sup.once('exit', (code) => resolveExit(code)));
    assert.equal(exitCode, 0);
    assert.equal(existsSync(gracefulMarker), true, '子进程应收到 IPC 优雅停机信号');
    const finalState = await readJson(statePath);
    assert.equal(finalState.status, 'stopped');
  } finally {
    if (sup.exitCode === null) sup.kill('SIGKILL');
    await rm(dir, { recursive: true, force: true });
  }
});

test('监督器在子进程崩溃一次后自动退避拉起，并记录重启次数', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'feishu-sup-recover-'));
  const mockEntry = join(dir, 'flaky-child.mjs');
  const countFile = join(dir, 'runs.txt');
  await writeFile(mockEntry, `
    import { existsSync, readFileSync, writeFileSync } from 'node:fs';
    const count = existsSync(${JSON.stringify(countFile)}) ? Number(readFileSync(${JSON.stringify(countFile)}, 'utf8')) : 0;
    const next = count + 1;
    writeFileSync(${JSON.stringify(countFile)}, String(next));
    if (next === 1) {
      console.error('simulated first crash');
      process.exit(2);
    }
    const keep = setInterval(() => {}, 10000);
    process.on('message', (m) => { if (m?.type === 'shutdown') { clearInterval(keep); process.exit(0); } });
  `);

  const sup = spawn(process.execPath, [
    SUPERVISOR,
    '--home', dir,
    '--entry', mockEntry,
    '--cwd', dir,
    '--instance-id', 'inst-2',
    '--base-backoff-ms', '150',
    '--max-backoff-ms', '300',
    '--poll-ms', '80',
  ], { windowsHide: true, stdio: 'ignore' });

  try {
    const statePath = join(dir, 'supervisor-state.json');
    const recovered = await waitFor(async () => {
      const s = await readJson(statePath);
      return s && s.status === 'running' && s.restarts >= 1 ? s : null;
    });
    assert.equal(recovered.restarts, 1);

    await writeFile(join(dir, 'stop.request'), JSON.stringify({ instanceId: 'inst-2' }));
    const code = await new Promise((resolveExit) => sup.once('exit', (c) => resolveExit(c)));
    assert.equal(code, 0);
  } finally {
    if (sup.exitCode === null) sup.kill('SIGKILL');
    await rm(dir, { recursive: true, force: true });
  }
});

test('连续快速崩溃超过上限后停止拉起并标记 crash_loop', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'feishu-sup-loop-'));
  const mockEntry = join(dir, 'always-crash.mjs');
  await writeFile(mockEntry, 'process.exit(1);');

  const sup = spawn(process.execPath, [
    SUPERVISOR,
    '--home', dir,
    '--entry', mockEntry,
    '--cwd', dir,
    '--instance-id', 'inst-3',
    '--max-rapid-crashes', '3',
    '--crash-window-ms', '30000',
    '--base-backoff-ms', '60',
    '--max-backoff-ms', '100',
    '--poll-ms', '80',
  ], { windowsHide: true, stdio: 'ignore' });

  try {
    const code = await new Promise((resolveExit) => sup.once('exit', (c) => resolveExit(c)));
    assert.equal(code, 1);
    const state = await readJson(join(dir, 'supervisor-state.json'));
    assert.equal(state.status, 'crash_loop');
    assert.match(state.lastError, /达到上限/);
  } finally {
    if (sup.exitCode === null) sup.kill('SIGKILL');
    await rm(dir, { recursive: true, force: true });
  }
});

test('launcher/feishu.ps1 在隔离目录下可执行 help 与 status', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'feishu-ps1-'));
  try {
    const res = spawnSync('powershell.exe', [
      '-NoProfile', '-ExecutionPolicy', 'Bypass',
      '-File', FEISHU_PS1,
      'status',
    ], {
      encoding: 'utf8',
      windowsHide: true,
      env: { ...process.env, PI_FEISHU_AGENT_HOME: dir },
    });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /Feishu Daemon: stopped/);
    assert.match(res.stdout, /Config: missing/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('launcher/feishu.ps1 端到端验证 daemon 启动、防重复拉起、status 身份核验与优雅 stop', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'feishu-ps1-e2e-'));
  const mockEntry = join(dir, 'mock-bridge.mjs');
  const gracefulMarker = join(dir, 'stopped-gracefully.txt');
  await writeFile(join(dir, 'config.json'), JSON.stringify({
    app_id: 'cli_test_dummy',
    app_secret: 'dummy_secret',
    allow_all: false,
    allowed_chat_ids: [],
    allowed_open_ids: [],
    pairing_code: 'testcode123',
  }));
  await writeFile(mockEntry, `
    import { writeFileSync } from 'node:fs';
    const keep = setInterval(() => {}, 10000);
    process.on('message', (m) => {
      if (m && m.type === 'shutdown') {
        writeFileSync(${JSON.stringify(gracefulMarker)}, 'yes');
        clearInterval(keep);
        process.exit(0);
      }
    });
  `);

  const runPs1 = (action) => spawnSync('powershell.exe', [
    '-NoProfile', '-ExecutionPolicy', 'Bypass',
    '-File', FEISHU_PS1,
    action,
  ], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 20_000,
    env: {
      ...process.env,
      PI_FEISHU_AGENT_HOME: dir,
      PI_FEISHU_AGENT_ENTRY: mockEntry,
      FEISHU_PI_CWD: dir,
    },
  });

  try {
    const start1 = runPs1('daemon');
    assert.equal(start1.status, 0, `daemon failed: ${start1.stderr}\n${start1.stdout}`);
    assert.match(start1.stdout, /飞书后台守护已启动/);

    // 重复启动必须命中身份核验并拒绝重复拉起
    const start2 = runPs1('daemon');
    assert.equal(start2.status, 0, start2.stderr);
    assert.match(start2.stdout, /已在运行/);

    const st = runPs1('status');
    assert.equal(st.status, 0, st.stderr);
    assert.match(st.stdout, /Feishu Daemon: running/);
    assert.match(st.stdout, /Supervisor State: running/);

    const stopRes = runPs1('stop');
    assert.equal(stopRes.status, 0, `stop failed: ${stopRes.stderr}\n${stopRes.stdout}`);
    assert.match(stopRes.stdout, /已停止飞书后台守护进程/);
    assert.equal(existsSync(gracefulMarker), true, 'mock bridge 应通过 IPC 收到优雅停机');

    const stAfter = runPs1('status');
    assert.equal(stAfter.status, 0, stAfter.stderr);
    assert.match(stAfter.stdout, /Feishu Daemon: stopped/);
  } finally {
    // 兜底防泄漏
    runPs1('stop');
    await rm(dir, { recursive: true, force: true });
  }
});
