import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DeliveryProtocol } from '../src/delivery-protocol.ts';
import { GoalOrchestrator } from '../src/goal-orchestrator.ts';
import { HerdrClient } from '../src/herdr.ts';
import { RelayInbox } from '../src/relay-inbox.ts';
import { GoalRecoveryRelay } from '../src/recovery-relay.ts';
import { diffBaseline } from '../src/run-files.mjs';
import type { DescendantProbe } from '../src/process-identity.ts';
import { systemProcessProbe } from '../src/process-identity.ts';
import type { RunnerRequest } from '../src/evidence-runner.ts';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');

/** 最小真实收据与临时数据库，故障信号经过实际评估、事务和执行请求路径。 */
function fixture(children: DescendantProbe = { list: () => [] }) {
  const root = mkdtempSync(join(tmpdir(), 'recovery-guards-'));
  const workspace = join(root, 'project');
  mkdirSync(workspace);
  const protocol = new DeliveryProtocol(join(root, 'state.db'));
  const goal = protocol.createGoal({ title: 'guards', instruction: '完成本地文件', acceptance: [{ text: '内容完整' }] });
  const parent = protocol.startRun(goal.id, 'pi-runner', workspace, [], undefined, { budgetMs: 1200 }).activeRunId!;
  const dir = join(root, 'runs', goal.id, parent, 'coder');
  mkdirSync(dir, { recursive: true });
  const file = join(workspace, 'partial.txt');
  writeFileSync(file, 'original');
  const identity = { pid: 999991, creationTime: '2026-10-28T01:00:00.000Z' };
  const save = (name: string, value: unknown) => writeFileSync(join(dir, name), JSON.stringify(value));
  save('request.json', { taskId: goal.id, runId: parent, phase: 'coder', timeoutMs: 1200 });
  save('result.json', { taskId: goal.id, runId: parent, phase: 'coder', reason: 'timeout', process: 'timeout',
    exitCode: 1, identity, business: null, artifacts: [] });
  save('process.json', { taskId: goal.id, runId: parent, identity });
  save('supervisor.json', { taskId: goal.id, runId: parent, identity: { ...identity, pid: 999992 } });
  save('drift.json', diffBaseline({}, { [file]: hash('original') }));
  protocol.recordRunIssue(goal.id, parent, 'timeout');
  let request: RunnerRequest | undefined;
  const runner = {
    async run(value: RunnerRequest): Promise<never> { request = value; throw Error('TEST_STOP_BEFORE_WORKER'); },
    read(): never { throw Error('unused'); },
  };
  const orchestrator = new GoalOrchestrator(protocol, new HerdrClient(), root, join(root, 'runs'), runner,
    { inspect: () => ({ exists: false, creationTime: null }) }, children);
  const register = () => {
    const assessment = orchestrator.recovery(goal.id);
    assert.equal(assessment.action, 'handoff-check');
    const report = { version: 1 as const, goalId: goal.id, parentRunId: parent, fingerprint: assessment.fingerprint,
      findings: '已核对原始文件', completed: ['partial.txt'], missing: ['final'], unknown: [], nextInstruction: '补齐 final',
      inheritance: assessment.partialFiles.map(item => ({ path: item.path, sha256: item.sha256, size: item.size })),
      parentFiles: assessment.partialFiles, externalEffects: 'none' as const, workspace };
    return protocol.registerContinuation(goal.id, parent, { fingerprint: assessment.fingerprint, report, timeoutMs: 1200,
      revalidate: () => { const fresh = orchestrator.recovery(goal.id); return { fingerprint: fresh.fingerprint,
        executable: fresh.action === 'handoff-check', blockers: fresh.blockers }; } });
  };
  return { root, workspace, protocol, goal, parent, dir, file, save, orchestrator, register,
    request: () => request, close: () => { protocol.close(); rmSync(root, { recursive: true, force: true }); } };
}

test('父进程退出后仍检查遗留子进程，探针失败保留未知', () => {
  for (const mode of ['alive', 'error'] as const) {
    let calls = 0;
    const s = fixture({ list: () => { calls++; if (mode === 'error') throw Error('CIM unavailable');
      return [{ pid: 55555, creationTime: '2026-10-28T01:01:00.000Z' }]; } });
    try {
      const assessment = s.orchestrator.recovery(s.goal.id);
      assert.ok(calls > 0, '父进程 gone 时不能跳过后代探针');
      assert.equal(assessment.action, 'await-stop-proof');
      assert.equal(assessment.executable, false);
      assert.ok(assessment.blockers.some(text => /子进程|后代/.test(text)));
      // 探针失败只表示这次读不到；Relay 据此保留事件，而不是当作主体变更作废。
      assert.equal(assessment.processEvidenceUnknown, mode === 'error');
    } finally { s.close(); }
  }
});

test('真实 drift.changed 的 after 哈希进入可继承成果', () => {
  const s = fixture();
  try {
    s.save('drift.json', diffBaseline({ [s.file]: hash('before') }, { [s.file]: hash('original') }));
    const assessment = s.orchestrator.recovery(s.goal.id);
    assert.equal(assessment.partialFiles.length, 1);
    assert.equal(assessment.partialFiles[0].sha256, hash('original'));
  } finally { s.close(); }
});

test('旧进程已停止后 PID 被别的进程复用，不应使同一核查事件失效', () => {
  const s = fixture();
  try {
    const gone = s.orchestrator.recovery(s.goal.id);
    const reused = new GoalOrchestrator(s.protocol, new HerdrClient(), s.root, join(s.root, 'runs'), s.orchestrator.runner,
      { inspect: () => ({ exists: true, creationTime: '2026-10-28T02:00:00.000Z' }) }, { list: () => [] }).recovery(s.goal.id);
    assert.equal(reused.action, 'handoff-check');
    assert.equal(reused.fingerprint, gone.fingerprint, 'gone 和 pid_reused 都证明原身份已停止，不是两份业务证据');
  } finally { s.close(); }
});

test('续作实际请求与累计额度使用核准预算，不能被调用参数扩大', async () => {
  const s = fixture();
  try {
    s.register();
    await assert.rejects(s.orchestrator.execute(s.goal.id, 900_000, s.workspace), /TEST_STOP_BEFORE_WORKER/);
    assert.equal(s.request()?.timeoutMs, 1200);
    assert.equal(s.protocol.recoverySupport(s.goal.id).spentMs, 1200);
  } finally { s.close(); }
});

test('排队期间成果变化使核查失效，不能先启动再靠提交检查拒绝', async () => {
  const s = fixture();
  try {
    const receipt = readFileSync(join(s.dir, 'result.json'));
    s.register();
    writeFileSync(s.file, 'changed while queued');
    await assert.rejects(s.orchestrator.execute(s.goal.id, 900_000, s.workspace), /证据|核查|变化/);
    assert.equal(s.request(), undefined, '旧报告失效后不能调用 runner');
    assert.equal(s.protocol.getGoal(s.goal.id).activeRunId, s.parent);
    assert.equal(s.protocol.recoverySupport(s.goal.id).count, 0);
    assert.deepEqual(readFileSync(join(s.dir, 'result.json')), receipt);
  } finally { s.close(); }
});

test('排队期间旧进程重新出现时阻止续作', async () => {
  let alive = false;
  const s = fixture({ list: () => alive ? [{ pid: 55555, creationTime: null }] : [] });
  try {
    s.register(); alive = true;
    await assert.rejects(s.orchestrator.execute(s.goal.id, 900_000, s.workspace), /停止|子进程|证据|核查/);
    assert.equal(s.request(), undefined);
  } finally { s.close(); }
});

test('失效意图保留历史且允许重新核查登记，直接协议调用不能绕过启动核查', async () => {
  const s = fixture();
  try {
    const first = s.register();
    assert.throws(() => s.protocol.startRun(s.goal.id, 'pi-runner', s.workspace), /启动前.*核查/);
    assert.equal(s.protocol.getGoal(s.goal.id).activeRunId, s.parent);
    writeFileSync(s.file, 'changed while queued');
    await assert.rejects(s.orchestrator.execute(s.goal.id, 900_000, s.workspace), /核查/);
    assert.equal(s.protocol.pendingContinuation(s.goal.id), null);
    assert.equal(s.protocol.getGoal(s.goal.id).status, 'needs_reconciliation');
    writeFileSync(s.file, 'original');
    const next = s.register();
    assert.notEqual(next.intentId, first.intentId);
    assert.equal(s.protocol.recoverySupport(s.goal.id).count, 0);
  } finally { s.close(); }
});

test('旧核查处置不能结束新指纹事件', () => {
  const s = fixture();
  try {
    s.register();
    const record = s.protocol.recoveryRecord(s.goal.id, s.parent)!;
    assert.ok(s.protocol.recoveryDisposition(s.goal.id, s.parent, record.fingerprint));
    assert.equal(s.protocol.recoveryDisposition(s.goal.id, s.parent, 'new-evidence'), undefined);
  } finally { s.close(); }
});

test('意图撤回后即使证据恢复原样，仍产生新的可信核查事件', async () => {
  let alive = false;
  const s = fixture({ list: () => alive ? [{ pid: 55555, creationTime: null }] : [] });
  const inbox = new RelayInbox(join(s.root, 'relay.db'));
  const relay = new GoalRecoveryRelay(s.protocol, inbox, id => s.orchestrator.recovery(id));
  try {
    relay.wake(s.goal.id);
    const old = inbox.listPending(5)[0]!;
    s.register(); relay.reconcile(s.goal.id);
    assert.equal(inbox.get(old.id)?.state, 'handled');
    alive = true;
    await assert.rejects(s.orchestrator.execute(s.goal.id, 900_000, s.workspace), /核查/);
    alive = false;
    assert.equal(s.orchestrator.recovery(s.goal.id).action, 'handoff-check');
    assert.ok(relay.wake(s.goal.id));
    relay.reconcile(s.goal.id);
    const pending = inbox.listPending(5);
    assert.equal(pending.length, 1, '不能复用已处理旧事件，也不能被旧报告立即结束');
    assert.notEqual(pending[0].id, old.id);
    assert.ok(relay.valid(pending[0]));
  } finally { inbox.close(); s.close(); }
});

test('Windows：父进程已退出但直接子进程仍存活时，真实探针阻止续作', { skip: process.platform !== 'win32' }, async () => {
  const s = fixture();
  const stopPath = join(s.root, 'stop-child');
  const childCode = `const fs=require('node:fs'); const stop=process.argv[1];
    const timer=setInterval(()=>{if(fs.existsSync(stop)){clearInterval(timer);process.exit(0)}},25);
    setTimeout(()=>process.exit(0),60000);`;
  const parentCode = `const {spawn}=require('node:child_process');
    const child=spawn(process.execPath,['-e',${JSON.stringify(childCode)},process.argv[1]],{detached:true,windowsHide:true,stdio:'ignore'});
    child.unref(); console.log(child.pid); process.stdin.resume(); process.stdin.once('data',()=>process.exit(0));`;
  const parent = spawn(process.execPath, ['-e', parentCode, stopPath], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  let childPid: number | undefined;
  const probe = systemProcessProbe();
  try {
    const [data] = await once(parent.stdout!, 'data');
    childPid = Number(String(data).trim());
    assert.ok(Number.isInteger(childPid) && childPid > 0);
    const identity = { pid: parent.pid!, creationTime: probe.inspect(parent.pid!).creationTime };
    assert.ok(identity.creationTime);
    assert.equal(probe.inspect(childPid).exists, true);
    s.save('process.json', { taskId: s.goal.id, runId: s.parent, identity });
    const receipt = JSON.parse(readFileSync(join(s.dir, 'result.json'), 'utf8'));
    s.save('result.json', { ...receipt, identity });
    const exited = once(parent, 'exit');
    parent.stdin!.write('exit');
    await exited;
    const real = new GoalOrchestrator(s.protocol, new HerdrClient(), s.root, join(s.root, 'runs'), s.orchestrator.runner);
    const assessment = real.recovery(s.goal.id);
    assert.equal(probe.inspect(childPid).exists, true, '夹具必须真实留下存活子进程');
    assert.equal(assessment.action, 'await-stop-proof');
    assert.ok(assessment.blockers.some(text => text.includes(String(childPid))), assessment.blockers.join('；'));
  } finally {
    // 使用夹具自己的停止文件正常退出，不按磁盘 PID 终止进程。
    writeFileSync(stopPath, 'stop');
    if (parent.exitCode === null) parent.kill();
    if (childPid) {
      const deadline = Date.now() + 5000;
      while (probe.inspect(childPid).exists && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
      assert.equal(probe.inspect(childPid).exists, false, '测试子进程必须退出');
    }
    s.close();
  }
});

test('异步系统快照与原实时复核对同一退出证据给出一致指纹',async()=>{
 const f=fixture();try{
  const sync=f.orchestrator.recovery(f.goal.id);
  const asyncAssessment=await f.orchestrator.recoveryAsync(f.goal.id);
  assert.equal(asyncAssessment.action,'handoff-check');
  assert.equal(asyncAssessment.fingerprint,sync.fingerprint);
 }finally{f.protocol.close();rmSync(f.root,{recursive:true,force:true});}
});

for(const mode of ['missing-identity','mismatched-identity','missing-exit'] as const)test(`矛盾超时收据不放行续作：${mode}`,()=>{
 const f=fixture();try{
  const receipt=JSON.parse(readFileSync(join(f.dir,'result.json'),'utf8'));
  if(mode==='missing-identity')receipt.identity=null;
  if(mode==='mismatched-identity')receipt.identity={pid:process.pid,creationTime:'2026-10-28T01:00:00.000Z'};
  if(mode==='missing-exit'){receipt.exitCode=null;receipt.signal=null;}
  f.save('result.json',receipt);
  assert.notEqual(f.orchestrator.recovery(f.goal.id).action,'handoff-check');
  assert.throws(()=>f.register());assert.equal(f.protocol.getGoal(f.goal.id).activeRunId,f.parent);
  assert.equal(f.protocol.getGoal(f.goal.id).recoveryCount,0);assert.equal(f.request(),undefined);
 }finally{f.close();}
});
test('意图登记后收据身份变化，启动事务拒绝创建新 run',async()=>{
 const f=fixture();try{f.register();const receipt=JSON.parse(readFileSync(join(f.dir,'result.json'),'utf8'));receipt.identity=null;f.save('result.json',receipt);
 await assert.rejects(()=>f.orchestrator.execute(f.goal.id,1200,f.workspace));assert.equal(f.request(),undefined);
 assert.equal(f.protocol.getGoal(f.goal.id).recoveryCount,0);assert.equal(f.protocol.getGoal(f.goal.id).activeRunId,f.parent);
 }finally{f.close();}
});

test('真实 Windows pending 恢复事件异步过期核查不阻塞，核心有效性复核不启动同步探针',async()=>{
 const f=fixture(),inbox=new RelayInbox(':memory:');try{
  const relay=new GoalRecoveryRelay(f.protocol,inbox,id=>f.orchestrator.recoveryForRelay(id),id=>f.orchestrator.recoveryAsync(id));
  const a=await f.orchestrator.recoveryAsync(f.goal.id);assert.equal(relay.wake(f.goal.id,a),true);
  let timerAt=0;const start=performance.now();const timer=new Promise<void>(resolve=>setTimeout(()=>{timerAt=performance.now();resolve();},20));
  assert.equal(await inbox.expireStaleAsync(event=>relay.validAsync(event)),0);await timer;
  assert.ok(timerAt-start<250,`异步核查输入延迟 ${timerAt-start}ms`);
  const event=inbox.listPending(1)[0];assert.ok(event);
  f.orchestrator.recovery=()=>{throw Error('禁止同步 OS 恢复入口');};
  for(let n=0;n<5;n++)assert.equal(relay.valid(event),true);
  f.save('result.json',{taskId:f.goal.id,runId:f.parent,phase:'coder',reason:'timeout',exitCode:1,identity:null});
  assert.equal(relay.valid(event),false,'准入快照不能掩盖当前收据变更');
 }finally{inbox.close();f.close();}
});

test('真实取消分类异步等待进程快照，不进入同步进程探针',async()=>{
 const f=fixture();try{
  rmSync(join(f.dir,'result.json'));f.protocol.requestCancellation(f.goal.id);
  f.orchestrator.processProbe.inspect=()=>{throw Error('禁止后台同步进程查询');};
  let timerAt=0;const start=performance.now();const timer=new Promise<void>(resolve=>setTimeout(()=>{timerAt=performance.now();resolve();},20));
  const classification=await f.orchestrator.convergenceAsync(f.goal.id);await timer;
  assert.equal(classification.input.cancellationProcessState,'stopped');assert.ok(timerAt-start<250);
 }finally{f.close();}
});
