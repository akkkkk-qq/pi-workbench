import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canCloseUnproven, classifyGoal, type ConvergenceInput } from '../src/convergence.ts';

function input(overrides: Partial<ConvergenceInput> = {}): ConvergenceInput {
  return {
    status: 'running',
    runStatus: 'running',
    runAgent: 'pi-runner',
    hasRunnerReceipt: false,
    hasStoredRunEvidence: false,
    hasLaunchEvidence: false,
    executionOwned: false,
    cancellationProcessState: 'not_applicable',
    missingReceiptPhases: [],
    terminationEligible: false,
    reworkCount: 0,
    maxReworks: 2,
    ...overrides,
  };
}

test('terminal and healthy-looking states converge without human work', () => {
  assert.equal(classifyGoal(input({ status: 'delivered' })).action, 'dead');
  assert.equal(classifyGoal(input({ status: 'cancelled' })).action, 'dead');
  assert.equal(classifyGoal(input({ status: 'planning' })).action, 'continue');
  assert.equal(classifyGoal(input({ status: 'executed' })).action, 'continue');
  assert.equal(classifyGoal(input({ status: 'accepted' })).action, 'continue');
  assert.equal(classifyGoal(input({ status: 'verifying' })).action, 'continue');
});

test('cancellation classification follows receipts and process evidence without trusting lease expiry', () => {
  assert.equal(classifyGoal(input({ status: 'cancelling', hasLaunchEvidence: true, hasRunnerReceipt: true })).issue, 'cancellation_receipts_ready');

  // 只有已提交证据、没有退出收据：仍缺 Coder 收据，不能确认取消。
  const partial = classifyGoal(input({ status: 'cancelling', hasLaunchEvidence: true, hasStoredRunEvidence: true,
    missingReceiptPhases: ['coder'], cancellationProcessState: 'stopped' }));
  assert.equal(partial.issue, 'cancellation_partial_receipts');
  assert.match(partial.reason, /Coder/);
  assert.equal(classifyGoal(input({ status: 'cancelling', executionOwned: true,
    hasLaunchEvidence: true, missingReceiptPhases: ['coder'] })).issue, 'cancellation_waiting');
  assert.equal(classifyGoal(input({ status: 'cancelling', hasLaunchEvidence: true,
    missingReceiptPhases: ['coder'], cancellationProcessState: 'alive' })).issue, 'cancellation_worker_alive');
  // An expired/absent lease alone is not stop evidence.
  assert.equal(classifyGoal(input({ status: 'cancelling', hasLaunchEvidence: true,
    missingReceiptPhases: ['coder'], cancellationProcessState: 'unknown' })).issue, 'cancellation_identity_unknown');
  const terminable = classifyGoal(input({ status: 'cancelling', hasLaunchEvidence: true,
    missingReceiptPhases: ['coder'], cancellationProcessState: 'stopped', terminationEligible: true }));
  assert.equal(terminable.issue, 'cancellation_missing_receipts_terminable');
  assert.equal(terminable.action, 'needs_human');
});

test('a legacy Herdr run is never treated as progressing', () => {
  // Regression: these were silently skipped by the monitor and stayed `running` for days.
  const verdict = classifyGoal(input({ runAgent: 'coder-76504038', status: 'running' }));
  assert.equal(verdict.action, 'needs_human');
  assert.match(verdict.reason, /非 pi-runner/);
});

test('an interrupted pi-runner run needs a human unless nothing was ever launched', () => {
  assert.equal(classifyGoal(input({ hasLaunchEvidence: false })).action, 'retry');
  assert.equal(classifyGoal(input({ hasLaunchEvidence: true })).action, 'needs_human');
  assert.equal(classifyGoal(input({ executionOwned: true, hasLaunchEvidence: true })).action, 'continue');
  assert.equal(classifyGoal(input({ hasRunnerReceipt: true })).action, 'continue');
});

test('blocked, reconciliation and exhausted rework all demand a decision', () => {
  assert.equal(classifyGoal(input({ status: 'blocked' })).action, 'needs_human');
  assert.equal(classifyGoal(input({ status: 'needs_reconciliation' })).action, 'needs_human');
  assert.equal(classifyGoal(input({ status: 'verifying' })).action, 'continue');
  assert.equal(classifyGoal(input({ status: 'rework', reworkCount: 1, maxReworks: 2 })).action, 'continue');
  assert.equal(classifyGoal(input({ status: 'rework', reworkCount: 2, maxReworks: 2 })).action, 'needs_human');
});

test('an unknown status fails towards a human, never towards autonomous work', () => {
  assert.equal(classifyGoal(input({ status: 'something_new' })).action, 'needs_human');
});

test('only a provably unexecuted run may be closed as unproven', () => {
  assert.equal(canCloseUnproven(input()).ok, true);
  assert.equal(canCloseUnproven(input({ runAgent: 'coder-76504038' })).ok, true);
  assert.equal(canCloseUnproven(input({ executionOwned: true })).ok, false);
  assert.equal(canCloseUnproven(input({ hasRunnerReceipt: true })).ok, false);
  assert.equal(canCloseUnproven(input({ hasLaunchEvidence: true })).ok, false);
  assert.equal(canCloseUnproven(input({ hasLaunchEvidence: true, runAgent: 'coder-x' })).ok, false);
  assert.equal(canCloseUnproven(input({ status: 'cancelled' })).ok, false);
});

// 派发认领记录（对齐作者 task_protocol.py 的 runner_started + command_hash）。
// 认领写在同一事务内、早于任何进程启动，因此它一旦存在就不能再声称「从未启动」。
test('a claimed dispatch is never treated as never launched', () => {
  // 只有认领记录、还没有 request.json：崩溃正好落在「已认领、未落盘」窗口。
  const claimed = classifyGoal(input({ hasLaunchClaim: true, hasLaunchEvidence: false }));
  assert.equal(claimed.action, 'needs_human');
  assert.equal(claimed.issue, 'run_interrupted');
  assert.match(claimed.reason, /已认领/);

  // 认领 + 启动证据同时存在，结论一样是转人工，不会因为缺 request.json 而重跑。
  assert.equal(classifyGoal(input({ hasLaunchClaim: true, hasLaunchEvidence: true })).action, 'needs_human');

  // 无认领、无启动证据才是安全重跑。
  assert.equal(classifyGoal(input({ hasLaunchClaim: false, hasLaunchEvidence: false })).action, 'retry');

  // 认领存在时不得按「未执行」关闭目标。
  assert.equal(canCloseUnproven(input({ hasLaunchClaim: true })).ok, false);
  assert.match(canCloseUnproven(input({ hasLaunchClaim: true })).reason, /已认领/);
});
