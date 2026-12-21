import test, { type TestContext } from 'node:test';
import { canonicalPath } from '../src/fs-paths.mjs';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DeliveryProtocol } from '../src/delivery-protocol.ts';
import { BackgroundGoals } from '../src/background-goals.ts';
import { EvidenceRunner } from '../src/evidence-runner.ts';
import { fileURLToPath } from 'node:url';
import { HerdrGoals } from '../src/herdr-goals.ts';
import { DelegationLedger, describeArtifact, publishResult, type DelegationRecord } from '../src/delegation.ts';
import { HerdrClient, HerdrError } from '../src/herdr.ts';
import { GoalOrchestrator } from '../src/goal-orchestrator.ts';
import { GoalMonitor } from '../src/goal-monitor.ts';
import { GoalEvents } from '../src/goal-events.ts';
import { GoalReviewRelay } from '../src/goal-review-relay.ts';
import { observeDelegation } from '../src/coordinator.ts';
import { RelayInbox } from '../src/relay-inbox.ts';
import { recoverGoal } from '../src/goal-recovery.ts';

function fixture(t: TestContext) {
  // 协议保存系统最终路径；临时目录在 CI 上是 8.3 短名，先展开再拼期望路径。
  const root=canonicalPath(mkdtempSync(join(tmpdir(),'herdr-goals-'))),workspace=join(root,'project');mkdirSync(workspace);
  const db=join(root,'state.db'),stateRoot=join(root,'runs');
  const protocol=new DeliveryProtocol(db),ledger=new DelegationLedger(db);
  const state={agent:'idle',seq:1,session:'worker-session',prompts:0,cancels:0,fail:undefined as Error|undefined,registered:false};
  const herdr=new HerdrClient({async run(_file,args){
    if(args[0]==='agent'&&args[1]==='list') return {stdout:JSON.stringify({result:{agents:[
      {name:'helper',pane_id:'wTest:p2',state:state.agent,cwd:workspace,state_change_seq:state.seq,agent_session:{kind:'id',value:state.session}}
    ]}}),stderr:''};
    if(args[1]==='prompt') {
      state.prompts++;
      const check=new DatabaseSync(db,{readOnly:true});
      state.registered=!!check.prepare("SELECT 1 FROM delivery_runs r JOIN delegations d ON d.run_id=r.id AND d.goal_id=r.goal_id JOIN herdr_goal_bindings b ON b.goal_id=r.goal_id AND b.delegation_id=d.id WHERE r.agent='herdr-agent'").get();check.close();
      if(state.fail)throw state.fail;
    }
    if(args[1]==='send-keys')state.cancels++;
    return {stdout:JSON.stringify({result:{agent:{agent:'pi',name:'helper',pane_id:'wTest:p2',state:state.agent,cwd:workspace,state_change_seq:state.seq,agent_session:{kind:'id',value:state.session}}}}),stderr:''};
  }});
  const service=new HerdrGoals(db,protocol,ledger,herdr,stateRoot);
  t.after(()=>{service.close();ledger.close();protocol.close();});
  const input={target:'helper',prompt:'检查代码并给出有依据的报告',acceptance:'报告给出实际代码依据'};
  const publish=(record:DelegationRecord,override?:{runId?:string;artifact?:string;sources?:string[]})=>{
    const path=override?.artifact ?? join(workspace,`${record.runId}.md`);
    if(!override?.artifact)writeFileSync(path,'Actual report with evidence');
    publishResult(dirname(record.resultPath!),{schemaVersion:1,delegationId:record.id,runId:override?.runId ?? record.runId!,resultVersion:1,
      outcome:'completed',summary:'checked',artifacts:[describeArtifact(path)],sources:(override?.sources ?? []).map(describeArtifact),checks:[],issues:[],decisionsRequired:[],publishedAt:new Date().toISOString()});
    return path;
  };
  const review=(goalId:string,status:'passed'|'failed'|'unknown'='passed')=>{
    const goal=protocol.getGoal(goalId);const owner={sessionId:'main',generation:'generation'};
    const claim=protocol.beginMainReview(goal.id,goal.activeRunId!,owner,stateRoot);
    const evidence=join(root,`check-${claim.token}.json`);writeFileSync(evidence,JSON.stringify({actual:'checked',status}));
    return protocol.submitMainReview(claim.token,{goalId:goal.id,runId:goal.activeRunId!,policyVersion:claim.policyVersion,
      standardsVersion:claim.standardsVersion,artifactHash:claim.artifactHash,
      items:claim.criteria.map(c=>({id:c.id!,status,method:'read actual report',summary:'Actual observation',references:[evidence]}))},owner);
  };
  return {root,workspace,db,stateRoot,protocol,ledger,state,herdr,service,input,publish,review};
}

test('a new ordinary delegation is registered before CLI admission and shares formal acceptance',async t=>{
  const f=fixture(t);const {goal,delegation}=await f.service.submit(f.input);
  assert.ok(f.state.registered);assert.equal(goal.status,'running');assert.equal(goal.activeRunId,delegation.runId);
  assert.equal(goal.reviewPolicy?.strategy,'main-pi-review');assert.equal(f.protocol.getActiveRun(goal.id).agent,'herdr-agent');
  f.publish(delegation);assert.equal((await f.service.reconcile(goal.id)).status,'executed');
  assert.equal(f.protocol.getGoal(goal.id).verification,null);
  assert.equal(f.review(goal.id).status,'accepted');
  await f.service.reconcile(goal.id);assert.equal(f.ledger.get(delegation.id).submitState,'resolved');
  f.protocol.confirmDelivery(goal.id,{channel:'mock',target:'isolated',messageId:'fake-receipt'});
  assert.equal(f.protocol.getGoal(goal.id).status,'delivered');
});

test('具名 Herdr 接手在重启后仍暂停推进，原会话空闲后可交回及返工', async t => {
  const f = fixture(t);
  const {goal, delegation} = await f.service.submit(f.input);
  assert.equal((await f.service.handoff(goal.id, 'take')).runId, delegation.runId);
  const reopened = new HerdrGoals(f.db, f.protocol, f.ledger, f.herdr, f.stateRoot);
  t.after(() => reopened.close());
  f.publish(delegation);
  assert.equal((await reopened.reconcile(goal.id)).status, 'running');
  await assert.rejects(reopened.cancel(goal.id), /用户接手/);
  await assert.rejects(reopened.recordExternalRun({goalId:goal.id, prompt:'不应派发'}), /用户接手/);
  f.state.agent = 'working';
  await assert.rejects(reopened.handoff(goal.id, 'return'), /当前回合结束/);
  f.state.agent = 'idle';
  f.state.session = 'different-session';
  await assert.rejects(reopened.handoff(goal.id, 'return'), /会话已变化/);
  assert.equal((await reopened.reconcile(goal.id)).status, 'running');
  f.state.session = 'worker-session';
  await reopened.handoff(goal.id, 'return');
  assert.equal((await reopened.reconcile(goal.id)).status, 'executed');
  assert.equal(f.review(goal.id, 'failed').status, 'rework');
  await reopened.reconcile(goal.id);
  const second = await reopened.recordExternalRun({goalId:goal.id,prompt:'修正上一轮结果'});
  assert.notEqual(second.runId, delegation.runId);
  assert.equal(second.paneId, delegation.paneId);
  assert.equal(f.state.prompts, 2);
});

for (const kind of ['codex', 'claude'] as const) {
  test(`任务先登记，再启动 ${kind}，最后才登记 run 并派发`, async t => {
    const f = fixture(t);
    t.mock.method(f.herdr, 'ensureAgent', async (...[name, workspace, workerKind, options]: Parameters<HerdrClient['ensureAgent']>) => {
      assert.equal(workerKind, kind);
      assert.equal(workspace, f.workspace);
      const registered = f.protocol.taskFileRecord('named-worker');
      assert.equal(f.protocol.getGoal(registered.goalId).activeRunId, null);
      assert.equal(f.state.prompts, 0);
      options?.onPane?.('wTest:p2');
      return {...await f.herdr.getAgent('helper'), name, kind};
    });
    const goal = f.protocol.registerTaskFile({
      task_id: 'named-worker', title: '报告', instruction: '生成可验收报告',
      workspace: f.workspace, acceptance: [{text: '报告包含证据', method: '读取报告'}],
      review_strategy: 'main-pi-review', max_reworks: 1, timeout_seconds: 60,
      delivery_file_name: 'report.md', worker_kind: kind,
    }, join(f.root, 'task.json'));
    const result = await f.service.createDirectRun({goalId: goal.id});
    assert.equal(result.submitState, 'confirmed');
    assert.equal(result.goal.activeRunId, result.runId);
    assert.equal(f.state.prompts, 1);
    assert.ok(f.state.registered);
  });
}

test('已有历史绑定的 herdr-direct 目标仍走常驻 Agent 并记录 run',async t=>{
  const f=fixture(t);
  const goal=f.protocol.createGoal({title:'direct',instruction:'direct task',acceptance:[{text:'done'}],dispatchMode:'herdr-direct',reviewStrategy:'main-pi-review'});
  // 历史绑定先于本次启动存在；新目标没有绑定，会改走一次性 runner。
  f.service.db.prepare('INSERT INTO herdr_goal_bindings(goal_id,target,pane_id,workspace,session_json) VALUES(?,?,?,?,?)')
    .run(goal.id,'helper','wTest:p2',f.workspace,JSON.stringify({kind:'id',value:'worker-session'}));
  const first=await f.service.createDirectRun({goalId:goal.id,agentName:'helper',workspace:f.workspace,prompt:'direct prompt'});
  assert.equal(first.goal.status,'running');
  assert.equal(first.goal.dispatchMode,'herdr-direct');
  assert.equal(f.state.prompts,1);
  assert.deepEqual(f.protocol.queuedExecutions(),[]);
  const binding=f.service.binding(goal.id)!;
  assert.equal(binding.pane_id,'wTest:p2');
  assert.match(binding.session_json!, /worker-session/);
  // 同一 pane 只允许一个活跃委派：后续 run 必须先核对上一轮已结束并释放占用。
  f.ledger.release(binding.delegation_id!,'fixture: 上一轮结果已核对结束');
  const raw=new DatabaseSync(f.db);
  try{raw.prepare("UPDATE delivery_goals SET status='rework' WHERE id=?").run(goal.id);}finally{raw.close();}
  const second=await f.service.recordExternalRun({goalId:goal.id,prompt:'rework prompt'});
  assert.notEqual(second.runId,first.runId);
  assert.equal(f.state.prompts,2);
  assert.equal(f.protocol.getGoal(goal.id).activeRunId,second.runId);
  assert.equal(f.protocol.queuedExecutions().length,0);
});

test('Herdr 容量等待无实际派单，重建后保持原结果路径且只接续一次',async t=>{
  const f=fixture(t);
  const occupied=['a','b'].map(title=>{const goal=f.protocol.createGoal({title,instruction:title,acceptance:[{text:'done'}]});f.protocol.startRun(goal.id,'pi-runner',join(f.root,title));return goal.id;});
  const resultPath=join(f.root,'chosen-result.json');
  const queued=await f.service.submit({...f.input,resultPath});
  assert.equal(queued.goal.status,'planning');assert.equal(queued.delegation.submitState,'rejected');assert.equal(f.state.prompts,0);
  const reopened=new HerdrGoals(f.db,f.protocol,f.ledger,f.herdr,f.stateRoot);
  try {
    await reopened.resumeQueued(queued.goal.id);assert.equal(f.state.prompts,0);
    f.protocol.requestCancellation(occupied[0]!);f.protocol.confirmCancellation(occupied[0]!,f.protocol.getGoal(occupied[0]!).activeRunId!);
    await reopened.resumeQueued(queued.goal.id);assert.equal(f.state.prompts,1);
    assert.equal(f.ledger.get(reopened.binding(queued.goal.id)!.delegation_id!).resultPath,resultPath);
    await reopened.resumeQueued(queued.goal.id);assert.equal(f.state.prompts,1);
  }finally{reopened.close();}
});

test('lost submit response and restart retain one goal/run and never resubmit',async t=>{
  const f=fixture(t);f.state.fail=Error('response lost');const first=await f.service.submit(f.input);
  assert.equal(first.delegation.submitState,'unknown');assert.equal(first.goal.reworkCount,0);
  const restored=new HerdrGoals(f.db,f.protocol,f.ledger,f.herdr,f.stateRoot);t.after(()=>restored.close());
  const again=await restored.submit(f.input);assert.equal(again.goal.id,first.goal.id);assert.equal(f.state.prompts,1);
  f.publish(first.delegation);assert.equal((await restored.reconcile(first.goal.id)).status,'executed');
});

test('idle without this run result is uncertainty, never accepted or a safe retry',async t=>{
  const f=fixture(t);const first=await f.service.submit(f.input);
  assert.equal((await f.service.reconcile(first.goal.id)).status,'needs_reconciliation');
  await f.service.submit(f.input);assert.equal(f.state.prompts,1);assert.equal(f.ledger.active().length,1);
});

test('a trusted pre-admission rejection allows explicit retry without spending business rework',async t=>{
  const f=fixture(t);f.state.fail=new HerdrError('agent_not_ready','not admitted');const first=await f.service.submit(f.input);
  assert.equal(first.goal.status,'rework');assert.equal(first.goal.reworkCount,0);
  f.state.fail=undefined;const again=await f.service.submit(f.input);
  assert.equal(again.goal.id,first.goal.id);assert.notEqual(again.delegation.runId,first.delegation.runId);assert.equal(again.goal.reworkCount,0);
});

test('reconciliation preserves a rejected admission for explicit retry of the same goal',async t=>{
  const f=fixture(t);f.state.fail=new HerdrError('agent_not_ready','not admitted');
  const first=await f.service.submit(f.input);assert.equal(first.delegation.submitState,'rejected');
  await f.service.reconcile(first.goal.id);
  assert.equal(f.ledger.get(first.delegation.id).submitState,'rejected','recovery must not turn a proven rejection into a completed delegation');
  f.state.fail=undefined;const second=await f.service.submit(f.input);
  assert.equal(second.goal.id,first.goal.id);assert.equal(second.goal.reworkCount,0);
});

test('manual recovery of a published Herdr result wakes one main review and never calls the finite recovery',async t=>{
  const f=fixture(t),first=await f.service.submit(f.input);f.publish(first.delegation);
  const inbox=new RelayInbox(f.db);t.after(()=>inbox.close());const relay=new GoalReviewRelay(f.protocol,inbox);
  const orchestrator=new GoalOrchestrator(f.protocol,f.herdr,f.workspace,f.stateRoot);
  orchestrator.recover=async()=>{assert.fail('registered Herdr recovery must not use the finite source');};
  const options={protocol:f.protocol,orchestrator,herdrGoals:f.service,reviewRelay:relay,mainReviewActive:true};
  const firstRecovery=await recoverGoal(first.goal.id,options);assert.equal(firstRecovery.nextAction,'main-review');
  await recoverGoal(first.goal.id,options);assert.equal(f.state.prompts,1);assert.equal(inbox.recent(10).length,1);
  f.review(first.goal.id,'unknown');const uncertain=await recoverGoal(first.goal.id,options);
  assert.match(uncertain.message,/证据未知/);assert.equal(uncertain.goal.reworkCount,0);assert.equal(f.state.prompts,1);
});

test('a stale artifact cannot pass as a new report; a mismatched run cannot enter review',async t=>{
  const f=fixture(t);const first=await f.service.submit(f.input);
  const old=join(f.workspace,'old.md');writeFileSync(old,'old');utimesSync(old,new Date(0),new Date(0));
  f.publish(first.delegation,{artifact:old});await assert.rejects(f.service.reconcile(first.goal.id),/fresh/);
  assert.equal(f.protocol.getGoal(first.goal.id).reworkCount,0);
});

test('a result from a different run is rejected rather than reviewed',async t=>{
  const f=fixture(t);const first=await f.service.submit(f.input);f.publish(first.delegation,{runId:'old-run'});
  await assert.rejects(f.service.reconcile(first.goal.id),/stale|changed/);
  assert.equal(f.protocol.getGoal(first.goal.id).status,'needs_reconciliation');
});

test('changed published files invalidate the same formal main-review gate',async t=>{
  const f=fixture(t);const first=await f.service.submit(f.input);const path=f.publish(first.delegation);
  await f.service.reconcile(first.goal.id);writeFileSync(path,'changed after publication');
  assert.throws(()=>f.review(first.goal.id),/changed/);assert.equal(f.protocol.getGoal(first.goal.id).status,'executed');
});

test('main verdict waits for explicit same-agent rework, with a fresh run/result binding',async t=>{
  const f=fixture(t);const first=await f.service.submit({...f.input,maxReworks:1});f.publish(first.delegation);
  await f.service.reconcile(first.goal.id);assert.equal(f.review(first.goal.id,'failed').status,'rework');
  await f.service.reconcile(first.goal.id);await f.service.reconcile(first.goal.id);
  assert.equal(f.protocol.getGoal(first.goal.id).activeRunId,first.goal.activeRunId);assert.equal(f.state.prompts,1);
  const second=await f.service.execute(first.goal.id,f.workspace);assert.equal(second.status,'running');assert.notEqual(second.activeRunId,first.goal.activeRunId);
  await f.service.execute(first.goal.id,f.workspace);assert.equal(f.state.prompts,2);
  const record=f.ledger.get(f.service.binding(first.goal.id)!.delegation_id!);f.publish(record);
  await f.service.reconcile(first.goal.id);assert.equal(f.review(first.goal.id,'failed').status,'blocked');
  await f.service.reconcile(first.goal.id);assert.equal(f.state.prompts,2);assert.equal(f.protocol.getGoal(first.goal.id).reworkCount,2);
});

test('unknown main review retains the run, pane and business retry budget',async t=>{
  const f=fixture(t);const first=await f.service.submit(f.input);f.publish(first.delegation);await f.service.reconcile(first.goal.id);
  assert.equal(f.review(first.goal.id,'unknown').status,'verifying');await f.service.reconcile(first.goal.id);
  assert.equal(f.ledger.get(first.delegation.id).submitState,'confirmed');assert.equal(f.protocol.getGoal(first.goal.id).reworkCount,0);
});

test('cancel acknowledgement and late result do not prove stop; fresh stop generation is required',async t=>{
  const f=fixture(t);const first=await f.service.submit(f.input);f.state.agent='working';
  assert.equal((await f.service.cancel(first.goal.id)).status,'cancelling');f.publish(first.delegation);
  f.state.agent='idle';assert.equal((await f.service.reconcile(first.goal.id)).status,'cancelling');
  await f.service.cancel(first.goal.id);assert.equal(f.state.cancels,1);
  f.state.seq++;assert.equal((await f.service.reconcile(first.goal.id)).status,'cancelled');
  assert.equal(f.protocol.getGoal(first.goal.id).verification,null);
});

test('a replaced Agent session is never cancelled on behalf of the old task',async t=>{
  const f=fixture(t);const first=await f.service.submit(f.input);f.state.session='unrelated-new-session';
  await assert.rejects(f.service.cancel(first.goal.id),/归属/);assert.equal(f.state.cancels,0);
  await assert.rejects(f.service.reconcile(first.goal.id),/会话已更换/);
});

test('a registered child cannot accept its parent or silently start a finite Coder',async t=>{
  const f=fixture(t);const parent=f.protocol.createGoal({title:'parent',instruction:'parent task',acceptance:[{text:'parent result'}],reviewStrategy:'main-pi-review'});
  const child=await f.service.submit({...f.input,goalId:parent.id});f.publish(child.delegation);await f.service.reconcile(child.goal.id);
  f.review(child.goal.id);
  assert.equal(f.protocol.getGoal(parent.id).status,'planning');assert.equal(f.service.binding(child.goal.id)?.parent_goal_id,parent.id);
  const orchestrator=new GoalOrchestrator(f.protocol,f.herdr,f.workspace,f.stateRoot);
  await assert.rejects(orchestrator.execute(child.goal.id),/不能另起/);
});

test('the existing monitor wakes formal review and delivers registered Herdr goals through the shared path',async t=>{
  const f=fixture(t);const first=await f.service.submit(f.input);f.publish(first.delegation);
  const inbox=new RelayInbox(f.db),events=new GoalEvents(f.db);t.after(()=>{inbox.close();events.close();});
  const relay=new GoalReviewRelay(f.protocol,inbox),orchestrator=new GoalOrchestrator(f.protocol,f.herdr,f.workspace,f.stateRoot);
  let delivered=0;const monitor=new GoalMonitor(f.protocol,orchestrator,events,async id=>{delivered++;f.protocol.confirmDelivery(id,{channel:'mock',target:'isolated',messageId:'fake'});},async()=>{},undefined,undefined,relay,f.service);
  await monitor.tick();assert.equal(f.protocol.getGoal(first.goal.id).status,'executed');assert.ok(inbox.recent(4).some(e=>e.subject===`goal-review:${first.goal.id}`));
  const prompt=relay.render(inbox.recent(4).find(e=>e.subject===`goal-review:${first.goal.id}`)!);
  assert.match(prompt,/execution.herdrReceipt/);assert.match(prompt,/验收统一由主 Agent 完成/);
  assert.doesNotMatch(prompt,/调用 goal_review_upgrade/);
  f.review(first.goal.id);await monitor.tick();await monitor.tick();assert.equal(delivered,1);assert.equal(f.protocol.getGoal(first.goal.id).status,'delivered');
});

test('a declared attachment uses the same run-specific file and delivery hash gate',async t=>{
  const f=fixture(t);const first=await f.service.submit({...f.input,deliveryFileName:'index.html',maxReworks:0});
  const path=join(f.workspace,'acceptance-reports',first.goal.activeRunId!,'index.html');mkdirSync(dirname(path),{recursive:true});writeFileSync(path,'<h1>Actual page</h1>');
  f.publish(first.delegation,{artifact:path});await f.service.reconcile(first.goal.id);assert.equal(f.review(first.goal.id).status,'accepted');
  const artifact=describeArtifact(path);
  assert.throws(()=>f.protocol.confirmDelivery(first.goal.id,{channel:'mock',target:'isolated',messageId:'fake',fileName:'index.html',sha256:'wrong',fileSize:artifact.size}),/文件投递回执/);
  f.protocol.confirmDelivery(first.goal.id,{channel:'mock',target:'isolated',messageId:'fake',fileName:'index.html',sha256:artifact.sha256,fileSize:artifact.size});
  assert.equal(f.protocol.getGoal(first.goal.id).status,'delivered');
});

test('old read-only sources are legitimate references, but changing one invalidates acceptance',async t=>{
  const f=fixture(t);const source=join(f.workspace,'source.ts');writeFileSync(source,'original source');utimesSync(source,new Date(0),new Date(0));
  const first=await f.service.submit(f.input);f.publish(first.delegation,{sources:[source]});await f.service.reconcile(first.goal.id);
  writeFileSync(source,'source changed');assert.throws(()=>f.review(first.goal.id),/changed/);
});

test('a published result remains reviewable after the Agent session changes, without taking over the new Agent',async t=>{
  const f=fixture(t);const first=await f.service.submit(f.input);f.publish(first.delegation);f.state.session='new unrelated session';
  assert.equal((await f.service.reconcile(first.goal.id)).status,'executed');assert.equal(f.review(first.goal.id).status,'accepted');
  await f.service.reconcile(first.goal.id);assert.equal(f.ledger.get(first.delegation.id).submitState,'confirmed');assert.equal(f.state.cancels,0);
});

test('missing Agent session identity refuses registration before submitting',async t=>{
  const f=fixture(t);f.state.session='';
  await assert.rejects(f.service.submit(f.input),/会话身份/);
  assert.equal(f.state.prompts,0);assert.equal(f.protocol.recentGoals().length,0);
});

test('a registered result cannot also raise a legacy delegation review event',async t=>{
  const f=fixture(t);const first=await f.service.submit(f.input);f.publish(first.delegation);
  const inbox=new RelayInbox(f.db);t.after(()=>inbox.close());
  const observation=await observeDelegation(f.herdr,f.ledger,inbox,first.delegation.id);
  assert.equal(observation.kind,'registered-goal');assert.equal(inbox.recent(5).length,0);
});


test('三种排队来源重建后按持久顺序尝试，同 tick 后台等待项只处理一次',async t=>{
  const f=fixture(t),attempts:string[]=[];
  f.protocol.setExecutionLimit({maxConcurrent:1});
  const blocker=f.protocol.createGoal({title:'occupied',instruction:'fixture',acceptance:[{text:'done'}]});
  f.protocol.startRun(blocker.id,'pi-runner',join(f.root,'occupied'));
  class TrackedOrchestrator extends GoalOrchestrator {
    override async dispatch(...args:Parameters<GoalOrchestrator['dispatch']>){attempts.push('finite');return super.dispatch(...args);}
  }
  class TrackedBackground extends BackgroundGoals {
    override async advance(goalId:string){attempts.push('background');return super.advance(goalId);}
  }
  class TrackedHerdr extends HerdrGoals {
    override async resumeQueued(goalId:string){attempts.push('herdr');return super.resumeQueued(goalId);}
  }
  const inbox=new RelayInbox(f.db),events=new GoalEvents(f.db);
  const runner=new EvidenceRunner({file:process.execPath,args:[fileURLToPath(new URL('./fixtures/finite-worker.mjs',import.meta.url)),'success']});
  const orchestrator=new TrackedOrchestrator(f.protocol,f.herdr,f.root,f.stateRoot,runner);
  const background=new TrackedBackground(f.db,f.protocol,orchestrator,inbox);
  const a=f.protocol.createGoal({title:'background',instruction:'fixture',acceptance:[{text:'done'}]});
  await background.submit(a.id,join(f.root,'background'),10000);
  const h=await f.service.submit(f.input);
  const b=f.protocol.createGoal({title:'finite',instruction:'fixture',acceptance:[{text:'done'}],reviewStrategy:'main-pi-review'});
  f.protocol.queueExecution(b.id,join(f.root,'finite'),10000,'finite');
  background.close();
  const reopened=new DeliveryProtocol(f.db),restoredBackground=new TrackedBackground(f.db,reopened,orchestrator,inbox);
  const restoredHerdr=new TrackedHerdr(f.db,reopened,f.ledger,f.herdr,f.stateRoot);
  const monitor=new GoalMonitor(reopened,orchestrator,events,async()=>{},async()=>({fixture:true}),undefined,restoredBackground,undefined,restoredHerdr);
  try{
    for(let i=0;i<2;i++){
      attempts.length=0;await monitor.tick();
      assert.deepEqual(attempts,['background','herdr','finite']);
      assert.deepEqual(reopened.queuedExecutions().map(q=>q.goal_id),[a.id,h.goal.id,b.id]);
      assert.equal(f.state.prompts,0);assert.equal(reopened.getGoal(a.id).activeRunId,null);assert.equal(reopened.getGoal(b.id).activeRunId,null);
    }
    f.protocol.requestCancellation(b.id);await monitor.tick();
    assert.equal(reopened.getGoal(b.id).status,'cancelled');assert.equal(reopened.queuedExecutions().some(q=>q.goal_id===b.id),false);
  }finally{await monitor.stop();restoredHerdr.close();restoredBackground.close();reopened.close();events.close();inbox.close();}
});

test('常驻助手整体验收：失败返工回原助手，通过后凭回执交付且保留会话',async t=>{
  const f=fixture(t),first=await f.service.submit({...f.input,maxReworks:1});
  const owner={sessionId:'main',generation:'simple-herdr'};
  const submit=(passed:boolean)=>{
    const goal=f.protocol.getGoal(first.goal.id);
    const claim=f.protocol.beginMainReview(goal.id,goal.activeRunId!,owner,f.stateRoot);
    const evidence=join(f.root,`inspection-${claim.token}.md`);
    writeFileSync(evidence,passed?'实际读取报告，检查通过':'实际读取报告，缺少任务要求的依据');
    return f.protocol.submitMainReview(claim.token,f.protocol.mainReviewVerdict(claim.token,passed,evidence),owner);
  };
  f.publish(first.delegation);await f.service.reconcile(first.goal.id);
  assert.equal(submit(false).status,'rework');
  const waiting=await f.service.reconcile(first.goal.id);
  assert.equal(waiting.activeRunId,first.goal.activeRunId);assert.equal(f.state.prompts,1);
  const retry=await f.service.execute(first.goal.id,f.workspace);
  assert.notEqual(retry.activeRunId,first.goal.activeRunId);
  assert.equal(f.service.binding(first.goal.id)!.pane_id,'wTest:p2');
  assert.equal(f.state.session,'worker-session');assert.equal(f.state.cancels,0);
  const second=f.ledger.get(f.service.binding(first.goal.id)!.delegation_id!);
  f.publish(second);await f.service.reconcile(first.goal.id);
  const accepted=submit(true);assert.equal(accepted.status,'accepted');
  assert.equal(accepted.reworkCount,1);assert.equal(accepted.delivery,null);
  const record=accepted.verification as {record:{path:string}};
  const proof=JSON.parse(readFileSync(record.record.path,'utf8'));
  assert.equal(proof.review.passed,true);assert.equal('items' in proof.review,false);
  f.protocol.confirmDelivery(accepted.id,{channel:'mock',target:'isolated',messageId:'simple-herdr-receipt'});
  await f.service.reconcile(accepted.id);
  assert.equal(f.protocol.getGoal(accepted.id).status,'delivered');
  assert.equal(f.state.prompts,2);assert.equal(f.state.cancels,0);
});

test('已登记目标默认派到常驻助手，保持原目标且重复执行不重派',async t=>{
  const f=fixture(t),goal=f.protocol.createGoal({title:'既有目标',instruction:'检查中文“引号”和 `命令`\n第二行',acceptance:[{text:'报告有依据'}],reviewStrategy:'main-pi-review'});
  const running=await f.service.execute(goal.id,f.workspace,'helper');
  assert.equal(running.id,goal.id);assert.equal(running.status,'running');
  assert.equal(f.protocol.getActiveRun(goal.id).agent,'herdr-agent');
  const binding=f.service.binding(goal.id)!;
  const record=f.ledger.get(binding.delegation_id!);
  const promptPath=join(dirname(record.resultPath!),`prompt-${record.id}.txt`);
  assert.match(readFileSync(promptPath,'utf8'),/中文“引号”和 `命令`\n第二行/);
  await f.service.execute(goal.id,f.workspace,'helper');assert.equal(f.state.prompts,1);
  f.publish(record);await f.service.reconcile(goal.id);
  assert.equal(f.review(goal.id).status,'accepted');assert.equal(f.state.cancels,0);
});

test('未指定助手时使用项目中唯一就绪助手，不存在时不启动有限进程',async t=>{
  const f=fixture(t),goal=f.protocol.createGoal({title:'选择助手',instruction:'检查',acceptance:[{text:'有证据'}],reviewStrategy:'main-pi-review'});
  f.herdr.listAgents=async()=>[];
  await assert.rejects(f.service.execute(goal.id,f.workspace),/选择或通过 Herdr 启动/);
  assert.equal(f.protocol.getGoal(goal.id).activeRunId,null);assert.equal(f.state.prompts,0);
  f.herdr.listAgents=async()=>[await f.herdr.getAgent('helper')];
  assert.equal((await f.service.execute(goal.id,f.workspace)).status,'running');
  assert.equal(f.state.prompts,1);
});

test('常驻首次派发复用既有启动授权检查',async t=>{
  const f=fixture(t),goal=f.protocol.createGoal({title:'条件任务',instruction:'检查',acceptance:[{text:'有证据'}],reviewStrategy:'main-pi-review'});
  f.service.initialStartGuard=()=>{throw Error('等待原授权条件');};
  await assert.rejects(f.service.execute(goal.id,f.workspace,'helper'),/等待原授权条件/);
  assert.equal(f.state.prompts,0);assert.equal(f.protocol.getGoal(goal.id).activeRunId,null);
});

test('pane 停在审批界面时目标转 blocked，恢复工作后回到 running 且不重派',async t=>{
  const f=fixture(t);const {goal,delegation}=await f.service.submit(f.input);
  f.state.agent='blocked';
  let current=await f.service.reconcile(goal.id);
  assert.equal(current.status,'blocked');assert.equal(current.blockOrigin,'herdr');
  assert.equal(current.reworkCount,0);assert.equal(f.protocol.getActiveRun(goal.id).status,'blocked');
  // 重复观察幂等：不再改状态、不重派
  assert.equal((await f.service.reconcile(goal.id)).status,'blocked');
  assert.equal(f.state.prompts,1);
  f.state.agent='working';f.state.seq++;
  current=await f.service.reconcile(goal.id);
  assert.equal(current.status,'running');assert.equal(current.blockOrigin,null);
  f.publish(delegation);assert.equal((await f.service.reconcile(goal.id)).status,'executed');
});

test('pane 阻塞时仍可取消：先回到 running 再走停止核对',async t=>{
  const f=fixture(t);const {goal}=await f.service.submit(f.input);
  f.state.agent='blocked';await f.service.reconcile(goal.id);
  const cancelling=await f.service.cancel(goal.id);
  assert.equal(cancelling.status,'cancelling');
  assert.equal(f.state.cancels,1);
});

test('无法分类的观察记录起点，恢复可分类后清除',async t=>{
  const f=fixture(t);const {goal}=await f.service.submit(f.input);
  f.state.agent='unknown';await f.service.reconcile(goal.id);
  assert.equal(f.protocol.getGoal(goal.id).observationState,'unknown');
  assert.ok(f.protocol.getGoal(goal.id).observationSince);
  f.state.agent='working';await f.service.reconcile(goal.id);
  assert.equal(f.protocol.getGoal(goal.id).observationSince,null);
});
