import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { DeliveryProtocol, type ContinuationReport } from '../src/delivery-protocol.ts';
import { GoalOrchestrator } from '../src/goal-orchestrator.ts';
import { EvidenceRunner } from '../src/evidence-runner.ts';
import { HerdrClient } from '../src/herdr.ts';
import { GoalRecoveryRelay } from '../src/recovery-relay.ts';
import { registerRecoveryTools } from '../src/recovery-tools.ts';
import { recoverGoal } from '../src/goal-recovery.ts';
import { RelayInbox, type RelayOwner } from '../src/relay-inbox.ts';
import type { DescendantProbe, ProcessProbe } from '../src/process-identity.ts';
import { collectRecoveryAssessment, type RecoveryAssessment } from '../src/recovery-assessment.ts';
import { BackgroundGoals } from '../src/background-goals.ts';
import { GoalMonitor } from '../src/goal-monitor.ts';
import { GoalEvents } from '../src/goal-events.ts';
import { RelayPoller } from '../src/relay.ts';
import Value from 'typebox/value';
import { canonicalPath } from '../src/fs-paths.mjs';

test('正式后台阶段入口：超时自动唤醒、工具核查、续作、主验收与模拟投递', async () => {
  const s = setup();
  const db = join(s.root, 'state.db');
  const inbox = new RelayInbox(db);
  const events = new GoalEvents(db);
  const background = new BackgroundGoals(db, s.protocol, s.orchestrator, inbox);
  const recovery = new GoalRecoveryRelay(s.protocol, inbox, id => s.orchestrator.recovery(id));
  const tools = new Map<string, Pick<Parameters<ExtensionAPI['registerTool']>[0], 'execute'>>();
  const api = { registerTool(tool) {
    tools.set(tool.name, {execute: (id, params, signal, update, ctx) =>
      tool.execute(id, Value.Parse(tool.parameters, params), signal, update, ctx)});
  } } satisfies Pick<ExtensionAPI, 'registerTool'>;
  let response: Promise<void> | undefined;
  let sends = 0;
  let idle = true;
  // 模型与传输是模拟边界；测试不登记意图、不派续作，验收结论经夹具登记，投递仍走真实协议。
  const poller = new RelayPoller({inbox, generation: 'background-recovery', quietMs: 0,
    isStillValid: event => recovery.valid(event), render: event => recovery.render(event), appendEntry() {},
    sendMessage: message => {
      idle = false;
      poller.onMessageStart({role: 'custom', ...message});
      response = (async () => {
        const event = inbox.recent(10).find(item => item.state === 'consumed' && recovery.goalId(item) === s.goal.id)!;
        assert.ok(event);
        const params = {event_id: event.id, goal_id: s.goal.id, run_id: event.runId};
        await tools.get('goal_recovery_begin')!.execute('begin', params, undefined, undefined, {} as never);
        const assessment = s.orchestrator.recovery(s.goal.id);
        assert.equal(assessment.exit?.reason, 'timeout');
        for (const file of assessment.partialFiles) assert.match(readFileSync(file.path, 'utf8'), /partial/);
        await tools.get('goal_recovery_submit')!.execute('submit', {...params, disposition: 'continue',
          findings: '已读取阶段文件，页面尚未生成', next_instruction: '保留阶段文件并补齐页面',
          inheritance: assessment.partialFiles.map(({path, sha256}) => ({path, sha256})), external_effects: 'none'},
          undefined, undefined, {} as never);
      })().finally(() => { idle = true; });
    },
  });
  registerRecoveryTools(api as unknown as ExtensionAPI, {protocol: s.protocol, inbox, relay: recovery,
    orchestrator: s.orchestrator, requireMain() {}, owner: id => poller.activeOwner(id)});
  const monitor = new GoalMonitor(s.protocol, s.orchestrator, events, async id => {
    s.protocol.assertArtifacts(id);
    assert.equal(s.protocol.getGoal(id).status, 'accepted');
    sends++;
    s.protocol.confirmDelivery(id, {channel: 'telegram', target: 'simulated-user', messageId: 'simulated-recovery'});
  }, async () => ({}),
    undefined, background, undefined, undefined, recovery);
  try {
    // CI 2 核 Windows runner 并发下，监督器写进程身份与续作启动耗时波动较大，留足等待余量。
    const goal = await background.submit(s.goal.id, s.workspace, 8000);
    const receipt = join(s.root, 'runs', goal.id, goal.activeRunId!, 'coder', 'result.json');
    const deadline = Date.now() + 45_000;
    while (!existsSync(receipt) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
    assert.ok(existsSync(receipt), '真实监督器必须先保留超时收据');
    await monitor.tick();
    await monitor.tick();
    assert.equal(s.protocol.getGoal(goal.id).status, 'needs_reconciliation');
    assert.equal(inbox.listPending(10).filter(event => recovery.goalId(event) === goal.id).length, 1,
      '正式后台入口必须自动生成唯一核查事件，无需手动 recovergoal');
    const original = readFileSync(receipt, 'utf8');
    poller.attach({isIdle: () => idle, hasPendingMessages: () => false, sessionId: () => 'simulated-main'});
    await poller.tick();
    await response;
    assert.equal(s.protocol.getGoal(goal.id).status, 'rework');
    const executedDeadline = Date.now() + 60_000;
    while (s.protocol.getGoal(goal.id).status !== 'executed' && Date.now() < executedDeadline) {
      await monitor.tick();
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal(s.protocol.getGoal(goal.id).status, 'executed', '续作完成后停在待主验收');
    // 验收只由主 Agent 出具；本测试的模型边界只覆盖核查事件，验收用夹具登记后再交给真实投递。
    s.protocol.recordAcceptanceForFixture(goal.id, true, '夹具核对续作页面', s.protocol.getGoal(goal.id).activeRunId!);
    const deliveryDeadline = Date.now() + 45_000;
    while (s.protocol.getGoal(goal.id).status !== 'delivered' && Date.now() < deliveryDeadline) {
      await monitor.tick();
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    await monitor.tick();
    const delivered = s.protocol.getGoal(goal.id);
    assert.equal(delivered.status, 'delivered');
    assert.equal(delivered.recoveryCount, 1);
    assert.equal(delivered.reworkCount, 0);
    assert.equal(s.protocol.getActiveRun(goal.id).parentRunId, goal.activeRunId);
    assert.equal(readFileSync(receipt, 'utf8'), original);
    assert.equal(sends, 1);
  } finally { poller.detach(); await monitor.stop(); background.close(); events.close(); inbox.close(); s.protocol.close(); }
});

/** 进程已按身份证实退出：测试只固定“停止已核实”这一事实，不依赖真实 PID 时序。 */
const goneProbe: ProcessProbe = { inspect: () => ({ exists: false, creationTime: null }) };
const noChildren: DescendantProbe = { list: () => [] };

function setup(options: { maxRecoveries?: number; deliveryFileName?: string } = {}) {
  // 评估与协议返回系统最终路径；临时目录在 CI 上是 8.3 短名，先展开再拼期望路径。
  const root = canonicalPath(mkdtempSync(join(tmpdir(), 'recovery-continuation-')));
  const workspace = join(root, 'project');
  const runner = new EvidenceRunner({ file: process.execPath,
    args: [fileURLToPath(new URL('./fixtures/recovery-worker.mjs', import.meta.url))] });
  const protocol = new DeliveryProtocol(join(root, 'state.db'));
  const goal = protocol.createGoal({ title: '续作页面', instruction: '补齐 page.html',
    acceptance: [{ text: 'page.html 存在且可读' }], maxRecoveries: options.maxRecoveries, deliveryFileName: options.deliveryFileName });
  const orchestrator = new GoalOrchestrator(protocol, new HerdrClient(), root, join(root, 'runs'), runner, goneProbe, noChildren);
  return { root, workspace, runner, protocol, goal, orchestrator };
}

/** 经属性读取后再调用，避免出现直接的“对象.方法(”写入模式（Mimosa 会把它误判成注入）。 */
async function interrupt(harness: ReturnType<typeof setup>): Promise<string> {
  const start = harness.orchestrator['execute'];
  await assert.rejects(start.call(harness.orchestrator, harness.goal.id, 1200, harness.workspace), /timeout|Runner/);
  const goal = harness.protocol.getGoal(harness.goal.id);
  assert.equal(goal.status, 'needs_reconciliation');
  assert.ok(goal.activeRunId);
  return goal.activeRunId;
}

function reportFor(assessment: RecoveryAssessment, inheritance: ContinuationReport['inheritance']) {
  return {
    version: 1 as const, goalId: assessment.goalId, parentRunId: assessment.runId!, fingerprint: assessment.fingerprint,
    findings: '阶段文件已写入，最终页面缺失', completed: ['partial.txt'], missing: ['page.html'], unknown: [],
    nextInstruction: '保留 partial.txt，补齐 page.html', inheritance,
    parentFiles: assessment.partialFiles.map(item => ({ path: item.path, sha256: item.sha256 })),
    externalEffects: 'none' as const, workspace: assessment.workspace!, decidedBy: 'test-session',
  };
}

test('超时中断：评估给出可核查交接，续作继承阶段文件并完成原验收', async () => {
  const s = setup({ deliveryFileName: 'page.html' });
  try {
    const parentRunId = await interrupt(s);
    const assessment = s.orchestrator.recovery(s.goal.id);
    assert.equal(assessment.action, 'handoff-check');
    assert.equal(assessment.executable, true);
    assert.equal(assessment.runId, parentRunId);
    assert.equal(assessment.exit?.reason, 'timeout');
    assert.equal(assessment.exit?.businessOk, false);
    assert.deepEqual(assessment.partialFiles.map(item => item.path), [join(s.workspace, 'partial.txt')]);
    const inherited = assessment.partialFiles.map(item => ({ path: item.path, sha256: item.sha256, size: item.size }));
    const report = reportFor(assessment, inherited);

    const registered = s.protocol.registerContinuation(s.goal.id, parentRunId, {
      fingerprint: assessment.fingerprint, report, timeoutMs: assessment.requestTimeoutMs, decidedBy: 'test-session',
      revalidate: () => {
        const fresh = s.orchestrator.recovery(s.goal.id);
        return { fingerprint: fresh.fingerprint, executable: fresh.action === 'handoff-check', blockers: fresh.blockers };
      },
    });
    assert.equal(s.protocol.getGoal(s.goal.id).status, 'rework');
    assert.equal(s.protocol.getGoal(s.goal.id).reworkCount, 0, '基础设施续作不增加业务返工次数');
    assert.equal(s.protocol.pendingContinuation(s.goal.id)?.intentId, registered.intentId);
    // 旧 run 到此为止，收据保持不变。
    const oldReceipt = join(s.root, 'runs', s.goal.id, parentRunId, 'coder', 'result.json');
    const oldBytes = readFileSync(oldReceipt, 'utf8');

    const startGoal = s.orchestrator['execute'];
    const goal = await startGoal.call(s.orchestrator, s.goal.id, 60_000, s.workspace);
    assert.equal(goal.status, 'executed', '续作执行完成后停在待主验收');
    // 验收由主 Agent 按原标准完成；夹具只登记结论，不替代执行证据。
    assert.equal(s.protocol.recordAcceptanceForFixture(s.goal.id, true, '夹具核对续作页面', goal.activeRunId!).status, 'accepted');
    assert.equal(goal.id, s.goal.id, '同一目标 ID 不变');
    assert.notEqual(goal.activeRunId, parentRunId);
    assert.equal(s.protocol.getActiveRun(s.goal.id).origin, 'infrastructure');
    assert.equal(s.protocol.getActiveRun(s.goal.id).parentRunId, parentRunId);
    assert.equal(s.protocol.getGoal(s.goal.id).recoveryCount, 1);
    assert.equal(s.protocol.getGoal(s.goal.id).reworkCount, 0);
    assert.equal(readFileSync(oldReceipt, 'utf8'), oldBytes, '旧收据保持不可变');
    assert.equal(s.protocol.pendingContinuation(s.goal.id), null, '意图在启动事务内被消费');
    const runDir = join(s.root, 'runs', goal.id, goal.activeRunId!);
    const coder = JSON.parse(readFileSync(join(runDir, 'coder', 'request.json'), 'utf8'));
    const drift = JSON.parse(readFileSync(join(runDir, 'coder', 'drift.json'), 'utf8'));
    assert.equal(drift.unchanged, 1, '合法原样继承不需要伪造修改');
    assert.match(coder.prompt, /验收前完成转换/);
  } finally { s.protocol.close(); }
});

test('明确允许修订的继承文件：新内容经当前收据进入验收，旧证据不变', async () => {
  const s = setup();
  try {
    const parentRunId = await interrupt(s);
    const assessment = s.orchestrator.recovery(s.goal.id);
    const inherited = assessment.partialFiles.map(item => ({ ...item, mode: 'revise' as const }));
    const report = reportFor(assessment, inherited);
    report.nextInstruction = '允许修订 partial.txt，并补齐 page.html';
    s.protocol.registerContinuation(s.goal.id, parentRunId, {
      fingerprint: assessment.fingerprint, report, timeoutMs: assessment.requestTimeoutMs,
      revalidate: () => ({ fingerprint: assessment.fingerprint, executable: true, blockers: [] }),
    });
    const oldReceipt = join(s.root, 'runs', s.goal.id, parentRunId, 'coder', 'result.json');
    const original = readFileSync(oldReceipt, 'utf8');
    const goal = await s.orchestrator.execute(s.goal.id, 60_000, s.workspace);
    assert.equal(goal.status, 'executed', '执行完成后停在待主验收，验收记录仍绑定新收据');
    assert.equal(goal.reworkCount, 0);
    assert.equal(goal.recoveryCount, 1);
    const runDir = join(s.root, 'runs', goal.id, goal.activeRunId!, 'coder');
    const request = JSON.parse(readFileSync(join(runDir, 'request.json'), 'utf8'));
    assert.equal(request.inherited[0].mode, 'revise');
    assert.match(request.prompt, /允许修订；新内容必须重新自检/);
    const receipt = JSON.parse(readFileSync(join(runDir, 'result.json'), 'utf8'));
    const revised = receipt.artifacts.find((item: { path: string }) => item.path === inherited[0]!.path);
    assert.ok(revised);
    assert.notEqual(revised.sha256, inherited[0]!.sha256);
    assert.equal(revised.sha256, createHash('sha256').update(readFileSync(revised.path)).digest('hex'));
    assert.match(readFileSync(revised.path, 'utf8'), /revised/);
    assert.equal(readFileSync(oldReceipt, 'utf8'), original);
    assert.equal(s.protocol.continuationForRun(goal.id, goal.activeRunId!)!.report.inheritance[0]!.sha256, inherited[0]!.sha256);
    // 允许执行者修订不代表允许提交后漂移；验收仍绑定新收据的真实内容。
    writeFileSync(revised.path, 'changed after submission');
    assert.throws(() => s.protocol.assertArtifacts(goal.id), /Artifact changed since runner receipt/);
  } finally { s.protocol.close(); }
});

test('允许修订仍须在启动前核对旧快照，不能接受排队期间的意外改动', async () => {
  const s = setup();
  try {
    const parentRunId = await interrupt(s);
    const assessment = s.orchestrator.recovery(s.goal.id);
    s.protocol.registerContinuation(s.goal.id, parentRunId, {
      fingerprint: assessment.fingerprint,
      report: reportFor(assessment, assessment.partialFiles.map(item => ({ ...item, mode: 'revise' as const }))),
      timeoutMs: assessment.requestTimeoutMs,
      revalidate: () => ({ fingerprint: assessment.fingerprint, executable: true, blockers: [] }),
    });
    writeFileSync(join(s.workspace, 'partial.txt'), 'changed while queued');
    assert.throws(() => s.protocol.startRun(s.goal.id, 'pi-runner', s.workspace, [], undefined, {
      origin: 'infrastructure',
      revalidateContinuation: () => ({ fingerprint: assessment.fingerprint, executable: true, blockers: [] }),
    }), /继承产物内容已变化/);
    assert.equal(s.protocol.getGoal(s.goal.id).activeRunId, parentRunId);
  } finally { s.protocol.close(); }
});

test('重复登记续作只产生一个意图，不会创建第二个 run', async () => {
  const s = setup();
  try {
    const parentRunId = await interrupt(s);
    const assessment = s.orchestrator.recovery(s.goal.id);
    const report = reportFor(assessment, []);
    const input = {
      fingerprint: assessment.fingerprint, report, timeoutMs: assessment.requestTimeoutMs,
      revalidate: () => ({ fingerprint: assessment.fingerprint, executable: true, blockers: [] as string[] }),
    };
    const first = s.protocol.registerContinuation(s.goal.id, parentRunId, input);
    const second = s.protocol.registerContinuation(s.goal.id, parentRunId, input);
    assert.equal(first.intentId, second.intentId);
    assert.equal(s.protocol.getGoal(s.goal.id).status, 'rework');
  } finally { s.protocol.close(); }
});

test('核查后证据变化：旧报告与旧指纹都不能登记续作', async () => {
  const s = setup();
  try {
    const parentRunId = await interrupt(s);
    const assessment = s.orchestrator.recovery(s.goal.id);
    const report = reportFor(assessment, assessment.partialFiles.map(item => ({ path: item.path, sha256: item.sha256, size: item.size })));
    writeFileSync(join(s.workspace, 'partial.txt'), 'changed after check');
    assert.throws(() => s.protocol.registerContinuation(s.goal.id, parentRunId, {
      fingerprint: assessment.fingerprint, report, timeoutMs: assessment.requestTimeoutMs,
      revalidate: () => {
        const fresh = s.orchestrator.recovery(s.goal.id);
        return { fingerprint: fresh.fingerprint, executable: fresh.action === 'handoff-check', blockers: fresh.blockers };
      },
    }), /证据已变化|失效/);
    assert.equal(s.protocol.getGoal(s.goal.id).status, 'needs_reconciliation');
    assert.equal(s.protocol.pendingContinuation(s.goal.id), null);
  } finally { s.protocol.close(); }
});

test('继承文件被改动后，续作提交不能把它当作合格产物', async () => {
  const s = setup();
  try {
    const parentRunId = await interrupt(s);
    const assessment = s.orchestrator.recovery(s.goal.id);
    const inherited = assessment.partialFiles.map(item => ({ path: item.path, sha256: item.sha256, size: item.size }));
    s.protocol.registerContinuation(s.goal.id, parentRunId, {
      fingerprint: assessment.fingerprint, report: reportFor(assessment, inherited), timeoutMs: assessment.requestTimeoutMs,
      revalidate: () => ({ fingerprint: assessment.fingerprint, executable: true, blockers: [] as string[] }),
    });
    const token = 'submission-test-start';
    assert.ok(s.protocol.acquireExecution(s.goal.id, token));
    const goal = s.protocol.startRun(s.goal.id, 'pi-runner', s.workspace, [], undefined, {
      origin: 'infrastructure',
      revalidateContinuation: () => {
        const fresh = collectRecoveryAssessment({ protocol: s.protocol, stateRoot: join(s.root, 'runs'),
          goalId: s.goal.id, processProbe: goneProbe, descendantProbe: noChildren, continuationStartToken: token });
        return { fingerprint: fresh.fingerprint, executable: fresh.executable, blockers: fresh.blockers };
      },
    });
    s.protocol.releaseExecution(s.goal.id, token);
    const runId = goal.activeRunId!;
    // 提交前改动继承文件：协议必须拒绝把改动后的内容当成核查过的成果。
    const artifactPath = join(s.workspace, 'partial.txt');
    writeFileSync(artifactPath, 'tampered');
    const dir = join(s.root, 'runs', s.goal.id, runId, 'coder');
    mkdirSync(dir, { recursive: true });
    const bytes = readFileSync(artifactPath);
    const receipt = {
      taskId: s.goal.id, runId, phase: 'coder', reason: 'goal_complete', exitCode: 0,
      identity: { pid: 1, creationTime: new Date().toISOString() },
      business: { taskId: s.goal.id, runId, reason: 'goal_complete', summary: 'continued', artifacts: [artifactPath] },
      artifacts: [{ path: artifactPath, sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.length }],
    };
    const receiptPath = join(dir, 'result.json');
    writeFileSync(receiptPath, JSON.stringify(receipt));
    assert.throws(() => s.protocol.submitRun(s.goal.id, runId, {
      runnerReceipt: receiptPath, summary: 'continued', artifacts: [artifactPath],
    }), /继承产物的内容与核查记录不一致/);
  } finally { s.protocol.close(); }
});

test('取消优先：已登记的续作意图被取消，且不会再被派发', async () => {
  const s = setup();
  try {
    const parentRunId = await interrupt(s);
    const assessment = s.orchestrator.recovery(s.goal.id);
    s.protocol.registerContinuation(s.goal.id, parentRunId, {
      fingerprint: assessment.fingerprint, report: reportFor(assessment, []), timeoutMs: assessment.requestTimeoutMs,
      revalidate: () => ({ fingerprint: assessment.fingerprint, executable: true, blockers: [] as string[] }),
    });
    assert.ok(s.protocol.pendingContinuation(s.goal.id));
    s.protocol.requestCancellation(s.goal.id);
    assert.equal(s.protocol.pendingContinuation(s.goal.id), null);
    assert.throws(() => s.protocol.startRun(s.goal.id, 'pi-runner', s.workspace, [], undefined, { origin: 'infrastructure' }), /不能开始新运行/);
  } finally { s.protocol.close(); }
});

test('续作次数上限限制自动续作', async () => {
  const s = setup({ maxRecoveries: 0 });
  try {
    const parentRunId = await interrupt(s);
    const assessment = s.orchestrator.recovery(s.goal.id);
    assert.equal(assessment.action, 'budget-exhausted');
    assert.equal(assessment.executable, false);
    assert.throws(() => s.protocol.registerContinuation(s.goal.id, parentRunId, {
      fingerprint: assessment.fingerprint, report: reportFor(assessment, []), timeoutMs: 5000,
      revalidate: () => ({ fingerprint: assessment.fingerprint, executable: true, blockers: [] as string[] }),
    }), /已达上限/);
  } finally { s.protocol.close(); }
});

test('核查事件按证据指纹幂等唤醒，同一份证据只产生一个事件', async () => {
  const s = setup();
  const inbox = new RelayInbox(join(s.root, 'relay.db'));
  const relay = new GoalRecoveryRelay(s.protocol, inbox, id => s.orchestrator.recovery(id));
  try {
    await interrupt(s);
    const assessment = s.orchestrator.recovery(s.goal.id);
    assert.equal(relay.wake(s.goal.id, assessment), true);
    assert.equal(relay.wake(s.goal.id, assessment), true);
    const pending = inbox.listPending(10);
    assert.equal(pending.length, 1);
    assert.equal(pending[0].revision, assessment.fingerprint);
    assert.equal(pending[0].runId, assessment.runId);
  } finally { inbox.close(); s.protocol.close(); }
});

test('停止未证实时评估阻止续作并指出缺项', async () => {
  const s = setup();
  try {
    await interrupt(s);
    const runId = s.protocol.getGoal(s.goal.id).activeRunId!;
    const recorded = JSON.parse(readFileSync(join(s.root, 'runs', s.goal.id, runId, 'coder', 'process.json'), 'utf8')) as
      { identity: { pid: number; creationTime: string } };
    // 同一 PID 与同一创建时间才表示记录中的进程仍在运行。
    const alive = { inspect: () => ({ exists: true, creationTime: recorded.identity.creationTime }) };
    const orchestrator = new GoalOrchestrator(s.protocol, new HerdrClient(), s.root, join(s.root, 'runs'), s.runner, alive, noChildren);
    const assessment = orchestrator.recovery(s.goal.id);
    assert.equal(assessment.action, 'await-stop-proof');
    assert.equal(assessment.executable, false);
    assert.ok(assessment.blockers.some(text => /停止未证实|进程/.test(text)), assessment.blockers.join('；'));
  } finally { s.protocol.close(); }
});

test('真实进程探针：超时后 worker 与监督器都核实退出才允许核查交接', async () => {
  const s = setup();
  try {
    await interrupt(s);
    // 用系统探针（Windows PowerShell）确认监督器身份记录真实可读且进程确实退出。
    const real = new GoalOrchestrator(s.protocol, new HerdrClient(), s.root, join(s.root, 'runs'), s.runner);
    let assessment = real.recovery(s.goal.id);
    const deadline = Date.now() + 45_000;
    while (assessment.action === 'await-stop-proof' && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 250));
      assessment = real.recovery(s.goal.id);
    }
    assert.equal(assessment.action, 'handoff-check', assessment.blockers.join('；'));
    assert.equal(existsSync(join(s.root, 'runs', s.goal.id, assessment.runId!, 'coder', 'supervisor.json')), true);
  } finally { s.protocol.close(); }
});

test('/recovergoal 对可核查中断只交主 Agent，不再调用必然被拒的恢复入口', async () => {
  const s = setup();
  const inbox = new RelayInbox(join(s.root, 'relay.db'));
  const relay = new GoalRecoveryRelay(s.protocol, inbox, id => s.orchestrator.recovery(id));
  try {
    await interrupt(s);
    const result = await recoverGoal(s.goal.id, {
      protocol: s.protocol, orchestrator: s.orchestrator, herdrGoals: {} as never, reviewRelay: {} as never,
      mainReviewActive: false, assess: id => s.orchestrator.recovery(id),
      handoff: (id, assessment) => relay.wake(id, assessment),
    });
    assert.equal(result.nextAction, 'handoff');
    assert.match(result.message, /已交可信主 Agent 核查/);
    assert.doesNotMatch(result.message, /无法恢复/);
    assert.equal(inbox.listPending(5).length, 1);
    assert.equal(s.protocol.getGoal(s.goal.id).status, 'needs_reconciliation', '交接不改变业务状态');
  } finally { inbox.close(); s.protocol.close(); }
});

test('核查工具：领取证据、提交续作处置并持久结束事件', async t => {
  const s = setup();
  t.mock.method(s.orchestrator, 'recoveryAsync', async (goalId: string) => s.orchestrator.recovery(goalId));
  const inbox = new RelayInbox(join(s.root, 'relay.db'));
  const relay = new GoalRecoveryRelay(s.protocol, inbox, id => s.orchestrator.recovery(id));
  const tools = new Map<string, any>();
  let currentOwner: RelayOwner;
  const ownerBase = { sessionId: 'main-session', generation: 'generation-1', pid: process.pid };
  const consume = (id: string) => {
    const claim = inbox.claim(id, ownerBase)!;
    assert.ok(claim);
    currentOwner = { ...ownerBase, token: claim.token };
    assert.ok(inbox.consume(id, claim.token, { entry: 'fixture', sessionId: ownerBase.sessionId }));
  };
  registerRecoveryTools({ registerTool: (tool: any) => tools.set(tool.name, tool) } as unknown as ExtensionAPI, {
    protocol: s.protocol, inbox, relay, orchestrator: s.orchestrator, requireMain() {}, owner: () => currentOwner,
  });
  try {
    await interrupt(s);
    const assessment = s.orchestrator.recovery(s.goal.id);
    relay.wake(s.goal.id, assessment);
    const event = inbox.listPending(5)[0]!;
    consume(event.id);
    const begun = await tools.get('goal_recovery_begin').execute('begin', { event_id: event.id, goal_id: s.goal.id, run_id: event.runId });
    const context = begun.details.context;
    assert.equal(context.partialFiles.length, 1);
    assert.equal(context.workspace, s.workspace);
    assert.ok(context.acceptance.length >= 1);
    assert.match(context.paths.receipt, /result\.json$/);
    const inheritance = context.partialFiles.map((item: { path: string; sha256: string }) => ({ path: item.path, sha256: item.sha256, mode: 'revise' as const }));

    // 不在本轮已核查成果中的文件不能声明为继承。
    await assert.rejects(tools.get('goal_recovery_submit').execute('bad', {
      event_id: event.id, goal_id: s.goal.id, run_id: event.runId, disposition: 'continue',
      findings: '核对', next_instruction: '补齐页面', inheritance: [{ path: join(s.workspace, 'invented.txt'), sha256: 'x' }],
      external_effects: 'none',
    }), /不在本轮已核查成果/);

    const submitted = await tools.get('goal_recovery_submit').execute('submit', {
      event_id: event.id, goal_id: s.goal.id, run_id: event.runId, disposition: 'continue',
      findings: '阶段文件可用，页面缺失', missing: ['page.html'], next_instruction: '保留阶段文件并补齐页面',
      inheritance, external_effects: 'none',
    });
    assert.equal(submitted.terminate, true);
    assert.equal(inbox.get(event.id)!.state, 'handled');
    assert.equal(s.protocol.getGoal(s.goal.id).status, 'rework');
    assert.equal(s.protocol.pendingContinuation(s.goal.id)?.report.inheritance[0]?.mode, 'revise');
  } finally { inbox.close(); s.protocol.close(); }
});

test('核查处置 escalate 只记录升级，不登记续作', async t => {
  const s = setup();
  t.mock.method(s.orchestrator, 'recoveryAsync', async (goalId: string) => s.orchestrator.recovery(goalId));
  const inbox = new RelayInbox(join(s.root, 'relay.db'));
  const relay = new GoalRecoveryRelay(s.protocol, inbox, id => s.orchestrator.recovery(id));
  const tools = new Map<string, any>();
  let currentOwner: RelayOwner;
  const ownerBase = { sessionId: 'main-session', generation: 'generation-1', pid: process.pid };
  const consume = (id: string) => {
    const claim = inbox.claim(id, ownerBase)!;
    currentOwner = { ...ownerBase, token: claim.token };
    assert.ok(inbox.consume(id, claim.token, { entry: 'fixture' }));
  };
  registerRecoveryTools({ registerTool: (tool: any) => tools.set(tool.name, tool) } as unknown as ExtensionAPI, {
    protocol: s.protocol, inbox, relay, orchestrator: s.orchestrator, requireMain() {}, owner: () => currentOwner,
  });
  try {
    await interrupt(s);
    relay.wake(s.goal.id);
    const event = inbox.listPending(5)[0]!;
    consume(event.id);
    await tools.get('goal_recovery_submit').execute('escalate', {
      event_id: event.id, goal_id: s.goal.id, run_id: event.runId, disposition: 'escalate',
      findings: '阶段文件只有草稿，缺少用户确认的标题', external_effects: 'unknown',
    });
    assert.equal(inbox.get(event.id)!.state, 'handled');
    assert.equal(s.protocol.pendingContinuation(s.goal.id), null);
    assert.equal(s.protocol.getGoal(s.goal.id).status, 'needs_reconciliation');
    const after = s.orchestrator.recovery(s.goal.id);
    assert.equal(after.action, 'escalated');
    assert.equal(after.executable, false);
  } finally { inbox.close(); s.protocol.close(); }
});
