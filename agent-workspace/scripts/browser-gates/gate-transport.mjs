// 闸门 4 · 传输对等。
// 只改配置不算证明：同一套取消断言必须在 pipe 与 tcp-loopback 两种传输下都成立，
// 并且收据里能读出本次实际使用的传输（否则「可切换」不可观测）。
import { assertions, decide, emit, exitCodeOf, isMain, precheck } from './lib.mjs';

const MODES = ['pipe', 'tcp-loopback'];

/** 复用闸门 1 的执行体，屏蔽它自己的 JSON 输出。 */
async function runCancelQuietly(mode) {
  const previous = process.env.WORKPI_CONTROL_TRANSPORT;
  process.env.WORKPI_CONTROL_TRANSPORT = mode;
  const originalLog = console.log;
  console.log = () => {};
  try {
    const { run: cancelGate } = await import('./gate-cancel.mjs');
    return await cancelGate();
  } finally {
    console.log = originalLog;
    if (previous === undefined) delete process.env.WORKPI_CONTROL_TRANSPORT; else process.env.WORKPI_CONTROL_TRANSPORT = previous;
  }
}

export async function run() {
  const env = precheck();
  if (!env.ok) return emit({ gate: 'transport', status: 'skipped', reason: '环境不具备，闸门不可执行', blockers: env.blockers, environment: env.facts });

  const { items, check } = assertions();
  const results = {};
  try {
    for (const mode of MODES) results[mode] = await runCancelQuietly(mode);

    for (const mode of MODES) {
      const result = results[mode];
      check(`${mode}：取消闸门未跳过`, result.status !== 'skipped', result.status);
      check(`${mode}：取消断言通过`, result.status === 'passed', result.status === 'passed' ? undefined : (result.reason ?? (result.checks ?? []).filter(item => !item.ok).map(item => item.name).join('、')));
    }

    const missingTransport = MODES.filter(mode => results[mode]?.control?.transport === undefined);
    const contractMissing = missingTransport.length
      ? [`收据缺少 control.transport（${missingTransport.join('、')}）`, '运行时需读取 WORKPI_CONTROL_TRANSPORT=pipe|tcp-loopback']
      : [];
    if (!contractMissing.length) {
      for (const mode of MODES) check(`${mode}：收据传输与配置一致`, results[mode].control.transport === mode, results[mode].control.transport);
    }

    return emit({ gate: 'transport', ...decide(items, contractMissing), checks: items, modes: MODES, environment: env.facts });
  } catch (error) {
    check('传输对等流程未抛异常', false, error.message);
    return emit({ gate: 'transport', status: 'failed', reason: error.message, checks: items, environment: env.facts });
  }
}

if (isMain(import.meta.url)) {
  const result = await run();
  process.exitCode = exitCodeOf(result.status);
}
