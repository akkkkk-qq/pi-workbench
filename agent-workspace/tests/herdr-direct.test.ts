/**
 * herdr-direct 一次性 runner 的验收场景。
 *
 * 覆盖：派发即返回、两个任务并行不串线、容量等待后只派一次、收据驱动回流、
 * 主验收失败后换新 run、启动响应丢失保留未知、无收据不按 pane 推断完成、
 * 取消与迟到结果竞态、启动前失败保留收据、历史绑定目标仍走常驻 Agent。
 *
 * 全部使用临时数据库、临时 git 仓库和模拟 runner；不调用真实模型、Herdr 或 Telegram。
 */
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DeliveryProtocol } from '../src/delivery-protocol.ts';
import { DelegationLedger } from '../src/delegation.ts';
import { EvidenceRunner, type RunnerReceipt, type RunnerRequest } from '../src/evidence-runner.ts';
import { HerdrClient } from '../src/herdr.ts';
import { HerdrGoals } from '../src/herdr-goals.ts';
import { GoalEvents } from '../src/goal-events.ts';
import { GoalMonitor } from '../src/goal-monitor.ts';
import { GoalOrchestrator } from '../src/goal-orchestrator.ts';
import { GoalReviewRelay } from '../src/goal-review-relay.ts';
import { GoalRecoveryRelay } from '../src/recovery-relay.ts';
import type { ProcessProbe } from '../src/process-identity.ts';
import { RelayInbox } from '../src/relay-inbox.ts';
import { parseTaskFile, type TaskFile } from '../src/task-file.ts';

function git(cwd: string, args: string[]): void {
  execFileSync('git', ['-C', cwd, ...args], { stdio: 'ignore', windowsHide: true });
}

function project(root: string, name: string): string {
  const dir = join(root, name);
  mkdirSync(dir);
  git(dir, ['init', '-q']);
  git(dir, ['config', 'user.email', 'fixture@example.invalid']);
  git(dir, ['config', 'user.name', 'fixture']);
  writeFileSync(join(dir, 'README.md'), `# ${name}\n`);
  git(dir, ['add', '.']);
  git(dir, ['commit', '-q', '-m', 'baseline']);
  return dir;
}

/** 只实现后台启动与收据读取；run 用于验证调用方没有同步等待。 */
class FakeRunner {
  launches: RunnerRequest[] = [];
  runs: RunnerRequest[] = [];
  blocks = false;
  failNext: Error | undefined;
  async launch(request: RunnerRequest): Promise<unknown> {
    this.launches.push(request);
    mkdirSync(request.dir, { recursive: true });
    writeFileSync(join(request.dir, 'request.json'), JSON.stringify(request));
    writeFileSync(join(request.dir, 'herdr-host.json'), JSON.stringify({
      workspaceId: 'wFake', paneId: `wFake:p${this.launches.length}`,
    }));
    if (this.failNext) { const error = this.failNext; this.failNext = undefined; throw error; }
    return {};
  }
  async run(request: RunnerRequest): Promise<RunnerReceipt> {
    this.runs.push(request);
    if (this.blocks) return new Promise<RunnerReceipt>(() => {});
    throw Error('测试不得同步等待 runner');
  }
  read(request: Pick<RunnerRequest, 'dir' | 'taskId' | 'runId' | 'phase'>): RunnerReceipt {
    return JSON.parse(readFileSync(join(request.dir, 'result.json'), 'utf8')) as RunnerReceipt;
  }
}

function fixture(t: TestContext, processProbe?: ProcessProbe) {
  const root = mkdtempSync(join(tmpdir(), 'herdr-runner-'));
  const db = join(root, 'state.db');
  const stateRoot = join(root, 'runs');
  const protocol = new DeliveryProtocol(db);
  const ledger = new DelegationLedger(db);
  const runner = new FakeRunner();
  // 新路径不应触碰常驻 Agent 的 list/get/start/prompt；调用即失败。
  const herdr = new HerdrClient({ async run() { throw Error('新 herdr-direct 路径不应调用常驻 Agent CLI'); } });
  const service = new HerdrGoals(db, protocol, ledger, herdr, stateRoot, runner, processProbe);
  t.after(() => { service.close(); ledger.close(); protocol.close(); });
  return { root, db, stateRoot, protocol, ledger, runner, herdr, service };
}

function spec(workspace: string, overrides: Partial<TaskFile> & {task_id: string}): TaskFile {
  return parseTaskFile({
    title: overrides.title ?? `任务 ${overrides.task_id}`,
    instruction: overrides.instruction ?? '在项目目录内产出可核查的报告，并列出来源。',
    workspace,
    acceptance: [{text: '报告有可核查的结论', method: '逐条读取报告并核对来源'}],
    review_strategy: 'main-pi-review',
    max_reworks: 2,
    timeout_seconds: 900,
    delivery_file_name: 'report.html',
    ...overrides,
  });
}

/** 写入一份满足 runner 成功契约的不可变收据；产物必须是本轮新文件。 */
function complete(f: ReturnType<typeof fixture>, goalId: string,
  options: {summary?: string; checks?: Array<{name: string; passed: boolean; details?: string}>; fileName?: string} = {}) {
  const goal = f.protocol.getGoal(goalId);
  const runId = goal.activeRunId!;
  const workspace = f.protocol.getActiveRun(goalId).workspace!;
  const summary = options.summary ?? 'checked';
  const artifactPath = join(workspace, 'acceptance-reports', runId, options.fileName ?? 'report.html');
  mkdirSync(dirname(artifactPath), { recursive: true });
  writeFileSync(artifactPath, `<h1>${summary}</h1>`);
  const bytes = readFileSync(artifactPath);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const checks = options.checks ?? [];
  const receiptPath = join(f.stateRoot, goalId, runId, 'coder', 'result.json');
  mkdirSync(dirname(receiptPath), { recursive: true });
  writeFileSync(receiptPath, JSON.stringify({
    version: 1, taskId: goalId, runId, phase: 'coder', reason: 'goal_complete', exitCode: 0, signal: null,
    startedAt: f.protocol.getActiveRun(goalId).runnerStartedAt,
    identity: {pid: 4242, creationTime: '2026-01-01T00:00:00.000Z'},
    launchAttempted: true, process: 'exited', verdict: 'goal_complete',
    business: {taskId: goalId, runId, reason: 'goal_complete', summary, artifacts: [artifactPath], checks},
    artifacts: [{path: artifactPath, size: bytes.length, sha256}],
    drift: {changed: 1, added: 1, removed: 0}, attempts: 1,
  }));
  return {artifactPath, receiptPath};
}

/** 写入失败/取消等退出事实；business 为空，调用方不能把它当成成功。 */
function exitReceipt(f: ReturnType<typeof fixture>, goalId: string, value: Record<string, unknown>): string {
  const runId = f.protocol.getGoal(goalId).activeRunId!;
  const path = join(f.stateRoot, goalId, runId, 'coder', 'result.json');
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({
    taskId: goalId, runId, phase: 'coder', business: null, artifacts: [], identity: null, exitCode: null, signal: null,
    startedAt: f.protocol.getActiveRun(goalId).runnerStartedAt,
    ...value,
  }));
  return path;
}

function review(protocol: DeliveryProtocol, root: string, goalId: string, status: 'passed' | 'failed' | 'unknown' = 'passed') {
  const goal = protocol.getGoal(goalId);
  const owner = {sessionId: 'main', generation: 'generation'};
  const claim = protocol.beginMainReview(goal.id, goal.activeRunId!, owner, root);
  const evidence = join(root, `evidence-${claim.token}.json`);
  writeFileSync(evidence, JSON.stringify({observed: 'report read', status}));
  return protocol.submitMainReview(claim.token, {
    goalId: goal.id, runId: goal.activeRunId!, policyVersion: claim.policyVersion,
    standardsVersion: claim.standardsVersion, artifactHash: claim.artifactHash,
    items: claim.criteria.map(c => ({id: c.id!, status, method: '读取实际报告', summary: '实际观察', references: [evidence]})),
  }, owner);
}

function attentionCount(f: ReturnType<typeof fixture>, goalId: string): number {
  return f.protocol.recentEvents(200)
    .filter(event => event.goalId === goalId && event.type === 'run_attention_required').length;
}

test('1. 派发即返回：Herdr 只托管 runner，成功由 result.json 收据决定', async t => {
  const f = fixture(t);
  const workspace = project(f.root, 'repo-a');
  const goal = f.protocol.registerTaskFile(spec(workspace, {task_id: 'task-a'}), join(f.root, 'task-a.json'));
  const result = await f.service.createDirectRun({goalId: goal.id});
  assert.equal(result.queued, false);
  assert.equal(result.submitState, 'confirmed');
  assert.equal(result.agentName, 'pi-runner');
  assert.equal(f.runner.launches.length, 1);
  const request = f.runner.launches[0]!;
  assert.equal(request.phase, 'coder');
  assert.equal(request.dir, join(f.stateRoot, goal.id, result.runId!, 'coder'));
  // 认领时间进入 request.json，收据必须原样带回。
  assert.equal(request.startedAt, f.protocol.getActiveRun(goal.id).runnerStartedAt);
  assert.ok(request.startedAt);
  assert.match(request.prompt, /coder-result\.json/);
  assert.match(request.prompt, /check-result\.mjs/);
  assert.match(request.prompt, /task-a/);
  assert.deepEqual(f.protocol.queuedExecutions(), []);
  assert.equal(f.protocol.getGoal(goal.id).status, 'running');
  // 没有收据时，宿主、pane 或进程状态都不能证明完成。
  assert.equal((await f.service.reconcile(goal.id)).status, 'running');
  const {receiptPath} = complete(f, goal.id);
  assert.equal((await f.service.reconcile(goal.id)).status, 'executed');
  assert.equal(f.protocol.getActiveRunEvidence(goal.id).runnerReceipt, receiptPath);
});

test('1b. 任务文件的页面渠道随目标固定，重复登记同一内容不另建目标', t => {
  const f = fixture(t);
  const workspace = project(f.root, 'repo-page');
  const page = {destination: 'reports', visibility: 'public' as const};
  const first = f.protocol.registerTaskFile(spec(workspace, {task_id: 'task-page', page_delivery: page}), join(f.root, 'page.json'));
  assert.deepEqual(first.pageDelivery, page);
  assert.equal(first.deliveryFileName, 'report.html');
  const again = f.protocol.registerTaskFile(spec(workspace, {task_id: 'task-page', page_delivery: page}), join(f.root, 'page.json'));
  assert.equal(again.id, first.id);
  // 渠道变了就是另一份任务包：保留原目标，拒绝静默改写。
  assert.throws(() => f.protocol.registerTaskFile(
    spec(workspace, {task_id: 'task-page', page_delivery: {destination: 'reports', visibility: 'private'}}),
    join(f.root, 'page.json')), /已固定/);
});

test('2. 两个独立任务并行，工作区、收据与验收不串线', async t => {
  const f = fixture(t);
  const repoA = project(f.root, 'repo-a'), repoB = project(f.root, 'repo-b');
  const a = f.protocol.registerTaskFile(spec(repoA, {task_id: 'task-a'}), join(f.root, 'a.json'));
  const b = f.protocol.registerTaskFile(spec(repoB, {task_id: 'task-b'}), join(f.root, 'b.json'));
  const ra = await f.service.createDirectRun({goalId: a.id});
  const rb = await f.service.createDirectRun({goalId: b.id});
  assert.equal(f.runner.launches.length, 2);
  assert.notEqual(ra.runId, rb.runId);
  assert.notEqual(f.protocol.getActiveRun(a.id).workspace, f.protocol.getActiveRun(b.id).workspace);
  complete(f, a.id, {summary: 'report A'});
  await f.service.reconcile(a.id);
  assert.equal(f.protocol.getGoal(a.id).status, 'executed');
  assert.equal(f.protocol.getGoal(b.id).status, 'running');
  complete(f, b.id, {summary: 'report B'});
  await f.service.reconcile(b.id);
  assert.equal(f.protocol.getGoal(b.id).status, 'executed');
  assert.equal(review(f.protocol, f.root, a.id).status, 'accepted');
  assert.equal(f.protocol.getGoal(b.id).status, 'executed');
});

test('3. 容量不足时持久等待，容量恢复后只派发一次', async t => {
  const f = fixture(t);
  f.protocol.setExecutionLimit({maxConcurrent: 1});
  const blocker = f.protocol.createGoal({title: 'occupied', instruction: 'fixture', acceptance: [{text: 'done'}]});
  f.protocol.startRun(blocker.id, 'pi-runner', join(f.root, 'occupied'));
  const workspace = project(f.root, 'repo-c');
  const goal = f.protocol.registerTaskFile(spec(workspace, {task_id: 'task-c'}), join(f.root, 'c.json'));
  const queued = await f.service.createDirectRun({goalId: goal.id});
  assert.equal(queued.queued, true);
  assert.equal(f.runner.launches.length, 0, '排队时不启动 runner');
  assert.deepEqual(f.protocol.queuedExecutions().map(q => [q.goal_id, q.mode]), [[goal.id, 'herdr']]);
  await f.service.resumeQueued(goal.id);
  assert.equal(f.runner.launches.length, 0, '仍满时不派单');
  f.protocol.requestCancellation(blocker.id);
  f.protocol.confirmCancellation(blocker.id, f.protocol.getGoal(blocker.id).activeRunId!);
  await f.service.resumeQueued(goal.id);
  await f.service.resumeQueued(goal.id);
  assert.equal(f.runner.launches.length, 1, '容量释放后只派一次');
  assert.deepEqual(f.protocol.queuedExecutions(), []);
});

test('4. 收据回流后自动进入主验收，投递失败不冒充送达', async t => {
  const f = fixture(t);
  const workspace = project(f.root, 'repo-d');
  const goal = f.protocol.registerTaskFile(spec(workspace, {task_id: 'task-d'}), join(f.root, 'd.json'));
  await f.service.createDirectRun({goalId: goal.id});
  const inbox = new RelayInbox(f.db), events = new GoalEvents(f.db);
  t.after(() => { inbox.close(); events.close(); });
  const relay = new GoalReviewRelay(f.protocol, inbox);
  const orchestrator = new GoalOrchestrator(f.protocol, f.herdr, workspace, f.stateRoot, f.runner);
  const monitor = new GoalMonitor(f.protocol, orchestrator, events,
    async () => { throw Error('传送失败：没有回执'); }, async () => {},
    undefined, undefined, relay, f.service);
  t.after(() => monitor.stop());
  complete(f, goal.id);
  await monitor.tick();
  assert.equal(f.protocol.getGoal(goal.id).status, 'executed');
  assert.ok(inbox.recent(10).some(e => e.subject === `goal-review:${goal.id}`), '收据回流产生可信验收事件');
  assert.equal(review(f.protocol, f.root, goal.id).status, 'accepted');
  await monitor.tick();
  await monitor.tick();
  assert.equal(f.protocol.getGoal(goal.id).status, 'accepted', '投递失败不冒充已送达');
});

test('5. 主验收失败后监控只唤醒主 Agent，显式返工新建 run 且不复用旧收据', async t => {
  const f = fixture(t);
  const workspace = project(f.root, 'repo-e');
  const goal = f.protocol.registerTaskFile(spec(workspace, {task_id: 'task-e'}), join(f.root, 'e.json'));
  const first = await f.service.createDirectRun({goalId: goal.id});
  complete(f, goal.id);
  assert.equal((await f.service.reconcile(goal.id)).status, 'executed');
  assert.equal(review(f.protocol, f.root, goal.id, 'failed').status, 'rework');
  f.runner.blocks = true;
  const inbox = new RelayInbox(f.db), events = new GoalEvents(f.db);
  t.after(() => { inbox.close(); events.close(); });
  const orchestrator = new GoalOrchestrator(f.protocol, f.herdr, workspace, f.stateRoot, f.runner);
  const monitor = new GoalMonitor(f.protocol, orchestrator, events, async () => {}, async () => {},
    undefined, undefined, new GoalReviewRelay(f.protocol, inbox), f.service);
  t.after(() => monitor.stop());
  await monitor.tick();
  await monitor.tick();
  assert.equal(f.protocol.getGoal(goal.id).activeRunId, first.runId, '观察器不自动创建返工 run');
  assert.equal(f.runner.launches.length, 1);
  assert.equal(f.runner.runs.length, 0);
  const followups = inbox.recent(20).filter(e => e.subject === `goal-closeout:${goal.id}`);
  assert.equal(followups.length, 1, '重复 tick 只生成同一持久事件');
  const relay = new GoalReviewRelay(f.protocol, inbox);
  assert.equal(relay.followupValid(followups[0]!), true);
  assert.match(relay.renderFollowup(followups[0]!), /task_run_record/);
  // 主 Agent 读失败证据后显式启动，沿原工作区换出新 run。
  const reworkPrompt = '返工要求：补上来源的发布日期';
  await f.service.recordExternalRun({goalId:goal.id,prompt:reworkPrompt});
  assert.ok(f.runner.launches[1]!.prompt.includes(reworkPrompt));
  const second = f.protocol.getGoal(goal.id);
  assert.notEqual(second.activeRunId, first.runId);
  assert.equal(second.reworkCount, 1);
  assert.equal(f.runner.launches.length, 2);
  assert.equal(f.runner.launches[1]!.dir, join(f.stateRoot, goal.id, second.activeRunId!, 'coder'));
  assert.notEqual(f.runner.launches[1]!.dir, f.runner.launches[0]!.dir);
  assert.equal(relay.followupValid(followups[0]!), false, '新 run 启动后旧接续事件失效');
});

test('返工排队后重开任务库仍使用原指令和超时', async t => {
  const f = fixture(t);
  const repo = project(f.root, 'queued-rework');
  const goal = f.protocol.registerTaskFile(spec(repo, {task_id: 'queued-rework'}), join(f.root, 'task.json'));
  await f.service.createDirectRun({goalId: goal.id});
  complete(f, goal.id);
  await f.service.reconcile(goal.id);
  assert.equal(review(f.protocol, f.root, goal.id, 'failed').status, 'rework');

  f.protocol.setExecutionLimit({maxConcurrent: 1});
  const blocker = f.protocol.createGoal({title:'occupied', instruction:'fixture', acceptance:[{text:'done'}]});
  f.protocol.startRun(blocker.id, 'pi-runner', join(f.root, 'occupied'));
  const prompt = '返工附加：逐段核对引用并写出页码';
  assert.equal((await f.service.recordExternalRun({goalId:goal.id, prompt, timeoutMs:123000})).queued, true);
  assert.equal(f.runner.launches.length, 1);
  assert.equal(JSON.stringify(f.protocol.queuedExecutions()).includes(prompt), false);
  f.protocol.requestCancellation(blocker.id);
  f.protocol.confirmCancellation(blocker.id, f.protocol.getGoal(blocker.id).activeRunId!);

  const reopened = new DeliveryProtocol(f.db);
  const service = new HerdrGoals(f.db, reopened, f.ledger, f.herdr, f.stateRoot, f.runner);
  t.after(() => { service.close(); reopened.close(); });
  await assert.rejects(service.recordExternalRun({goalId:goal.id, prompt:'不同的说明', timeoutMs:123000}), /排队参数已固定/);
  await service.resumeQueued(goal.id);
  await service.resumeQueued(goal.id);
  assert.equal(f.runner.launches.length, 2);
  assert.equal(f.runner.launches[1]!.timeoutMs, 123000);
  assert.equal(f.runner.launches[1]!.cwd, f.runner.launches[0]!.cwd);
  assert.ok(f.runner.launches[1]!.prompt.includes(prompt));
  assert.ok(f.runner.launches[1]!.prompt.includes(goal.instruction));
});

test('源码身份独立于 HTML 报告：领取、提交与投递前都拒绝变化，不增加业务返工', async t => {
  for (const stage of ['begin','submit','delivery']) {
    const f = fixture(t), workspace = project(f.root, `source-${stage}`);
    const source = join(workspace,'.pi-agent-joye','extensions','knowledge.ts');
    mkdirSync(dirname(source),{recursive:true}); writeFileSync(source,'export const value=1;');
    git(workspace,['add','.']); git(workspace,['commit','-qm','source baseline']);
    const goal = f.protocol.registerTaskFile(spec(workspace,{task_id:`source-${stage}`}),join(f.root,'task.json'));
    await f.service.createDirectRun({goalId:goal.id});
    const output = complete(f,goal.id);
    await f.service.reconcile(goal.id);
    const stored = f.protocol.getActiveRunEvidence(goal.id);
    assert.ok(stored.sourceSnapshot?.commit); assert.ok(stored.sourceSnapshot?.tree);
    assert.ok(stored.sourceSnapshot?.files.some(file=>file.path.endsWith('extensions/knowledge.ts')));
    const run = f.protocol.getActiveRun(goal.id), owner = {sessionId:'main',generation:'source-check'};
    const actual = join(run.workspace!,'.pi-agent-joye','extensions','knowledge.ts');
    const claim = stage === 'submit' ? f.protocol.beginMainReview(goal.id,run.id,owner,f.stateRoot) : undefined;
    if (stage === 'delivery') review(f.protocol,f.root,goal.id);
    const reportHash = createHash('sha256').update(readFileSync(output.artifactPath)).digest('hex');
    writeFileSync(actual,'export const value=2;');
    if (stage === 'begin') assert.throws(()=>f.protocol.beginMainReview(goal.id,run.id,owner,f.stateRoot),/源码快照变化/);
    if (stage === 'submit') {
      const proof = join(f.root,'actual-review.md'); writeFileSync(proof,'已读取源码并检查');
      assert.throws(()=>f.protocol.submitMainReview(claim!.token,f.protocol.mainReviewVerdict(claim!.token,true,proof),owner),/源码快照变化/);
    }
    if (stage === 'delivery') assert.throws(()=>f.protocol.confirmDelivery(goal.id,{channel:'test',target:'test',messageId:'fake'}),/源码快照变化/);
    assert.equal(f.protocol.getGoal(goal.id).reworkCount,0);
    assert.equal(createHash('sha256').update(readFileSync(output.artifactPath)).digest('hex'),reportHash,'报告未变仍须拒绝');
    if(stage==='begin') {
      const inbox=new RelayInbox(f.db);t.after(()=>inbox.close());
      new GoalReviewRelay(f.protocol,inbox).wake(goal.id);
      assert.equal(f.protocol.getGoal(goal.id).status,'needs_reconciliation');
      assert.throws(()=>f.protocol.recoverInvalidatedReview(goal.id,'未确认退出',run.id),/退出/);
      const receipt=JSON.parse(readFileSync(output.receiptPath,'utf8'));
      const recovered=f.protocol.recoverInvalidatedReview(goal.id,'源码已变更，原进程已退出，保留旧收据',run.id,
        {claimed:receipt.identity,state:'gone',detail:'isolated fixture proves recorded worker gone'});
      assert.equal(recovered.status,'rework');assert.equal(recovered.reworkCount,0);
      const next=await f.service.recordExternalRun({goalId:goal.id,prompt:'按当前源码重新执行并验收'});
      assert.notEqual(next.runId,run.id);
    }
  }
});

test('6. 启动响应丢失保留未知，不重发，迟到收据仍可核对', async t => {
  const f = fixture(t);
  const workspace = project(f.root, 'repo-f');
  const goal = f.protocol.registerTaskFile(spec(workspace, {task_id: 'task-f'}), join(f.root, 'f.json'));
  f.runner.failNext = Error('host start response lost');
  const lost = await f.service.createDirectRun({goalId: goal.id});
  assert.equal(lost.submitState, 'unknown', '启动响应丢失保留未知，不当作未执行');
  assert.equal(f.runner.launches.length, 1);
  assert.equal(f.protocol.getGoal(goal.id).status, 'needs_reconciliation');
  // 重启后的监控只对账，不再启动第二个 runner。
  const reopened = new DeliveryProtocol(f.db), ledger = new DelegationLedger(f.db);
  const service = new HerdrGoals(f.db, reopened, ledger, f.herdr, f.stateRoot, f.runner);
  const inbox = new RelayInbox(f.db), events = new GoalEvents(f.db);
  t.after(() => { inbox.close(); events.close(); service.close(); ledger.close(); reopened.close(); });
  const monitor = new GoalMonitor(reopened, new GoalOrchestrator(reopened, f.herdr, workspace, f.stateRoot, f.runner),
    events, async () => {}, async () => {}, undefined, undefined, new GoalReviewRelay(reopened, inbox), service);
  t.after(() => monitor.stop());
  await monitor.tick();
  assert.equal(f.runner.launches.length, 1, '未知启动不自动重发');
  // 迟到收据仍属于原 run，可以正常核对。
  complete(f, goal.id);
  assert.equal((await service.reconcile(goal.id)).status, 'executed');
});

test('7. 取消只按退出证据确认，迟到成功结果不进入验收', async t => {
  const f = fixture(t);
  const workspace = project(f.root, 'repo-g');
  const goal = f.protocol.registerTaskFile(spec(workspace, {task_id: 'task-g'}), join(f.root, 'g.json'));
  const run = await f.service.createDirectRun({goalId: goal.id});
  const orchestrator = new GoalOrchestrator(f.protocol, f.herdr, workspace, f.stateRoot, f.runner);
  assert.equal(orchestrator.cancel(goal.id).status, 'cancelling');
  assert.ok(existsSync(join(f.stateRoot, goal.id, run.runId!, 'coder', 'cancel.json')));
  assert.equal((await f.service.reconcile(goal.id)).status, 'cancelling', '没有退出收据不能确认停止');
  complete(f, goal.id);
  assert.equal((await f.service.reconcile(goal.id)).status, 'cancelled');
  assert.equal(f.protocol.getGoal(goal.id).verification, null);
  assert.equal(f.protocol.getGoal(goal.id).delivery, null);
});

test('8. 启动前失败保留原收据并换出新 run，不算业务返工', async t => {
  const f = fixture(t);
  const workspace = project(f.root, 'repo-h');
  const goal = f.protocol.registerTaskFile(spec(workspace, {task_id: 'task-h'}), join(f.root, 'h.json'));
  const first = await f.service.createDirectRun({goalId: goal.id});
  exitReceipt(f, goal.id, {
    reason: 'preflight_error', error: 'Command not found', launchAttempted: false,
    process: 'not_launched', verdict: 'none', identity: null, exitCode: null, signal: null,
  });
  const recovered = await f.service.reconcile(goal.id);
  assert.equal(recovered.status, 'rework');
  assert.equal(f.protocol.getActiveRun(goal.id).status, 'interrupted');
  const next = await f.service.recordExternalRun({goalId: goal.id, prompt: '修复启动后重试'});
  assert.equal(next.submitState, 'confirmed');
  assert.notEqual(next.runId, first.runId);
  assert.equal(f.runner.launches.length, 2);
  assert.equal(f.protocol.getGoal(goal.id).reworkCount, 0, '基础设施失败不计入业务返工');
});

test('9. 失败收据只标记待核对，重复对账不重复告警', async t => {
  const f = fixture(t);
  const workspace = project(f.root, 'repo-i');
  const goal = f.protocol.registerTaskFile(spec(workspace, {task_id: 'task-i'}), join(f.root, 'i.json'));
  await f.service.createDirectRun({goalId: goal.id});
  exitReceipt(f, goal.id, {
    reason: 'timeout', error: 'timeout', exitCode: 1, signal: null,
    identity: {pid: 4242, creationTime: '2026-01-01T00:00:00.000Z'}, process: 'timeout', verdict: 'none',
    failure: {category: 'infrastructure', kind: 'timeout', retryable: true, detail: 'run budget exhausted'},
  });
  assert.equal((await f.service.reconcile(goal.id)).status, 'needs_reconciliation');
  const before = attentionCount(f, goal.id);
  assert.equal(before, 1);
  assert.equal((await f.service.reconcile(goal.id)).status, 'needs_reconciliation');
  assert.equal(attentionCount(f, goal.id), 1, '已待核对的目标不重复发事件');
});

test('10. 历史绑定目标仍走常驻 Agent，不切换到一次性 runner', async t => {
  const f = fixture(t);
  const workspace = project(f.root, 'repo-j');
  const goal = f.protocol.createGoal({title: 'bound', instruction: 'legacy', acceptance: [{text: 'done'}],
    dispatchMode: 'herdr-direct', reviewStrategy: 'main-pi-review'});
  f.service.db.prepare('INSERT INTO herdr_goal_bindings(goal_id,target,pane_id,workspace,session_json) VALUES(?,?,?,?,?)')
    .run(goal.id, 'helper', 'wTest:p2', workspace, JSON.stringify({kind: 'id', value: 'worker-session'}));
  await assert.rejects(f.service.createDirectRun({goalId: goal.id, agentName: 'helper', workspace}), /不应调用常驻 Agent CLI/);
  assert.equal(f.runner.launches.length, 0, '绑定目标不进入一次性 runner');
});

test('11. 真实监督器与临时 worker 写出收据后才提交（detached 宿主）', async t => {
  const f = fixture(t);
  const workspace = project(f.root, 'repo-k');
  const goal = f.protocol.registerTaskFile(spec(workspace, {task_id: 'task-k', delivery_file_name: 'page.html'}),
    join(f.root, 'k.json'));
  const runner = new EvidenceRunner({
    file: process.execPath,
    args: [fileURLToPath(new URL('./fixtures/finite-worker.mjs', import.meta.url)), 'success'],
  });
  const service = new HerdrGoals(f.db, f.protocol, f.ledger, f.herdr, f.stateRoot, runner);
  t.after(() => service.close());
  const result = await service.createDirectRun({goalId: goal.id});
  assert.equal(result.submitState, 'confirmed');
  assert.equal(result.paneId, null);
  assert.equal(service.owns(goal.id), false);
  const receiptPath = join(f.stateRoot, goal.id, result.runId!, 'coder', 'result.json');
  const deadline = Date.now() + 30_000;
  while (!existsSync(receiptPath)) {
    if (Date.now() > deadline) throw Error('真实监督器未写出收据');
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  // 收据存在不等于业务成功；reconcile 仍按契约核对身份、字段和产物哈希。
  assert.equal((await service.reconcile(goal.id)).status, 'executed');
  assert.equal(f.protocol.getActiveRunEvidence(goal.id).runnerReceipt, receiptPath);
});

test('12. 收据必须带回本轮认领时间；错配不提交，修正后仍可对账', async t => {
  const f = fixture(t);
  const workspace = project(f.root, 'repo-l');
  const goal = f.protocol.registerTaskFile(spec(workspace, {task_id: 'task-l'}), join(f.root, 'l.json'));
  const dispatched = await f.service.createDirectRun({goalId: goal.id});
  const claim = f.protocol.getActiveRun(goal.id).runnerStartedAt;
  assert.ok(claim, '派发时已登记认领时间');
  assert.equal(f.runner.launches[0]!.startedAt, claim, '认领时间随请求进入监督器');
  const {receiptPath} = complete(f, goal.id);
  const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
  writeFileSync(receiptPath, JSON.stringify({...receipt, startedAt: '2020-01-01T00:00:00.000Z'}));
  // 身份错配是证据缺口：对账记录待核对后抛出，不能把这份收据提交为成功。
  await assert.rejects(f.service.reconcile(goal.id), /start identity mismatch/);
  assert.equal(f.protocol.getGoal(goal.id).status, 'needs_reconciliation');
  assert.match(f.protocol.recentEvents(50).find(event => event.type === 'run_attention_required')!.details,
    /start identity mismatch/);
  // 改回同一认领时间后，原收据仍可继续核对；不换 run、不重发。
  writeFileSync(receiptPath, JSON.stringify(receipt));
  assert.equal((await f.service.reconcile(goal.id)).status, 'executed');
  assert.equal(f.protocol.getGoal(goal.id).activeRunId, dispatched.runId);
  assert.equal(f.runner.launches.length, 1);
});

test('13. 监督器已退出且没有收据时登记待核对；仍在运行则保持等待', async t => {
  const recorded = {pid: 777, creationTime: '2026-01-01T00:00:00.000Z'};
  const f = fixture(t, {inspect: () => ({exists: true, creationTime: recorded.creationTime})});
  const workspace = project(f.root, 'repo-m');
  const goal = f.protocol.registerTaskFile(spec(workspace, {task_id: 'task-m'}), join(f.root, 'm.json'));
  await f.service.createDirectRun({goalId: goal.id});
  const runId = f.protocol.getActiveRun(goal.id).id;
  const dir = join(f.stateRoot, goal.id, runId, 'coder');
  writeFileSync(join(dir, 'supervisor.json'), JSON.stringify({
    version: 1, taskId: goal.id, runId, identity: recorded, startedAt: recorded.creationTime,
  }));
  assert.equal((await f.service.reconcile(goal.id)).status, 'running', '监督器仍在运行时保持等待');
  assert.equal(attentionCount(f, goal.id), 0);
  // 同一个 run 换成“操作系统报告该 PID 已不存在”的探针：监督器失联成为可核对事实。
  const gone = new HerdrGoals(f.db, f.protocol, f.ledger, f.herdr, f.stateRoot, f.runner,
    {inspect: () => ({exists: false, creationTime: null})});
  t.after(() => gone.close());
  assert.equal((await gone.reconcile(goal.id)).status, 'needs_reconciliation');
  assert.equal(attentionCount(f, goal.id), 1);
  assert.match(f.protocol.recentEvents(50).find(event => event.type === 'run_attention_required')!.details,
    /监督器已退出且没有 result\.json/);
  assert.equal((await gone.reconcile(goal.id)).status, 'needs_reconciliation');
  assert.equal(attentionCount(f, goal.id), 1, '待核对后不重复告警');
  assert.equal(f.runner.launches.length, 1, '不自动重发');
});

test('14. 超时中断交主 Agent 核查；登记续作后换出新 run，旧收据保持不变', async t => {
  const identity = {pid: 4242, creationTime: '2026-01-01T00:00:00.000Z'};
  const goneProbe: ProcessProbe = {inspect: () => ({exists: false, creationTime: null})};
  const f = fixture(t, goneProbe);
  const workspace = project(f.root, 'repo-n');
  const goal = f.protocol.registerTaskFile(spec(workspace, {task_id: 'task-n'}), join(f.root, 'n.json'));
  const dispatched = await f.service.createDirectRun({goalId: goal.id});
  const runId = dispatched.runId!;
  const dir = join(f.stateRoot, goal.id, runId, 'coder');
  writeFileSync(join(dir, 'process.json'), JSON.stringify({version: 1, taskId: goal.id, runId, identity}));
  writeFileSync(join(dir, 'supervisor.json'), JSON.stringify({version: 1, taskId: goal.id, runId,
    identity: {pid: 4241, creationTime: identity.creationTime}}));
  // 超时只是退出事实：评估还要核对旧 worker/监督器已停止，才允许交主 Agent 核查。
  const receiptPath = exitReceipt(f, goal.id, {reason: 'timeout', verdict: 'timeout', process: 'timeout',
    exitCode: 1, launchAttempted: true, identity});
  const original = readFileSync(receiptPath, 'utf8');
  const inbox = new RelayInbox(f.db), events = new GoalEvents(f.db);
  t.after(() => { inbox.close(); events.close(); });
  const orchestrator = new GoalOrchestrator(f.protocol, f.herdr, workspace, f.stateRoot, f.runner, goneProbe, {list: () => []});
  const recovery = new GoalRecoveryRelay(f.protocol, inbox, id => orchestrator.recovery(id), id => orchestrator.recoveryAsync(id));
  const monitor = new GoalMonitor(f.protocol, orchestrator, events, async () => {}, async () => {},
    undefined, undefined, undefined, f.service, recovery);
  t.after(() => monitor.stop());

  await monitor.tick();
  assert.equal(f.protocol.getGoal(goal.id).status, 'needs_reconciliation');
  assert.ok(inbox.recent(10).some(event => event.subject === `goal-recovery:${goal.id}`), '超时且停止已核实时自动交可信主 Agent 核查');
  assert.equal(f.runner.launches.length, 1, '核查前不重跑');

  const assessment = orchestrator.recovery(goal.id);
  assert.equal(assessment.action, 'handoff-check');
  assert.equal(assessment.workspace, f.protocol.getActiveRun(goal.id).workspace);
  f.protocol.registerContinuation(goal.id, runId, {
    fingerprint: assessment.fingerprint,
    report: {version: 1 as const, goalId: goal.id, parentRunId: runId, fingerprint: assessment.fingerprint,
      findings: '页面尚未生成', completed: [], missing: ['report.html'], unknown: [],
      nextInstruction: '保留 report.html 的既有约定，补齐页面', inheritance: [],
      parentFiles: assessment.partialFiles.map(item => ({path: item.path, sha256: item.sha256})),
      externalEffects: 'none' as const, workspace: assessment.workspace!, decidedBy: 'test-session'},
    timeoutMs: assessment.requestTimeoutMs,
    revalidate: () => { const fresh = orchestrator.recovery(goal.id);
      return {fingerprint: fresh.fingerprint, executable: fresh.action === 'handoff-check' && fresh.executable, blockers: fresh.blockers}; },
  });
  assert.equal(f.protocol.getGoal(goal.id).status, 'rework');

  await monitor.tick();
  const deadline = Date.now() + 10_000;
  while (f.runner.launches.length < 2 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(f.runner.launches.length, 2, '登记续作后只启动一个新 run');
  const continued = f.protocol.getActiveRun(goal.id);
  assert.notEqual(continued.id, runId);
  assert.equal(continued.origin, 'infrastructure');
  assert.equal(continued.parentRunId, runId);
  assert.equal(continued.workspace, assessment.workspace);
  assert.match(f.runner.launches[1]!.prompt, /续作指令：保留 report\.html 的既有约定，补齐页面/);
  assert.equal(readFileSync(receiptPath, 'utf8'), original, '旧 run 的收据不被改写');

  complete(f, goal.id);
  const done = await f.service.reconcile(goal.id);
  assert.equal(done.status, 'executed');
  assert.equal(done.recoveryCount, 1);
  assert.equal(done.reworkCount, 0, '基础设施续作不占业务返工次数');
});

test('旧独立验收策略在登记前拒绝，不留下无法验收的目标', t => {
  const f = fixture(t), workspace = project(f.root, 'review-policy');
  assert.throws(() => f.protocol.registerTaskFile(
    // 旧任务文件仍可能携带已移除的策略值：类型之外的实际输入，须在登记前拒绝。
    spec(workspace, {task_id: 'review-policy', review_strategy: 'independent-reviewer' as unknown as 'main-pi-review', review_reason: '安全检查'}),
    join(f.root, 'task.json')), /统一由主 Agent/);
  assert.equal(f.protocol.recentGoals().length, 0);
  assert.equal(f.runner.launches.length, 0);
});
