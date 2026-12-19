import { spawn } from 'node:child_process';
import { createWorkerPresentation } from './worker-presentation.mjs';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// 可见宿主仅报告执行活动；原监督器继续持有退出和产物证据。
const dir = process.argv[2];
const request = JSON.parse(readFileSync(join(dir, 'request.json'), 'utf8'));
const host = JSON.parse(readFileSync(join(dir, 'herdr-host.json'), 'utf8'));
if (host.taskId !== request.taskId || host.runId !== request.runId || host.phase !== request.phase) {
  throw Error('Herdr host identity mismatch');
}
const presentation = createWorkerPresentation(request, host);
void presentation.start();
console.log(`Goal ${request.taskId} / run ${request.runId} / ${request.phase}: executing`);
const supervisor = spawn(process.execPath, [fileURLToPath(new URL('./run-supervisor.mjs', import.meta.url)), dir],
  { cwd: request.cwd, windowsHide: true, stdio: 'ignore', env: { ...process.env, PI_AGENT_WORKSPACE_ROLE: 'worker' } });
supervisor.once('error', error => { clearInterval(timer); console.error(error.message); process.exitCode = 1; void presentation.finish(null); });
supervisor.once('spawn', () => writeFileSync(join(dir, 'host-started.json'),
  JSON.stringify({ taskId: request.taskId, runId: request.runId, phase: request.phase, supervisorPid: supervisor.pid }), { flag: 'wx' }));
const offsets = new Map();
const display = () => {
  for (const name of ['stdout.log', 'stderr.log']) {
    const path = join(dir, name);
    if (!existsSync(path)) continue;
    const bytes = readFileSync(path);
    const offset = offsets.get(name) ?? 0;
    if (bytes.length > offset) process.stdout.write(bytes.subarray(offset));
    offsets.set(name, bytes.length);
  }
};
const timer = setInterval(display, 1000);
supervisor.once('exit', async code => {
  clearInterval(timer);
  display();
  console.log(existsSync(join(dir, 'result.json'))
    ? '\nExecution receipt saved. Goal acceptance and delivery are separate; check /goalstatus.'
    : '\nExecution outcome unknown: receipt missing. Reconciliation required.');
  let receipt = null;
  try { receipt = JSON.parse(readFileSync(join(dir, 'result.json'), 'utf8')); } catch {}
  await presentation.finish(receipt);
  process.exitCode = code ?? 1;
});
