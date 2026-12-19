import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DeliveryProtocol } from "../src/delivery-protocol.ts";

test("requires acceptance and separates execution, verification, and delivery", () => {
  const root = mkdtempSync(join(tmpdir(), "delivery-protocol-"));
  const artifact = join(root, "page.html");
  const protocol = new DeliveryProtocol(":memory:");
  assert.throws(() => protocol.createGoal({ title: "页面", instruction: "制作页面", acceptance: [] }), /验收标准/);
  const goal = protocol.createGoal({
    title: "页面", instruction: "制作页面", acceptance: [{ text: "页面可打开" }],
  });
  const running = protocol.startRun(goal.id, "coder", root, [artifact]);
  writeFileSync(artifact, "<h1>done</h1>");
  const executed = protocol.submitRun(goal.id, running.activeRunId!, {
    summary: "页面完成", artifacts: [artifact], checks: [{ name: "smoke", passed: true }],
  });
  assert.equal(executed.status, "executed");
  const accepted = protocol.recordAcceptanceForFixture(goal.id, true, "已打开页面并检查标题");
  assert.equal(accepted.status, "accepted");
  const delivered = protocol.confirmDelivery(goal.id, { channel: "telegram", target: "owner", messageId: "42" });
  assert.equal(delivered.status, "delivered");
  assert.deepEqual(delivered.delivery, {
    channel: "telegram", target: "owner", messageId: "42", runId: running.activeRunId,
    deliveredAt: (delivered.delivery as { deliveredAt: string }).deliveredAt,
  });
  protocol.close();
});

test("rejects stale artifacts and blocks after two reworks", () => {
  const root = mkdtempSync(join(tmpdir(), "delivery-rework-"));
  const artifact = join(root, "result.txt");
  writeFileSync(artifact, "old");
  const protocol = new DeliveryProtocol(":memory:");
  const goal = protocol.createGoal({ title: "任务", instruction: "修改结果", acceptance: [{ text: "检查通过" }] });

  let running = protocol.startRun(goal.id, "coder", root, [artifact]);
  assert.throws(() => protocol.submitRun(goal.id, running.activeRunId!, { summary: "done", artifacts: [artifact] }), /没有发生变化/);
  writeFileSync(artifact, "run-1");
  protocol.submitRun(goal.id, running.activeRunId!, { summary: "done", artifacts: [artifact] });
  assert.equal(protocol.recordAcceptanceForFixture(goal.id, false, "测试失败").status, "rework");

  running = protocol.startRun(goal.id, "coder", root, [artifact]);
  writeFileSync(artifact, "run-2");
  protocol.submitRun(goal.id, running.activeRunId!, { summary: "done", artifacts: [artifact] });
  assert.equal(protocol.recordAcceptanceForFixture(goal.id, false, "仍然失败").status, "rework");

  running = protocol.startRun(goal.id, "coder", root, [artifact]);
  writeFileSync(artifact, "run-3");
  protocol.submitRun(goal.id, running.activeRunId!, { summary: "done", artifacts: [artifact] });
  assert.equal(protocol.recordAcceptanceForFixture(goal.id, false, "第三次失败").status, "blocked");
  assert.throws(() => protocol.startRun(goal.id, "coder"), /不能开始/);
  protocol.close();
});

test('planning rework limit persists and blocks after one rework', () => {
  const root = mkdtempSync(join(tmpdir(), 'one-rework-'));
  const dbPath = join(root, 'state.db');
  let protocol = new DeliveryProtocol(dbPath);
  try {
    const goal = protocol.createGoal({ title: 'research', instruction: 'report', acceptance: [{ text: 'sources checked' }] });
    for (const invalid of [-1, 1.5, 6, NaN]) assert.throws(() => protocol.setPlanningReworkLimit(goal.id, invalid, 'user limit'), /返工次数/);
    assert.throws(() => protocol.setPlanningReworkLimit(goal.id, 1, ' '), /原因/);
    assert.equal(protocol.setPlanningReworkLimit(goal.id, 1, 'user requested one rework').maxReworks, 1);
    protocol.close();
    protocol = new DeliveryProtocol(dbPath);
    assert.equal(protocol.getGoal(goal.id).maxReworks, 1);
    const artifact = join(root, 'report.md');
    for (let attempt = 0; attempt < 2; attempt++) {
      const run = protocol.startRun(goal.id, 'coder', root, [artifact]);
      assert.throws(() => protocol.setPlanningReworkLimit(goal.id, 2, 'too late'), /尚未启动/);
      writeFileSync(artifact, `report ${attempt}`);
      protocol.submitRun(goal.id, run.activeRunId!, { summary: 'report', artifacts: [artifact] });
      assert.equal(protocol.recordAcceptanceForFixture(goal.id, false, 'source missing').status, attempt === 0 ? 'rework' : 'blocked');
    }
    assert.throws(() => protocol.startRun(goal.id, 'coder', root), /不能开始/);
  } finally { protocol.close(); }
});

test('file goal cannot be marked delivered with a text-only receipt', () => {
  const root = mkdtempSync(join(tmpdir(), 'file-goal-'));
  const path = join(root, 'report.md');
  const protocol = new DeliveryProtocol(':memory:');
  try {
    assert.throws(() => protocol.createGoal({ title: 'invalid', instruction: 'report', acceptance: [{ text: 'exists' }], deliveryFileName: '../report.md' }), /单个普通文件名/);
    const goal = protocol.createGoal({ title: 'report', instruction: 'report', acceptance: [{ text: 'exists' }], deliveryFileName: 'report.md' });
    assert.equal(goal.deliveryFileName, 'report.md');
    const run = protocol.startRun(goal.id, 'coder', root);
    writeFileSync(path, '# report\n');
    protocol.submitRun(goal.id, run.activeRunId!, { summary: 'report', artifacts: [path] });
    protocol.recordAcceptanceForFixture(goal.id, true, 'checked');
    assert.throws(() => protocol.confirmDelivery(goal.id, { channel: 'telegram', target: 'owner', messageId: '1' }), /文件投递回执/);
    assert.equal(protocol.getGoal(goal.id).status, 'accepted');
    const artifact = protocol.getActiveRunEvidence(goal.id).artifacts[0];
    assert.equal(protocol.confirmDelivery(goal.id, { channel: 'telegram', target: 'owner', messageId: '2', fileName: 'report.md', sha256: artifact.sha256, fileSize: artifact.size }).status, 'delivered');
  } finally { protocol.close(); }
});

test("recovers an interrupted run without consuming the rework budget", () => {
  const protocol = new DeliveryProtocol(":memory:");
  const goal = protocol.createGoal({ title: "恢复", instruction: "完成任务", acceptance: [{ text: "有产物" }] });
  const running = protocol.startRun(goal.id, "coder-dead", "D:\\work");
  assert.throws(() => protocol.startRun(goal.id, "coder-new"), /不能开始/);

  const recovered = protocol.recoverInterruptedRun(goal.id, "Agent 已退出且没有结果清单");

  assert.equal(recovered.status, "rework");
  assert.equal(recovered.reworkCount, 0);
  const restarted = protocol.startRun(goal.id, "coder-new", "D:\\work");
  assert.notEqual(restarted.activeRunId, running.activeRunId);
  assert.equal(restarted.status, "running");
  protocol.close();
});

test("a Coder artifact changed before acceptance requires a new run without consuming business rework", () => {
  const root = mkdtempSync(join(tmpdir(), "delivery-review-drift-"));
  const artifact = join(root, "checks.json");
  const coderDir = join(root, "receipts", "coder");
  mkdirSync(coderDir, { recursive: true });
  const protocol = new DeliveryProtocol(":memory:");
  try {
    const goal = protocol.createGoal({ title: "页面", instruction: "制作页面", acceptance: [{ text: "检查通过" }] });
    const running = protocol.startRun(goal.id, "pi-runner", root);
    const runId = running.activeRunId!;
    writeFileSync(artifact, '{"passed":true}');
    const bytes = Buffer.from('{"passed":true}');
    const identity = { pid: 123, creationTime: new Date().toISOString() };
    const receiptPath = join(coderDir, "result.json");
    writeFileSync(receiptPath, JSON.stringify({ taskId: goal.id, runId, phase: "coder", reason: "goal_complete",
      exitCode: 0, identity,
      business: { taskId: goal.id, runId, reason: "goal_complete", summary: "完成", artifacts: [artifact], checks: [] },
      artifacts: [{ path: artifact, size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") }] }));
    protocol.submitRun(goal.id, runId, { runnerReceipt: receiptPath, summary: "完成", artifacts: [artifact], checks: [] });
    protocol.recordRunIssue(goal.id, runId, "验收前检查报告被改写");
    assert.throws(() => protocol.recoverInvalidatedReview(goal.id, "尚无变化", runId), /未改变/);
    writeFileSync(artifact, '{"passed":false}');
    const recovered = protocol.recoverInvalidatedReview(goal.id, "验收前检查报告被改写", runId,
      { claimed: identity, state: 'gone', detail: '原 Coder 已退出' });
    assert.equal(recovered.status, "rework");
    assert.equal(recovered.reworkCount, 0);
    assert.notEqual(protocol.startRun(goal.id, "pi-runner", root).activeRunId, runId);
  } finally { protocol.close(); }
});

test("rejects non-boolean review and late submissions from an interrupted run", () => {
  const protocol = new DeliveryProtocol(":memory:");
  const root = mkdtempSync(join(tmpdir(), "delivery-fencing-"));
  const artifact = join(root, "result.txt");
  const goal = protocol.createGoal({ title: "task", instruction: "build", acceptance: [{ text: "passes" }] });
  const old = protocol.startRun(goal.id, "coder", root);
  protocol.recoverInterruptedRun(goal.id, "explicitly confirmed interruption", old.activeRunId!);
  const current = protocol.startRun(goal.id, "coder", root);
  writeFileSync(artifact, "new run");
  try {
    assert.throws(() => protocol.submitRun(goal.id, old.activeRunId!, { summary: "late", artifacts: [artifact] }), /当前正在运行/);
    assert.throws(() => protocol.recoverInterruptedRun(goal.id, "stale", old.activeRunId!), /过期 run/);
    protocol.submitRun(goal.id, current.activeRunId!, { summary: "built", artifacts: [artifact] });
    assert.throws(() => protocol.recordAcceptanceForFixture(goal.id, "false" as unknown as boolean, "invalid"), /布尔值/);
    assert.throws(() => protocol.recordAcceptanceForFixture(goal.id, true, "stale review", old.activeRunId!), /过期 run/);
    assert.equal(protocol.getGoal(goal.id).status, "executed");
    assert.equal(protocol.recordAcceptanceForFixture(goal.id, true, "verified", current.activeRunId!).status, "accepted");
  } finally { protocol.close(); }
});

test("closes an unproven run without inventing a result, and refuses when evidence exists", () => {
  const root = mkdtempSync(join(tmpdir(), "delivery-unproven-"));
  for(const name of ['a','b'])mkdirSync(join(root,name));
  const protocol = new DeliveryProtocol(":memory:");
  const goal = protocol.createGoal({ title: "旧委派", instruction: "做点事", acceptance: [{ text: "有结果" }] });
  const running = protocol.startRun(goal.id, "coder-legacy", join(root,'a'), []);
  assert.throws(() => protocol.closeUnprovenRun(goal.id, running.activeRunId!, "   "), /检查结论/);
  assert.throws(() => protocol.closeUnprovenRun(goal.id, "not-the-active-run", "无收据"), /活跃运行/);
  // A recorded run receipt must block the unproven exit entirely.
  const artifact = join(root, 'made.txt');
  const withEvidence = protocol.createGoal({ title: "有收据", instruction: "做点事", acceptance: [{ text: "有结果" }] });
  const run = protocol.startRun(withEvidence.id, "coder-legacy", join(root,'b'), [artifact]);
  writeFileSync(artifact, "done");
  protocol.submitRun(withEvidence.id, run.activeRunId!, { summary: "做了", artifacts: [artifact], checks: [{ name: "smoke", passed: true }] });
  assert.throws(() => protocol.closeUnprovenRun(withEvidence.id, run.activeRunId!, "无收据"), /收据/);

  const closed = protocol.closeUnprovenRun(goal.id, running.activeRunId!, "磁盘无 request/result，无执行租约，判定从未执行");
  assert.equal(closed.status, "cancelled");
  assert.equal(protocol.getActiveRun(goal.id).status, "cancelled");
  assert.equal(protocol.recentEvents(5).some(event => event.type === "closed_unproven"), true);
  // Closing twice is not a path back into execution.
  assert.throws(() => protocol.closeUnprovenRun(goal.id, running.activeRunId!, "再次关闭"), /终态|不需要关闭/);
  protocol.close();
});

test('声明的交付文件缺失或匹配不唯一时不得进入 accepted（验收门禁）', () => {
  const root = mkdtempSync(join(tmpdir(), 'delivery-gate-'));
  try {
    const protocol = new DeliveryProtocol(':memory:');
    const goal = protocol.createGoal({ title: '冒烟', instruction: '生成报告',
      acceptance: [{ text: '报告存在' }], deliveryFileName: 'acceptance-report.md' });

    // 1) Acceptance passed, but the run produced a differently named report.
    let run = protocol.startRun(goal.id, 'coder', root);
    writeFileSync(join(root, 'smoke-report.md'), 'report');
    protocol.submitRun(goal.id, run.activeRunId!, { summary: 'report', artifacts: [join(root, 'smoke-report.md')] });
    const missing = protocol.recordAcceptanceForFixture(goal.id, true, '主验收判通过');
    assert.equal(missing.status, 'rework');
    const missingVerification = missing.verification as { passed: boolean; evidence: string; deliveryGate: { code: string } };
    assert.equal(missingVerification.passed, false);
    assert.equal(missingVerification.deliveryGate.code, 'missing');
    assert.match(missingVerification.evidence, /\[交付门禁\] missing/);
    assert.match(missingVerification.evidence, /不能进入 accepted/);

    // 2) Two artifacts carry the declared name: no unique file could be delivered.
    run = protocol.startRun(goal.id, 'coder', root);
    mkdirSync(join(root, 'a'), { recursive: true });
    mkdirSync(join(root, 'b'), { recursive: true });
    writeFileSync(join(root, 'a', 'acceptance-report.md'), 'a');
    writeFileSync(join(root, 'b', 'acceptance-report.md'), 'b');
    protocol.submitRun(goal.id, run.activeRunId!, { summary: 'two reports',
      artifacts: [join(root, 'a', 'acceptance-report.md'), join(root, 'b', 'acceptance-report.md')] });
    const ambiguous = protocol.recordAcceptanceForFixture(goal.id, true, '主验收判通过');
    assert.equal(ambiguous.status, 'rework');
    assert.equal((ambiguous.verification as { deliveryGate: { code: string } }).deliveryGate.code, 'ambiguous');

    // 3) Exactly one artifact with the declared name: acceptance proceeds normally.
    run = protocol.startRun(goal.id, 'coder', root);
    const report = join(root, 'acceptance-reports', run.activeRunId!, 'acceptance-report.md');
    mkdirSync(join(root, 'acceptance-reports', run.activeRunId!), { recursive: true });
    writeFileSync(report, '# report\n');
    protocol.submitRun(goal.id, run.activeRunId!, { summary: 'report', artifacts: [report] });
    const accepted = protocol.recordAcceptanceForFixture(goal.id, true, '主验收亲自核对交付文件唯一匹配');
    assert.equal(accepted.status, 'accepted');
    assert.equal((accepted.verification as { passed: boolean }).passed, true);
    assert.equal((accepted.verification as { deliveryGate?: unknown }).deliveryGate, undefined);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('任务命令持久化，重启及返工读取同一选择，运行后不能替换', () => {
  const root=mkdtempSync(join(tmpdir(),'task-launch-')),db=join(root,'goals.db');
  let protocol=new DeliveryProtocol(db);
  try {
    const goal=protocol.createGoal({title:'任务命令',instruction:'执行',acceptance:[{text:'检查产物'}]});
    const launch={command:'python',args:['worker.py','{prompt_path}']};
    protocol.setWorkerLaunch(goal.id,launch);protocol.close();protocol=new DeliveryProtocol(db);
    assert.deepEqual(protocol.workerLaunch(goal.id),launch);
    protocol.startRun(goal.id,'coder',root,[]);
    protocol.setWorkerLaunch(goal.id,launch);
    assert.throws(()=>protocol.setWorkerLaunch(goal.id,{command:'other',args:[]}),/已有运行/);
    assert.deepEqual(protocol.workerLaunch(goal.id),launch);
  } finally {protocol.close();rmSync(root,{recursive:true,force:true});}
});

// 派发认领记账（对齐作者 task_protocol.py:296 先记账、:304 再执行）。
// 认领必须与 run 创建同事务落库，且发生在任何进程启动之前。
test('a dispatched run records its claim before any process starts', () => {
  const root = mkdtempSync(join(tmpdir(), 'delivery-claim-'));
  const root2 = mkdtempSync(join(tmpdir(), 'delivery-claim2-'));
  try {
    const protocol = new DeliveryProtocol(':memory:');
    const goal = protocol.createGoal({ title: '登记', instruction: '记账', acceptance: [{ text: '有记录' }] });

    // 未声明 claim 时不写认领字段：旧调用方的行为不变。
    const plain = protocol.startRun(goal.id, 'coder', root);
    const plainRun = protocol.getActiveRun(goal.id);
    assert.equal(plainRun.runnerStartedAt, null);
    assert.equal(plainRun.launchCommandHash, null);
    assert.equal(plain.status, 'running');

    // 声明 claim 时，时间与命令指纹在同一次插入里落库。不同目标须用不同工作目录。
    const next = protocol.createGoal({ title: '登记2', instruction: '记账2', acceptance: [{ text: '有记录' }] });
    const claimHash = createHash('sha256').update('declare-once').digest('hex');
    const claimed = protocol.startRun(next.id, 'pi-runner', root2, [], undefined, {
      claim: { launchCommandHash: claimHash },
    });
    assert.equal(claimed.status, 'running');
    const claimedRun = protocol.getActiveRun(next.id);
    assert.equal(claimedRun.launchCommandHash, claimHash);
    assert.ok(claimedRun.runnerStartedAt, '认领时间必须已落库');
    assert.ok(!Number.isNaN(Date.parse(claimedRun.runnerStartedAt!)), '认领时间必须是可解析的时间戳');
    // 认领记录与 run 是同一行，不依赖任何事务之外的文件。
    assert.equal(claimedRun.id, claimed.activeRunId);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(root2, { recursive: true, force: true });
  }
});

test('任务命令持久化，重启及返工读取同一选择，运行后不能替换', () => {
  const root=mkdtempSync(join(tmpdir(),'task-launch-')),db=join(root,'goals.db');
  let protocol=new DeliveryProtocol(db);
  try {
    const goal=protocol.createGoal({title:'任务命令',instruction:'执行',acceptance:[{text:'检查产物'}]});
    const launch={command:'python',args:['worker.py','{prompt_path}']};
    protocol.setWorkerLaunch(goal.id,launch);protocol.close();protocol=new DeliveryProtocol(db);
    assert.deepEqual(protocol.workerLaunch(goal.id),launch);
    protocol.startRun(goal.id,'coder',root,[]);
    protocol.setWorkerLaunch(goal.id,launch);
    assert.throws(()=>protocol.setWorkerLaunch(goal.id,{command:'other',args:[]}),/已有运行/);
    assert.deepEqual(protocol.workerLaunch(goal.id),launch);
  } finally {protocol.close();rmSync(root,{recursive:true,force:true});}
});

test("pane 阻塞保留 run 与返工计数，只有同一来源能恢复到 running", () => {
  const root = mkdtempSync(join(tmpdir(), "delivery-blocked-"));
  const protocol = new DeliveryProtocol(":memory:");
  const goal = protocol.createGoal({ title: "任务", instruction: "执行", acceptance: [{ text: "检查通过" }] });
  const running = protocol.startRun(goal.id, "coder", root, []);
  const runId = running.activeRunId!;

  const blocked = protocol.markBlocked(goal.id, runId, "herdr", "等待审批");
  assert.equal(blocked.status, "blocked");
  assert.equal(blocked.blockOrigin, "herdr");
  assert.equal(blocked.reworkCount, 0);
  assert.ok(protocol.pendingGoals().some(item => item.id === goal.id), "blocked 目标仍需被监控");
  // 重复观察幂等，不产生第二次转换
  assert.equal(protocol.markBlocked(goal.id, runId, "herdr", "等待审批").status, "blocked");
  // 过期 run 不能操作
  assert.throws(() => protocol.clearBlocked(goal.id, "other-run", "herdr"), /过期/);

  const resumed = protocol.clearBlocked(goal.id, runId, "herdr");
  assert.equal(resumed.status, "running");
  assert.equal(resumed.blockOrigin, null);
  protocol.close();
});

test("验收返工耗尽的 blocked 不会被观察自动恢复", () => {
  const root = mkdtempSync(join(tmpdir(), "delivery-blocked-review-"));
  const artifact = join(root, "result.txt");
  writeFileSync(artifact, "old");
  const protocol = new DeliveryProtocol(":memory:");
  const goal = protocol.createGoal({ title: "任务", instruction: "修改", acceptance: [{ text: "通过" }] });
  let running = protocol.startRun(goal.id, "coder", root, [artifact]);
  for (let attempt = 1; attempt <= 3; attempt++) {
    if (attempt > 1) running = protocol.startRun(goal.id, "coder", root, [artifact]);
    writeFileSync(artifact, `run-${attempt}`);
    protocol.submitRun(goal.id, running.activeRunId!, { summary: "done", artifacts: [artifact] });
    protocol.recordAcceptanceForFixture(goal.id, false, `第 ${attempt} 次未通过`);
  }
  const blocked = protocol.getGoal(goal.id);
  assert.equal(blocked.status, "blocked");
  assert.equal(blocked.blockOrigin, null);
  assert.equal(protocol.clearBlocked(goal.id, blocked.activeRunId!, "herdr").status, "blocked");
  protocol.close();
});

test("观察起点只在持续未知期间保留", () => {
  const root = mkdtempSync(join(tmpdir(), "delivery-observation-"));
  const protocol = new DeliveryProtocol(":memory:");
  const goal = protocol.createGoal({ title: "任务", instruction: "执行", acceptance: [{ text: "检查通过" }] });
  const running = protocol.startRun(goal.id, "coder", root, []);
  const runId = running.activeRunId!;

  protocol.recordObservation(goal.id, runId, "unknown");
  const since = protocol.getGoal(goal.id).observationSince;
  assert.ok(since);
  protocol.recordObservation(goal.id, runId, "unknown");
  assert.equal(protocol.getGoal(goal.id).observationSince, since, "持续未知保留首次时间");
  protocol.recordObservation(goal.id, runId, "working");
  assert.equal(protocol.getGoal(goal.id).observationSince, null);
  assert.equal(protocol.getGoal(goal.id).observationState, "working");
  // 过期 run 的迟到观察不写入
  protocol.recordObservation(goal.id, "other-run", "blocked");
  assert.equal(protocol.getGoal(goal.id).observationState, "working");
  protocol.close();
});
