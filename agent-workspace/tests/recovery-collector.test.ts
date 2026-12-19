import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DeliveryProtocol } from '../src/delivery-protocol.ts';
import { collectRecoveryAssessment, collectRecoveryAssessmentAsync, type RecoveryCollectorOptions } from '../src/recovery-assessment.ts';
import { diffBaseline } from '../src/run-files.mjs';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'recovery-collector-'));
  const workspace = join(root, 'project');
  mkdirSync(workspace);
  const protocol = new DeliveryProtocol(join(root, 'state.db'));
  const goal = protocol.createGoal({ title: 'collector', instruction: '补齐文件', acceptance: [{ text: '内容完整' }] });
  const runId = protocol.startRun(goal.id, 'pi-runner', workspace, [], undefined, { budgetMs: 1200 }).activeRunId!;
  const dir = join(root, 'runs', goal.id, runId, 'coder');
  mkdirSync(dir, { recursive: true });
  const file = join(workspace, 'partial.txt');
  writeFileSync(file, 'original');
  const identity = { pid: 2147483645, creationTime: '2026-10-28T01:00:00.000Z' };
  const save = (name: string, value: unknown) => writeFileSync(join(dir, name), JSON.stringify(value));
  save('request.json', { taskId: goal.id, runId, phase: 'coder', timeoutMs: 1200 });
  save('result.json', { taskId: goal.id, runId, phase: 'coder', reason: 'timeout', process: 'timeout',
    exitCode: 1, identity, business: null, artifacts: [] });
  save('process.json', { taskId: goal.id, runId, identity });
  save('supervisor.json', { taskId: goal.id, runId, identity: { ...identity, pid: 2147483646 } });
  save('drift.json', diffBaseline({}, { [file]: hash('original') }));
  protocol.recordRunIssue(goal.id, runId, 'timeout');
  const options: RecoveryCollectorOptions = { protocol, stateRoot: join(root, 'runs'), goalId: goal.id,
    processProbe: { inspect: () => ({ exists: false, creationTime: null }) }, descendantProbe: { list: () => [] } };
  const assess = (overrides: Partial<RecoveryCollectorOptions> = {}) => collectRecoveryAssessment({ ...options, ...overrides });
  const register = () => {
    const assessment = assess();
    assert.equal(assessment.action, 'handoff-check');
    const report = { version: 1 as const, goalId: goal.id, parentRunId: runId, fingerprint: assessment.fingerprint,
      findings: '原文件可用', completed: ['partial.txt'], missing: ['final'], unknown: [], nextInstruction: '补齐 final',
      inheritance: assessment.partialFiles, parentFiles: assessment.partialFiles, externalEffects: 'none' as const, workspace };
    return protocol.registerContinuation(goal.id, runId, { fingerprint: assessment.fingerprint, report, timeoutMs: 1200,
      revalidate: () => { const fresh = assess(); return { fingerprint: fresh.fingerprint, executable: fresh.executable, blockers: fresh.blockers }; } });
  };
  return { root, protocol, goal, runId, dir, file, options, save, assess, register,
    close: () => { protocol.close(); rmSync(root, { recursive: true, force: true }); } };
}

test('父进程已退出仍核对直接子进程；探针失败与缺失保留未知', () => {
  const f = fixture();
  try {
    for (const descendantProbe of [
      { list: () => [{ pid: 55555, creationTime: null }] },
      { list: () => { throw Error('CIM unavailable'); } },
      undefined,
    ]) {
      const assessment = f.assess({ descendantProbe });
      assert.equal(assessment.action, 'await-stop-proof');
      assert.equal(assessment.executable, false);
      assert.ok(assessment.blockers.some(text => text.includes('子进程')));
    }
    const unknown = f.assess({ processProbe: { inspect() { throw Error('process unknown'); } } });
    assert.equal(unknown.action, 'await-stop-proof');
    assert.equal(unknown.executable, false);
  } finally { f.close(); }
});

test('真实 drift.changed 的 after 哈希进入继承成果；PID 复用不改变停止指纹', () => {
  const f = fixture();
  try {
    f.save('drift.json', diffBaseline({ [f.file]: hash('before') }, { [f.file]: hash('original') }));
    const gone = f.assess();
    assert.equal(gone.partialFiles.length, 1);
    assert.equal(gone.partialFiles[0].sha256, hash('original'));
    const reused = f.assess({ processProbe: { inspect: () => ({ exists: true, creationTime: '2026-10-28T02:00:00.000Z' }) } });
    assert.equal(reused.action, 'handoff-check');
    assert.equal(reused.fingerprint, gone.fingerprint);
  } finally { f.close(); }
});

test('启动复核只忽略本人租约；登记意图不改变指纹且启动预算门禁仍有效', () => {
  const f = fixture();
  try {
    const before = f.assess();
    f.register();
    const token = 'collector-owner';
    assert.ok(f.protocol.acquireExecution(f.goal.id, token));
    const fresh = f.assess({ continuationStartToken: token });
    assert.equal(fresh.action, 'handoff-check');
    assert.equal(fresh.fingerprint, before.fingerprint);
    assert.equal(f.assess({ continuationStartToken: 'other-owner' }).executable, false);
    assert.throws(() => f.protocol.startRun(f.goal.id, 'pi-runner', join(f.root, 'project')), /启动前.*核查/);
    const started = f.protocol.startRun(f.goal.id, 'pi-runner', join(f.root, 'project'), [], undefined, {
      revalidateContinuation: () => ({ fingerprint: fresh.fingerprint, executable: fresh.executable, blockers: fresh.blockers }),
    });
    assert.notEqual(started.activeRunId, f.runId);
    assert.equal(f.protocol.recoverySupport(f.goal.id).spentMs, 1200);
    assert.equal(f.protocol.recoverySupport(f.goal.id).count, 1);
    f.protocol.releaseExecution(f.goal.id, token);
  } finally { f.close(); }
});

for (const mode of ['missing-identity', 'mismatched-identity', 'missing-exit'] as const) {
  test(`矛盾超时收据阻止核查续作 ${mode}`, () => {
    const f = fixture();
    try {
      const receipt = JSON.parse(readFileSync(join(f.dir, 'result.json'), 'utf8'));
      if (mode === 'missing-identity') receipt.identity = null;
      if (mode === 'mismatched-identity') receipt.identity.pid = process.pid;
      if (mode === 'missing-exit') { receipt.exitCode = null; receipt.signal = null; }
      f.save('result.json', receipt);
      assert.equal(f.assess().executable, false);
      assert.notEqual(f.assess().action, 'handoff-check');
      assert.equal(f.protocol.getGoal(f.goal.id).activeRunId, f.runId);
    } finally { f.close(); }
  });
}

test('异步快照后重读身份，快照外新 PID 保留未知', async () => {
  const f = fixture();
  try {
    const first = await collectRecoveryAssessmentAsync(f.options);
    assert.equal(first.action, 'handoff-check');
    assert.equal(first.fingerprint, f.assess().fingerprint);
    const changed = await collectRecoveryAssessmentAsync({ ...f.options, onSnapshot: () => {
      f.save('supervisor.json', { taskId: f.goal.id, runId: f.runId,
        identity: { pid: process.pid, creationTime: '2026-10-28T01:00:00.000Z' } });
    } });
    assert.equal(changed.action, 'await-stop-proof');
    assert.equal(changed.executable, false);
    assert.ok(changed.blockers.some(text => /快照|不属于/.test(text)));
  } finally { f.close(); }
});
