// 三个闸门的汇总入口：全部 passed 才退出 0。
// 退出码：0 = 全部通过；1 = 有闸门失败；2 = 存在 skipped/blocked（环境不足或契约未实现，不能算通过）。
// 并发争用闸门（contention）依赖已删除的冻结 BrowserRuntime，随之移除。
import { emit, exitCodeOf, STATUS } from './lib.mjs';
import { run as cancel } from './gate-cancel.mjs';
import { run as watchdog } from './gate-watchdog.mjs';
import { run as transport } from './gate-transport.mjs';

const GATES = [
  ['cancel', cancel],
  ['watchdog', watchdog],
  ['transport', transport],
];

// 每个闸门自己会 emit 一次；汇总时静音，只保留聚合结果，避免输出两份互相矛盾的结论。
const results = [];
for (const [name, gate] of GATES) {
  const originalLog = console.log;
  console.log = () => {};
  let result;
  try { result = await gate(); }
  catch (error) { result = { gate: name, status: STATUS.failed, reason: error.message }; }
  finally { console.log = originalLog; }
  results.push({ gate: name, status: result.status, reason: result.reason, failed: (result.checks ?? []).filter(item => !item.ok).map(item => item.name) });
}

const aggregateStatus = results.every(item => item.status === STATUS.passed)
  ? STATUS.passed
  : results.some(item => item.status === STATUS.failed) ? STATUS.failed : STATUS.blocked;

const summary = emit({
  gate: 'all',
  status: aggregateStatus,
  gates: results,
  note: 'skipped/blocked 不算通过：环境不足用 skipped，契约未实现用 blocked',
});
process.exitCode = exitCodeOf(summary.status);
