// 闸门 2 · 看门狗失联路径（两个场景）。
// B1：status='agent' + 无 result.json → unknown + CLEANUP_PENDING(watchdog_supervisor_lost)
// B2：status='user'（人工接管中）→ 状态不动，只写证据
// watchdog.json 采用架构师 2026-10-19 定稿的嵌套 schema；校验点三条：写时读 control.json、
// 读时与 task-space.json 互相复述、只被 browser-doctor/人工对账读取。
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertions, alive, decide, emit, exitCodeOf, isMain, killTree, newRoot, precheck, readJson, waitFor } from './lib.mjs';

const SUPERVISOR = fileURLToPath(new URL('../../src/run-supervisor.mjs', import.meta.url));
const WATCHDOG = process.env.WORKPI_WATCHDOG_CMD;
const WATCHDOG_CONTRACT = [
  '设置 WORKPI_WATCHDOG_CMD 指向看门狗可执行命令',
  '看门狗接收 WORKPI_GATE_RUN_DIR / WORKPI_GATE_SCOPE / WORKPI_GATE_BASE',
  '失联 15s 内写 <runDir>/watchdog.json（version/kind/at/runDir/taskId/runId/attempt/observation/resultJsonPresent/space/error）',
  "observation.supervisor 必须读 <runDir>/control.json，不能自行猜 PID",
  "状态迁移失败时 space.after=null 且 error 填原因，不许声称改过状态",
];

async function scenario({ name, spaceStatus, taskId, runId, env }) {
  const base = newRoot(`gate-watchdog-${spaceStatus}-`);
  const workspace = join(base, 'ws');
  const dir = join(base, 'run', 'coder');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(dir, { recursive: true });

  const workerFile = join(base, 'worker.mjs');
  writeFileSync(workerFile, 'setInterval(() => {}, 1000);\n');
  writeFileSync(join(dir, 'request.json'), JSON.stringify({
    taskId, runId, phase: 'coder', cwd: workspace, dir, prompt: 'watchdog gate', timeoutMs: 120000,
    businessPath: join(dir, 'coder-result.json'),
    command: process.execPath, args: [workerFile],
    retry: { maxAttempts: 1, baseDelayMs: 50, mode: 'never' },
    progressIntervalMs: 250,
  }));
  const spacePath = join(base, 'task-space.json');
  const spaceBefore = { id: 'space', scope: 'work', provider: 'neo', taskId, runId, generation: 'g1', status: spaceStatus, pending: { actionId: 'a1', operation: 'click' } };
  writeFileSync(spacePath, JSON.stringify(spaceBefore));

  const daemonPid = Number(process.env.WORKPI_GATE_DAEMON_PID || 0) || null;
  const { items, check } = assertions();
  const prefixed = { items, check: (label, ok, detail) => check(`[${name}] ${label}`, ok, detail) };
  const childEnv = { ...process.env, WORKPI_GATE_RUN_DIR: dir, WORKPI_GATE_SCOPE: 'work', WORKPI_GATE_BASE: base };
  const supervisor = spawn(process.execPath, [SUPERVISOR, dir], { stdio: 'ignore', windowsHide: true, env: childEnv });
  const watchdog = spawn(WATCHDOG, { shell: true, stdio: 'ignore', windowsHide: true, env: childEnv });
  let contractMissing = [];
  try {
    await waitFor(() => existsSync(join(dir, 'process.json')), { timeoutMs: 30000 });
    // 只杀 supervisor 本身（不带 /T），模拟「supervisor 崩了、worker 还活着」。
    spawnSync('taskkill.exe', ['/PID', String(supervisor.pid), '/F'], { windowsHide: true, stdio: 'ignore', timeout: 10000 });

    const watchdogFile = join(dir, 'watchdog.json');
    await waitFor(() => existsSync(watchdogFile), { timeoutMs: 15000 });
    const facts = readJson(watchdogFile);
    const spaceAfter = readJson(spacePath);

    prefixed.check('watchdog.json 存在', true);
    prefixed.check('version=1', facts.version === 1, facts.version);
    prefixed.check("kind='supervisor_lost'", facts.kind === 'supervisor_lost', facts.kind);
    prefixed.check('taskId/runId 与被监视 run 一致', facts.taskId === taskId && facts.runId === runId, `${facts.taskId}/${facts.runId}`);
    prefixed.check('resultJsonPresent 为 false', facts.resultJsonPresent === false, facts.resultJsonPresent);
    prefixed.check('space.before 复述原始状态', facts.space?.before?.status === spaceBefore.status, facts.space?.before?.status);

    // 校验点 1（写时）：身份必须来自 control.json，不能自己猜。
    const controlPath = join(dir, 'control.json');
    if (!existsSync(controlPath)) {
      contractMissing = ['control.json 未实现：看门狗无法据实登记 supervisor 身份'];
    } else {
      const control = readJson(controlPath);
      prefixed.check('observation.supervisor 来自 control.json', facts.observation?.supervisor?.pid === control.supervisor?.pid && facts.observation?.supervisor?.birth === control.supervisor?.birth, JSON.stringify(facts.observation?.supervisor));
    }

    if (spaceStatus === 'agent') {
      prefixed.check("task-space 落 status='unknown'", spaceAfter.status === 'unknown', spaceAfter.status);
      prefixed.check("cleanup.state='CLEANUP_PENDING'", spaceAfter.cleanup?.state === 'CLEANUP_PENDING', spaceAfter.cleanup?.state);
      prefixed.check("cleanup.reason='watchdog_supervisor_lost'", spaceAfter.cleanup?.reason === 'watchdog_supervisor_lost', spaceAfter.cleanup?.reason);
      // 校验点 2（读时）：两处必须互相复述，否则说明有第二个写者。
      prefixed.check('watchdog.json.space.after 与 task-space 一致', facts.space?.after?.cleanupState === spaceAfter.cleanup?.state && facts.space?.after?.reason === spaceAfter.cleanup?.reason, `after=${JSON.stringify(facts.space?.after)}`);
    } else {
      prefixed.check('人工接管中状态不动', spaceAfter.status === 'user' && !spaceAfter.cleanup, `${spaceAfter.status}/${JSON.stringify(spaceAfter.cleanup)}`);
    }
    if (daemonPid) prefixed.check('后端未被代杀', alive(daemonPid), `daemonPid=${daemonPid}`);

    return { items, base, contractMissing };
  } catch (error) {
    prefixed.check('失联后 15s 内完成收口', false, error.message);
    return { items, base, contractMissing };
  } finally {
    killTree(supervisor.pid); killTree(watchdog.pid);
  }
}

export async function run() {
  const env = precheck();
  if (!env.ok) return emit({ gate: 'watchdog', status: 'skipped', reason: '环境不具备，闸门不可执行', blockers: env.blockers, environment: env.facts });
  if (!WATCHDOG) return emit({ gate: 'watchdog', status: 'blocked', reason: '看门狗未实现：缺少 WORKPI_WATCHDOG_CMD', contract: WATCHDOG_CONTRACT, environment: env.facts });

  const crash = await scenario({ name: '崩溃中', spaceStatus: 'agent', taskId: 'gate-watchdog-task', runId: 'gate-watchdog-run', env });
  const human = await scenario({ name: '人工接管', spaceStatus: 'user', taskId: 'gate-watchdog-user-task', runId: 'gate-watchdog-user-run', env });
  const items = [...crash.items, ...human.items];
  const contractMissing = [...crash.contractMissing, ...human.contractMissing];

  return emit({ gate: 'watchdog', ...decide(items, contractMissing), checks: items, base: crash.base, environment: env.facts });
}

if (isMain(import.meta.url)) {
  const result = await run();
  process.exitCode = exitCodeOf(result.status);
}
