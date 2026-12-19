// 闸门 1 · 取消路径（两个场景）。
// 场景 A「正常取消」：收据如实、worker 真死、supervisor 不挂死、detached 后端不被连带杀。
// 场景 B「身份不符」：篡改 process.json 的 birth 后再取消，supervisor 必须拒绝杀、记 stopConfirmed:false、
//                   且不无限等待。只测 happy path 等于没测（架构师 2026-10-19 的要求）。
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertions, alive, decide, emit, exitCodeOf, isMain, killTree, newRoot, precheck, readJson, sleep, waitFor } from './lib.mjs';

const SUPERVISOR = fileURLToPath(new URL('../../src/run-supervisor.mjs', import.meta.url));

// worker：先拉一个 detached 后端（claw-server 的替身），登记 PID，然后挂起等待被杀。
const WORKER_SOURCE = `
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const daemon = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { detached: true, stdio: 'ignore', windowsHide: true });
daemon.unref();
writeFileSync(process.env.GATE_DAEMON_PID_FILE, String(daemon.pid));
setInterval(() => {}, 1000);
`;

/** 跑一个取消场景；tamperIdentity=true 时在 cancel 前把 process.json 的 birth 改错。 */
async function scenario({ name, taskId, runId, tamperIdentity, env }) {
  const root = newRoot(`gate-cancel-${tamperIdentity ? 'mismatch-' : ''}`);
  const workspace = join(root, 'ws');
  const dir = join(root, 'run', 'coder');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(dir, { recursive: true });

  const daemonPidFile = join(root, 'daemon.pid');
  const workerFile = join(root, 'worker.mjs');
  writeFileSync(workerFile, WORKER_SOURCE);
  writeFileSync(join(dir, 'request.json'), JSON.stringify({
    taskId, runId, phase: 'coder', cwd: workspace, dir, prompt: 'cancel gate', timeoutMs: 120000,
    businessPath: join(dir, 'coder-result.json'),
    command: process.execPath, args: [workerFile],
    retry: { maxAttempts: 1, baseDelayMs: 50, mode: 'never' },
    progressIntervalMs: 250,
  }));

  const supervisor = spawn(process.execPath, [SUPERVISOR, dir], {
    stdio: 'ignore', windowsHide: true, env: { ...process.env, GATE_DAEMON_PID_FILE: daemonPidFile },
  });
  const exited = new Promise(resolve => supervisor.once('exit', (code, signal) => resolve({ code, signal })));

  const { items, check } = assertions();
  const prefixed = { items, check: (label, ok, detail) => check(`[${name}] ${label}`, ok, detail) };
  let workerPid = null;
  let daemonPid = null;
  try {
    await waitFor(() => existsSync(join(dir, 'process.json')), { timeoutMs: 30000 });
    const processRecord = readJson(join(dir, 'process.json'));
    workerPid = processRecord.identity?.pid ?? null;
    await waitFor(() => existsSync(daemonPidFile), { timeoutMs: 30000 });
    daemonPid = Number(readJson(daemonPidFile));

    if (tamperIdentity) {
      // 模拟 PID 复用：身份记录被改成别的时间，杀之前必须重新核对，不得凭 PID 下手。
      processRecord.identity.birth = '1970-01-01T00:00:00.000Z';
      writeFileSync(join(dir, 'process.json'), JSON.stringify(processRecord));
    }

    writeFileSync(join(dir, 'cancel.json'), JSON.stringify({ taskId, runId, at: new Date().toISOString() }));
    const exit = await Promise.race([exited, sleep(30000).then(() => ({ timeout: true }))]);
    prefixed.check('supervisor 在 30s 内退出（不无限 await exited）', !exit.timeout, exit.timeout ? '仍在运行' : `exit=${JSON.stringify(exit)}`);

    const receipt = existsSync(join(dir, 'result.json')) ? readJson(join(dir, 'result.json')) : null;
    const attemptsDoc = existsSync(join(dir, 'attempts.json')) ? readJson(join(dir, 'attempts.json')) : null;
    const attempt = (attemptsDoc?.attempts ?? [])[0] ?? null;

    prefixed.check('收据 result.json 存在', Boolean(receipt));
    prefixed.check('process=cancelled', receipt?.process === 'cancelled', receipt?.process);
    prefixed.check('取消不重试（attempts=1）', receipt?.attempts === 1, receipt?.attempts);

    if (!tamperIdentity) {
      prefixed.check('worker 进程真的退出', workerPid ? !alive(workerPid) : false, `workerPid=${workerPid}`);
      prefixed.check('detached 后端存活（取消不连带杀后端）', daemonPid ? alive(daemonPid) : false, `daemonPid=${daemonPid}`);
    } else {
      // 身份不符时：不允许杀，但也不允许挂死；收据必须显式承认没杀掉。
      prefixed.check('身份不符时不杀（worker 仍存活）', workerPid ? alive(workerPid) : false, `workerPid=${workerPid}`);
      const stopConfirmed = attempt?.stopConfirmed ?? receipt?.stopConfirmed;
      prefixed.check('收据记 stopConfirmed:false', stopConfirmed === false, stopConfirmed);
    }

    return { items, receipt, attempt, root, workerPid, daemonPid };
  } catch (error) {
    prefixed.check('场景未抛异常', false, error.message);
    return { items, receipt: null, attempt: null, root, workerPid, daemonPid };
  }
}

export async function run() {
  const env = precheck();
  if (!env.ok) return emit({ gate: 'cancel', status: 'skipped', reason: '环境不具备，闸门不可执行', blockers: env.blockers, environment: env.facts });

  const normal = await scenario({ name: '取消', taskId: 'gate-cancel-task', runId: 'gate-cancel-run', tamperIdentity: false, env });
  const mismatch = await scenario({ name: '身份不符', taskId: 'gate-cancel-mismatch-task', runId: 'gate-cancel-mismatch-run', tamperIdentity: true, env });

  const items = [...normal.items, ...mismatch.items];
  const receipt = normal.receipt;
  const attempt = normal.attempt;
  const contractMissing = [];
  if (receipt && receipt.backend === undefined) contractMissing.push('收据缺少 backend 观测投影（provider/state/observedAt）');
  if (receipt && attempt && attempt.stopConfirmed === undefined && receipt.stopConfirmed === undefined) contractMissing.push('收据缺少 stopConfirmed（kill 失败必须显式记录）');

  for (const finished of [normal, mismatch]) {
    killTree(finished.workerPid);
    killTree(finished.daemonPid);
  }

  // control 用于闸门 4 判定「本次实际用了哪种传输」，缺失即视为契约未实现。
  return emit({ gate: 'cancel', ...decide(items, contractMissing), checks: items, root: normal.root, environment: env.facts, control: receipt?.control ?? null });
}

if (isMain(import.meta.url)) {
  const result = await run();
  process.exitCode = exitCodeOf(result.status);
}
