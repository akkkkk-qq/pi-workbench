import cp from 'node:child_process';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';

const dir = process.argv[2];
const spec = JSON.parse(readFileSync(join(dir, 'request.json'), 'utf8'));
const originalSpawn = cp.spawn;
const originalExecFileSync = cp.execFileSync;
const workers = new Map();
const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
let attempt = 0;

cp.spawn = function (command, args, options) {
  const child = originalSpawn(command, args, options);
  if (command === spec.command && options?.env?.TASK_RESULT_PATH === spec.businessPath && child.pid) {
    workers.set(child.pid, ++attempt);
  }
  return child;
};
cp.execFileSync = function (file, args, options) {
  const match = /Get-Process -Id (\d+)/.exec(Array.isArray(args) ? args.join(' ') : '');
  const pid = match ? Number(match[1]) : undefined;
  const currentAttempt = workers.get(pid);
  if (String(file).toLowerCase() === 'powershell.exe' && currentAttempt) {
    const counterPath = join(dir, 'worker-counter.txt');
    const deadline = Date.now() + 30_000;
    const needsResult = process.env.RUN_CHAIN_DELAY_WORKER === 'ok' || currentAttempt > 1;
    while (!existsSync(counterPath) || Number(readFileSync(counterPath, 'utf8')) !== currentAttempt
      || (needsResult && !existsSync(spec.businessPath))) {
      if (Date.now() >= deadline) throw Error('Delayed identity probe did not observe worker output');
      pause(10);
    }
    pause(1400);
    appendFileSync(join(dir, 'identity-probe.jsonl'), JSON.stringify({
      pid, attempt: currentAttempt, counter: Number(readFileSync(counterPath, 'utf8')),
      resultPresent: existsSync(spec.businessPath), delayMs: 1400,
    }) + '\n');
  }
  return originalExecFileSync(file, args, options);
};
syncBuiltinESMExports();
