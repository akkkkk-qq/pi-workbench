import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { DeliveryProtocol } from '../src/delivery-protocol.ts';
import { GoalOrchestrator } from '../src/goal-orchestrator.ts';
import { HerdrClient } from '../src/herdr.ts';
import { EvidenceRunner } from '../src/evidence-runner.ts';
import { observeProcessIdentity, provedGone, type ProcessProbe } from '../src/process-identity.ts';

const RECORDED = '2026-09-30T14:44:54.1026132Z';
const PID = 4242;

/** A probe is injected so the tests never depend on a real PID on this machine. */
function probeOf(answer: { exists: boolean; creationTime: string | null }): ProcessProbe {
  return { inspect: () => answer };
}

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'goal-terminate-'));
  const dbPath = join(root, 'state.db');
  const protocol = new DeliveryProtocol(dbPath);
  const goal = protocol.createGoal({ title: '提醒报告', instruction: '核对未完成事项', acceptance: [{ text: '报告存在' }] });
  const started = protocol.startRun(goal.id, 'pi-runner', root);
  const runId = started.activeRunId!;
  const stateRoot = join(root, 'runs');
  const orchestrator = new GoalOrchestrator(protocol, new HerdrClient(), root, stateRoot, new EvidenceRunner());
  const coderDir = join(stateRoot, goal.id, runId, 'coder');
  mkdirSync(coderDir, { recursive: true });
  writeFileSync(join(coderDir, 'request.json'), JSON.stringify({ taskId: goal.id, runId, phase: 'coder' }));
  writeFileSync(join(coderDir, 'process.json'), JSON.stringify({ taskId: goal.id, runId, identity: { pid: PID, creationTime: RECORDED }, startedAt: RECORDED }));
  return { root, dbPath, protocol, goal, runId, stateRoot, orchestrator, coderDir };
}

function auditEvents(dbPath: string, goalId: string) {
  const db = new DatabaseSync(dbPath);
  try {
    return db.prepare('SELECT type,details_json FROM delivery_events WHERE goal_id=? ORDER BY id').all(goalId) as unknown as Array<{ type: string; details_json: string }>;
  } finally { db.close(); }
}

test('人工结束核实进程身份、保留不确定结论、且不补造退出收据', () => {
  const s = setup();
  try {
    const ended = s.orchestrator.terminateUnproven(s.goal.id, '人工核查：主机已重启，PID 不复存在；coder 目录没有 result.json', probeOf({ exists: false, creationTime: null }));
    assert.equal(ended.status, 'abandoned');
    assert.equal(s.protocol.getActiveRun(s.goal.id).status, 'abandoned');
    // The whole point: no exit receipt is manufactured, so the outcome stays unknown.
    assert.equal(existsSync(join(s.coderDir, 'result.json')), false);
    const record = JSON.parse(readFileSync(join(s.stateRoot, s.goal.id, s.runId, 'termination.json'), 'utf8'));
    assert.equal(record.exitReceipt, 'absent');
    assert.equal(record.decidedBy, 'operator');
    assert.equal(record.identity[0].state, 'gone');
    const events = auditEvents(s.dbPath, s.goal.id);
    const event = events.find(item => item.type === 'abandoned_unproven_exit');
    assert.ok(event, 'audit event missing');
    assert.match(event.details_json, /人工核查/);
    assert.equal(s.orchestrator.convergence(s.goal.id).verdict.action, 'dead');
    // It is terminal, but it is not a success and not a verified cancellation.
    assert.notEqual(ended.status, 'accepted');
    assert.notEqual(ended.status, 'cancelled');
  } finally { s.protocol.close(); }
});

test('PID 被别的进程占用时按“已退出”处理，并记进审计证据', () => {
  const s = setup();
  try {
    const ended = s.orchestrator.terminateUnproven(s.goal.id, 'PID 已被复用，原进程已不在', probeOf({ exists: true, creationTime: '2026-10-02T05:00:00.000Z' }));
    assert.equal(ended.status, 'abandoned');
    const record = JSON.parse(readFileSync(join(s.stateRoot, s.goal.id, s.runId, 'termination.json'), 'utf8'));
    assert.equal(record.identity[0].state, 'pid_reused');
  } finally { s.protocol.close(); }
});

test('取消对账用进程身份而不是租约过期推断停止', () => {
  const s = setup();
  try {
    s.protocol.requestCancellation(s.goal.id);
    const alive = new GoalOrchestrator(s.protocol, new HerdrClient(), s.root, s.stateRoot,
      new EvidenceRunner(), probeOf({ exists: true, creationTime: RECORDED }));
    assert.equal(alive.convergence(s.goal.id).verdict.issue, 'cancellation_worker_alive');
    assert.equal(alive.convergence(s.goal.id).input.terminationEligible, false);

    const unknown = new GoalOrchestrator(s.protocol, new HerdrClient(), s.root, s.stateRoot,
      new EvidenceRunner(), probeOf({ exists: true, creationTime: null }));
    assert.equal(unknown.convergence(s.goal.id).verdict.issue, 'cancellation_identity_unknown');

    const stopped = new GoalOrchestrator(s.protocol, new HerdrClient(), s.root, s.stateRoot,
      new EvidenceRunner(), probeOf({ exists: false, creationTime: null }));
    assert.equal(stopped.convergence(s.goal.id).verdict.issue, 'cancellation_missing_receipts_terminable');
    assert.equal(stopped.convergence(s.goal.id).input.terminationEligible, true);
  } finally { s.protocol.close(); }
});

test('部分取消收据继续等迟到证据，且不能成为人工终止建议', () => {
  const s = setup();
  try {
    // 数据库已有提交证据，但退出收据随后丢失：取消仍须等迟到收据，不能按未执行结束。
    const artifact = join(s.root, 'report.md');
    writeFileSync(artifact, 'report');
    const bytes = readFileSync(artifact);
    const resultPath = join(s.coderDir, 'result.json');
    writeFileSync(resultPath, JSON.stringify({ taskId: s.goal.id, runId: s.runId, phase: 'coder', reason: 'goal_complete',
      exitCode: 0, identity: { pid: PID, creationTime: RECORDED },
      business: { taskId: s.goal.id, runId: s.runId, reason: 'goal_complete', summary: 'report', artifacts: [artifact] },
      artifacts: [{ path: artifact, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }] }));
    s.protocol.submitRun(s.goal.id, s.runId, { summary: 'report', artifacts: [artifact], runnerReceipt: resultPath });
    rmSync(resultPath);
    s.protocol.requestCancellation(s.goal.id);
    const orchestrator = new GoalOrchestrator(s.protocol, new HerdrClient(), s.root, s.stateRoot,
      new EvidenceRunner(), probeOf({ exists: false, creationTime: null }));
    const state = orchestrator.convergence(s.goal.id);
    assert.equal(state.verdict.issue, 'cancellation_partial_receipts');
    assert.deepEqual(state.input.missingReceiptPhases, ['coder']);
    assert.equal(state.input.terminationEligible, false);
  } finally { s.protocol.close(); }
});

test('进程仍在运行时拒绝人工结束', () => {
  const s = setup();
  try {
    assert.throws(() => s.orchestrator.terminateUnproven(s.goal.id, '看起来挂了', probeOf({ exists: true, creationTime: RECORDED })), /进程仍在运行/);
    assert.equal(s.protocol.getGoal(s.goal.id).status, 'running');
    assert.equal(existsSync(join(s.stateRoot, s.goal.id, s.runId, 'termination.json')), false);
  } finally { s.protocol.close(); }
});

test('无法核实进程身份时拒绝结束，不把未知当已退出', () => {
  const s = setup();
  try {
    // Recorded identity without a birth time cannot be compared with the live PID.
    writeFileSync(join(s.coderDir, 'process.json'), JSON.stringify({ taskId: s.goal.id, runId: s.runId, identity: { pid: PID, creationTime: null } }));
    assert.throws(() => s.orchestrator.terminateUnproven(s.goal.id, '不清楚', probeOf({ exists: true, creationTime: RECORDED })), /无法核实进程身份/);
    // A probe that cannot answer at all is treated the same way.
    assert.throws(() => s.orchestrator.terminateUnproven(s.goal.id, '不清楚', { inspect: () => { throw Error('powershell unavailable'); } }), /无法核实进程身份/);
    assert.equal(s.protocol.getGoal(s.goal.id).status, 'running');
  } finally { s.protocol.close(); }
});

test('缺少进程身份记录时拒绝结束', () => {
  const s = setup();
  try {
    const path = join(s.coderDir, 'process.json');
    writeFileSync(path, JSON.stringify({ taskId: s.goal.id, runId: s.runId }));
    assert.throws(() => s.orchestrator.terminateUnproven(s.goal.id, '无身份', probeOf({ exists: false, creationTime: null })), /缺少 identity/);
  } finally { s.protocol.close(); }
});

test('已有退出收据时拒绝人工结束，不能把失败洗成未知', () => {
  const s = setup();
  try {
    writeFileSync(join(s.coderDir, 'result.json'), JSON.stringify({ taskId: s.goal.id, runId: s.runId, phase: 'coder', reason: 'timeout', exitCode: 1, identity: { pid: PID, creationTime: RECORDED } }));
    assert.throws(() => s.orchestrator.terminateUnproven(s.goal.id, '有收据', probeOf({ exists: false, creationTime: null })), /已有退出收据/);
    assert.equal(s.protocol.getGoal(s.goal.id).status, 'running');
  } finally { s.protocol.close(); }
});

test('没有任何启动记录时指向“未执行”关闭路径', () => {
  const s = setup();
  try {
    rmSync(join(s.coderDir, 'request.json'));
    assert.throws(() => s.orchestrator.terminateUnproven(s.goal.id, '没启动过', probeOf({ exists: false, creationTime: null })), /没有任何启动记录/);
  } finally { s.protocol.close(); }
});

test('重复处理被拒绝，且不产生第二条审计记录', () => {
  const s = setup();
  try {
    s.orchestrator.terminateUnproven(s.goal.id, '第一次人工结束', probeOf({ exists: false, creationTime: null }));
    assert.throws(() => s.orchestrator.terminateUnproven(s.goal.id, '第二次人工结束', probeOf({ exists: false, creationTime: null })), /不能按“退出未证实”结束/);
    const events = auditEvents(s.dbPath, s.goal.id).filter(item => item.type === 'abandoned_unproven_exit');
    assert.equal(events.length, 1);
  } finally { s.protocol.close(); }
});

test('迟到结果在人工结束后不能被当成成功提交', () => {
  const s = setup();
  try {
    s.orchestrator.terminateUnproven(s.goal.id, '退出未证实', probeOf({ exists: false, creationTime: null }));
    assert.throws(() => s.protocol.submitRun(s.goal.id, s.runId, { runnerReceipt: join(s.coderDir, 'result.json'), summary: 'late', artifacts: [] }), /只能提交当前正在运行的 run/);
    assert.throws(() => s.protocol.recordAcceptanceForFixture(s.goal.id, true, 'late acceptance'), /尚未处于待验收状态/);
    assert.equal(s.protocol.getGoal(s.goal.id).status, 'abandoned');
  } finally { s.protocol.close(); }
});

test('重启后人工结束状态保持终态，不会被取消或恢复改写', () => {
  const s = setup();
  const dbPath = s.dbPath;
  const stateRoot = s.stateRoot;
  let reopened: DeliveryProtocol | undefined;
  try {
    s.orchestrator.terminateUnproven(s.goal.id, '重启前人工结束', probeOf({ exists: false, creationTime: null }));
    s.protocol.close();
    reopened = new DeliveryProtocol(dbPath);
    const orchestrator = new GoalOrchestrator(reopened, new HerdrClient(), s.root, stateRoot, new EvidenceRunner());
    assert.equal(reopened.getGoal(s.goal.id).status, 'abandoned');
    assert.equal(reopened.getActiveRun(s.goal.id).status, 'abandoned');
    assert.equal(orchestrator.convergence(s.goal.id).verdict.action, 'dead');
    assert.throws(() => reopened!.requestCancellation(s.goal.id), /没有可取消的活动运行/);
    assert.throws(() => reopened!.closeUnprovenRun(s.goal.id, s.runId, '再关一次'), /不需要关闭/);
    assert.rejects(async () => orchestrator.recover(s.goal.id));
    // still no receipt after a restart
    assert.equal(existsSync(join(s.coderDir, 'result.json')), false);
  } finally { reopened?.close(); }
});

test('进程身份观测本身区分 存活/已退出/PID复用/不可核实', () => {
  const claimed = { pid: PID, creationTime: RECORDED };
  assert.deepEqual(observeProcessIdentity(claimed, probeOf({ exists: false, creationTime: null })).state, 'gone');
  assert.deepEqual(observeProcessIdentity(claimed, probeOf({ exists: true, creationTime: RECORDED })).state, 'same_process_alive');
  assert.deepEqual(observeProcessIdentity(claimed, probeOf({ exists: true, creationTime: '2026-10-02T05:00:00.000Z' })).state, 'pid_reused');
  assert.deepEqual(observeProcessIdentity(claimed, probeOf({ exists: true, creationTime: null })).state, 'unverifiable');
  assert.deepEqual(observeProcessIdentity({ pid: 0, creationTime: RECORDED }, probeOf({ exists: false, creationTime: null })).state, 'unverifiable');
  // The equivalent instant written differently still counts as the same process.
  assert.equal(observeProcessIdentity(claimed, probeOf({ exists: true, creationTime: '2026-09-30T14:44:54.102Z' })).state, 'same_process_alive');
  assert.equal(provedGone(observeProcessIdentity(claimed, probeOf({ exists: true, creationTime: '2026-10-02T05:00:00.000Z' }))), true);
  assert.equal(provedGone(observeProcessIdentity(claimed, probeOf({ exists: true, creationTime: RECORDED }))), false);
});
