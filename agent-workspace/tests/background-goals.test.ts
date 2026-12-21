import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, existsSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DeliveryProtocol } from '../src/delivery-protocol.ts';
import { EvidenceRunner } from '../src/evidence-runner.ts';
import { GoalOrchestrator } from '../src/goal-orchestrator.ts';
import { BackgroundGoals } from '../src/background-goals.ts';
import { RelayInbox } from '../src/relay-inbox.ts';
import { GoalMonitor } from '../src/goal-monitor.ts';
import { GoalEvents } from '../src/goal-events.ts';
import { HerdrClient } from '../src/herdr.ts';
import { GoalReviewRelay } from '../src/goal-review-relay.ts';

function setup(mode = 'success', reviewStrategy?: 'main-pi-review') {
  const base = mkdtempSync(join(tmpdir(), 'background-goal-'));
  const root = join(base, 'project');
  mkdirSync(root);
  const runs = join(base, 'runs');
  const db = join(base, 'state.db');
  const protocol = new DeliveryProtocol(db);
  const inbox = new RelayInbox(db);
  const runner = new EvidenceRunner({ file: process.execPath, args: [fileURLToPath(new URL('./fixtures/finite-worker.mjs', import.meta.url)), mode] });
  const orchestrator = new GoalOrchestrator(protocol, new HerdrClient(), root, runs, runner);
  const background = new BackgroundGoals(db, protocol, orchestrator, inbox);
  const goal = protocol.createGoal({ title: 'page', instruction: 'build page', acceptance: [{ text: 'page exists' }], reviewStrategy });
  const close = () => { background.close(); inbox.close(); protocol.close(); };
  return { root, runs, db, protocol, inbox, orchestrator, background, goal, close };
}

test('按钮后台登记的主验收目标自动回流，不派有限 Reviewer', async () => {
  const s = setup('success', 'main-pi-review');
  const events = new GoalEvents(s.db);
  const review = new GoalReviewRelay(s.protocol, s.inbox);
  const monitor = new GoalMonitor(s.protocol, s.orchestrator, events, async () => {}, async () => ({}),
    undefined, s.background, review);
  try {
    await s.background.submit(s.goal.id, s.root, 10000);
    await receipt(s);
    await monitor.tick();
    await monitor.tick();
    const goal = s.protocol.getGoal(s.goal.id);
    assert.equal(goal.status, 'executed');
    assert.equal(s.inbox.listPending(10).filter(event => review.goalId(event) === goal.id).length, 1);
    assert.equal(existsSync(join(s.runs, goal.id, goal.activeRunId!, 'reviewer', 'request.json')), false);
  } finally { await monitor.stop(); events.close(); s.close(); }
});
test('主验收后台目标只在显式提交时返工，并携带原补充要求', async () => {
  const s=setup('success','main-pi-review');
  try {
    const first=await s.background.submit(s.goal.id,s.root,10000);
    s.background.amend(s.goal.id,'返工也要保留中文标题');
    await receipt(s);await s.background.advance(s.goal.id);
    const owner={sessionId:'main',generation:'explicit-background'};
    const claim=s.protocol.beginMainReview(s.goal.id,first.activeRunId!,owner,s.runs);
    const evidence=join(s.runs,'inspection.md');writeFileSync(evidence,'实际检查：缺少标题，要求返工');
    s.protocol.submitMainReview(claim.token,s.protocol.mainReviewVerdict(claim.token,false,evidence),owner);
    await s.background.advance(s.goal.id);await s.background.advance(s.goal.id);
    assert.equal(s.protocol.getGoal(s.goal.id).activeRunId,first.activeRunId);
    const next=await s.background.submit(s.goal.id,s.root,10000);
    assert.notEqual(next.activeRunId,first.activeRunId);
    assert.equal((await s.background.submit(s.goal.id,s.root,10000)).activeRunId,next.activeRunId);
    const prompt=readFileSync(join(s.runs,s.goal.id,next.activeRunId!,'coder','prompt.txt'),'utf8');
    assert.match(prompt,/返工也要保留中文标题/);assert.match(prompt,/此前验收未通过/);
    await receipt(s);
  } finally {s.close();}
});

async function receipt(s: ReturnType<typeof setup>, phase = 'coder') {
  const goal = s.protocol.getGoal(s.goal.id);
  const path = join(s.runs, goal.id, goal.activeRunId!, phase, 'result.json');
  const deadline = Date.now() + 15000;
  while (!existsSync(path)) {
    if (Date.now() > deadline) throw Error('测试未收到退出收据');
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

test('后台提交立即返回；重建协调器后继续验收和送达；重复 tick 不重复派单', async () => {
  const s = setup();
  const events = new GoalEvents(s.db);
  let sends = 0;
  let monitor: GoalMonitor | undefined;
  try {
    const submitted = await s.background.submit(s.goal.id, s.root, 10000);
    assert.equal(submitted.status, 'running');
    assert.equal(existsSync(join(s.runs, s.goal.id, submitted.activeRunId!, 'coder', 'result.json')), false);
    assert.equal((await s.background.submit(s.goal.id, s.root, 10000)).activeRunId, submitted.activeRunId);
    await receipt(s);
    // 新数据库连接模拟主进程重启；运行结果来自真实 Windows 子进程。
    const restarted = new BackgroundGoals(s.db, s.protocol, s.orchestrator, s.inbox);
    monitor = new GoalMonitor(s.protocol, s.orchestrator, events, async id => {
      sends++;
      return s.protocol.confirmDelivery(id, { channel: 'telegram', target: 'simulated-user', messageId: 'simulated-1' });
    }, async () => ({}), undefined, restarted);
    await monitor.tick();
    assert.equal(s.protocol.getGoal(s.goal.id).status, 'executed');
    // 验收由主 Agent 在自身会话内完成；夹具登记验收结论后，后台继续真实投递。
    s.protocol.recordAcceptanceForFixture(s.goal.id, true, '夹具已读取 page.html', s.protocol.getGoal(s.goal.id).activeRunId!);
    await monitor.tick();
    await monitor.tick();
    assert.equal(s.protocol.getGoal(s.goal.id).status, 'delivered');
    assert.equal(sends, 1);
    const event = s.inbox.recent(10).find(event => event.subject === `goal:${s.goal.id}`)!;
    assert.equal(event.revision, 'delivered');
    assert.equal(restarted.valid(event), true);
    assert.match(restarted.render(event), /task_event_finish/);
    await monitor.stop(); restarted.close();
  } finally { await monitor?.stop(); events.close(); s.close(); }
});

test('启动前取消凭明确未启动收据确认停止，重复提交不重跑', async () => {
  const s = setup('hang');
  try {
    const submitted = await s.background.submit(s.goal.id, s.root, 10000);
    s.orchestrator.cancel(s.goal.id);
    await receipt(s);
    assert.equal((await s.background.advance(s.goal.id)).status, 'cancelled');
    assert.equal((await s.background.submit(s.goal.id, s.root, 10000)).activeRunId, submitted.activeRunId);
    await assert.rejects(s.background.submit(s.goal.id, s.root, 20000), /不能覆盖/);
    assert.throws(() => s.background.amend(s.goal.id, '新要求'), /不允许追加/);
  } finally { s.close(); }
});

test('没有 run 的 planning 目标可以取消，不伪造执行或退出收据', () => {
  const s = setup();
  try {
    const cancelled = s.orchestrator.cancel(s.goal.id);
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(cancelled.activeRunId, null);
    assert.equal(existsSync(join(s.runs, s.goal.id)), false);
  } finally { s.close(); }
});

test('真实 worker 启动后取消，迟到结果不能进入验收', async () => {
  const s = setup('hang');
  try {
    const submitted = await s.background.submit(s.goal.id, s.root, 10000);
    const processPath = join(s.runs, s.goal.id, submitted.activeRunId!, 'coder', 'process.json');
    const deadline = Date.now() + 10000;
    while (!existsSync(processPath)) {
      if (Date.now() > deadline) throw Error('worker 未启动');
      await new Promise(resolve => setTimeout(resolve, 30));
    }
    assert.equal(s.orchestrator.convergence(s.goal.id).verdict.action, 'continue');
    s.orchestrator.cancel(s.goal.id);
    await receipt(s);
    assert.equal((await s.background.advance(s.goal.id)).status, 'cancelled');
    await s.background.advance(s.goal.id);
    assert.equal(existsSync(join(s.runs, s.goal.id, submitted.activeRunId!, 'reviewer', 'request.json')), false);
  } finally { s.close(); }
});

test('有启动意图但缺少退出收据时只等待，取消也保留未知；不自动重跑', async () => {
  const s = setup();
  const runner = { async launch(request: import('../src/evidence-runner.ts').RunnerRequest) {
    mkdirSync(request.dir, { recursive: true });
    writeFileSync(join(request.dir, 'request.json'), JSON.stringify(request));
  }, run: async () => { throw Error('不得同步等待'); }, read: () => { throw Error('没有收据'); } };
  const orchestrator = new GoalOrchestrator(s.protocol, new HerdrClient(), s.root, s.runs, runner);
  const background = new BackgroundGoals(s.db, s.protocol, orchestrator, s.inbox);
  try {
    const started = await background.submit(s.goal.id, s.root, 10000);
    assert.equal((await background.advance(s.goal.id)).activeRunId, started.activeRunId);
    assert.equal(s.protocol.getGoal(s.goal.id).status, 'running');
    orchestrator.cancel(s.goal.id);
    assert.equal((await background.advance(s.goal.id)).status, 'cancelling');
    assert.equal((await background.submit(s.goal.id, s.root, 10000)).activeRunId, started.activeRunId);
    writeFileSync(join(s.runs, s.goal.id, started.activeRunId!, 'coder', 'result.json'), JSON.stringify({ taskId: s.goal.id, runId: started.activeRunId, phase: 'coder' }));
    await assert.rejects(background.advance(s.goal.id), /缺少退出证据/);
    assert.equal(s.protocol.getGoal(s.goal.id).status, 'cancelling');
  } finally { background.close(); s.close(); }
});
