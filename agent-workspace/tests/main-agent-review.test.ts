import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { DeliveryProtocol } from '../src/delivery-protocol.ts';
import { EvidenceRunner } from '../src/evidence-runner.ts';
import { GoalOrchestrator } from '../src/goal-orchestrator.ts';
import { HerdrClient } from '../src/herdr.ts';
import { GoalEvents } from '../src/goal-events.ts';
import { GoalMonitor } from '../src/goal-monitor.ts';
import { GoalReviewRelay } from '../src/goal-review-relay.ts';
import { RelayInbox, type RelayOwner } from '../src/relay-inbox.ts';
import { registerGoalReviewTools } from '../src/goal-review-tools.ts';
import { RelayPoller } from '../src/relay.ts';
import type { GoalReview, ReviewClaim } from '../src/goal-review.ts';
import {BackgroundGoals} from '../src/background-goals.ts';
import {UserInteractions} from '../src/user-interactions.ts';
import {goalInformation} from '../src/goal-information.ts';

const owner = {sessionId:'main-session',generation:'generation-1'};

test('正式回流未领取前不能运行检查工具；领取后仅当前会话代际可检查',()=>{
  const s=fixture(),inbox=new RelayInbox(s.path),relay=new GoalReviewRelay(s.protocol,inbox);
  try{
    s.protocol.reviseReviewCriteria(s.goal.id,s.protocol.getGoal(s.goal.id).acceptance,'重新领取以核对工具阶段');
    relay.wake(s.goal.id);const event=inbox.recent(1)[0]!;
    assert.equal(relay.toolAllowed(event,'goal_review_begin',owner),true);
    assert.equal(relay.toolAllowed(event,'bash',owner),false);
    assert.equal(relay.toolAllowed(event,'read',owner),false);
    s.protocol.beginMainReview(s.goal.id,s.run.activeRunId!,owner,join(s.root,'runs'));
    assert.equal(relay.toolAllowed(event,'bash',owner),true);
    assert.equal(relay.toolAllowed(event,'read',{...owner,generation:'stale'}),false);
  }finally{inbox.close();s.protocol.close();}
});

test('真实Relay工具门控先要求领取，再开放检查',async()=>{
  const s=fixture(),inbox=new RelayInbox(s.path),relay=new GoalReviewRelay(s.protocol,inbox);let injected:any;
  const poller=new RelayPoller({inbox,generation:owner.generation,quietMs:0,sendMessage:m=>{injected=m;},appendEntry:()=>{},isStillValid:e=>relay.valid(e),render:e=>relay.render(e),allowTool:(e,name)=>relay.toolAllowed(e,name,owner)});
  try{
    s.protocol.reviseReviewCriteria(s.goal.id,s.protocol.getGoal(s.goal.id).acceptance,'工具入口回归');relay.wake(s.goal.id);
    poller.attach({isIdle:()=>true,hasPendingMessages:()=>false,sessionId:()=>owner.sessionId});await poller.tick();poller.onMessageStart({role:'custom',...injected});
    assert.throws(()=>poller.validateTool('bash'),/先调用 goal_review_begin/);poller.validateTool('goal_review_begin');
    const event=inbox.recent(1)[0]!,current=poller.activeOwner(event.id);
    s.protocol.beginMainReview(s.goal.id,event.runId,{sessionId:current.sessionId,generation:current.generation},join(s.root,'runs'));
    poller.validateTool('bash');poller.validateTool('read');
  }finally{poller.detach();inbox.close();s.protocol.close();}
});

test('过期、unknown和标准变化均不开放检查工具',()=>{
  for(const state of ['expired','unknown','revised']){
    const s=fixture(),inbox=new RelayInbox(s.path),relay=new GoalReviewRelay(s.protocol,inbox);
    try{
      if(state==='expired')assert.equal(s.protocol.mainReviewInspectionReady(s.goal.id,owner,s.claim.untilMs+1),false);
      else{
        if(state==='unknown'){const r=review(s);r.items[0]!.status='unknown';s.protocol.submitMainReview(s.claim.token,r,owner);}
        else s.protocol.reviseReviewCriteria(s.goal.id,s.protocol.getGoal(s.goal.id).acceptance,'变更标准');
        const event={subject:`goal-review:${s.goal.id}`} as any;
        assert.equal(relay.toolAllowed(event,'bash',owner),false);assert.equal(relay.toolAllowed(event,'goal_review_retry',owner),true);
      }
    }finally{inbox.close();s.protocol.close();}
  }
});

test('真实工具接收绑定信息事件：幂等新标准、旧token失效、原产物不变、正式失败后仅返工一次',async()=>{
  const s=fixture(),inbox=new RelayInbox(s.path),relay=new GoalReviewRelay(s.protocol,inbox);
  const runner=new EvidenceRunner({file:process.execPath,args:[fileURLToPath(new URL('./fixtures/finite-worker.mjs',import.meta.url)),'title-information']});
  const orchestrator=new GoalOrchestrator(s.protocol,new HerdrClient(),s.root,join(s.root,'runs'),runner);
  const background=new BackgroundGoals(s.path,s.protocol,orchestrator,inbox);
  const interactions=new UserInteractions(s.path,inbox,source=>source.sessionId===owner.sessionId&&source.runId===s.protocol.getGoal(source.taskId).activeRunId&&!['cancelled','accepted','delivered'].includes(s.protocol.getGoal(source.taskId).status));
  const information=goalInformation(interactions,s.protocol,background),tools=new Map<string,any>();let currentOwner:RelayOwner;
  const consume=(id:string)=>{const c=inbox.claim(id,{...owner,pid:process.pid})!;assert.ok(c);currentOwner={...owner,pid:process.pid,token:c.token};assert.ok(inbox.consume(id,c.token,{entry:'fixture',sessionId:owner.sessionId}));};
  registerGoalReviewTools({registerTool(t:any){tools.set(t.name,t);}} as ExtensionAPI,{protocol:s.protocol,inbox,relay,stateRoot:join(s.root,'runs'),requireMain(){},owner(){return currentOwner;},information});
  try{
    const original=readFileSync(s.artifact,'utf8');
    assert.ok(s.protocol.protectedArtifactPaths().includes(s.artifact));
    const row=interactions.create({key:'title',source:{taskId:s.goal.id,runId:s.run.activeRunId!,sessionId:owner.sessionId,goal:true},kind:'information',question:'报告标题是什么？',continuation:'落实用户标题后验收',chatId:1,botId:2});
    interactions.claimSend(row.id);interactions.sent(row.id,100);
    assert.throws(()=>interactions.answer(row.id,'错误消息',{chatId:1,messageId:99,answerId:'wrong'}));
    interactions.answer(row.id,'加法修复验收报告',{chatId:1,messageId:100,answerId:'answer-1'});
    assert.throws(()=>information.beforeSubmit(s.goal.id),/未登记/);
    assert.throws(()=>s.protocol.submitMainReview(s.claim.token,review(s),owner),/未登记/);
    const event=inbox.recent(10).find(e=>e.subject===`interaction:${row.id}`)!;
    assert.equal(information.goalId({...event,runId:'old-run'}),undefined);
    assert.equal(information.goalId({...event,revision:'old-answer'}),undefined);
    consume(event.id);
    await assert.rejects(tools.get('goal_review_begin').execute('bad',{event_id:event.id,goal_id:'other-goal',run_id:event.runId}),/不是当前/);
    assert.equal(tools.has('goal_review_upgrade'),false,'主入口不再暴露专审升级工具');
    // 重复处理同一持久回复不会再次追加要求或递增标准。
    information.apply(event);information.apply(event);
    assert.equal(background.get(s.goal.id),undefined,'实际主 Pi dispatch 路径没有后台阶段登记');
    assert.equal(background.db.prepare('SELECT count(*) AS n FROM background_information_answers WHERE goal_id=?').get(s.goal.id)!.n,1);
    assert.equal(s.protocol.getGoal(s.goal.id).reviewPolicy!.standardsVersion,s.claim.standardsVersion+1);
    assert.throws(()=>s.protocol.submitMainReview(s.claim.token,review(s),owner));
    const routed=await tools.get('goal_review_begin').execute('route',{event_id:event.id,goal_id:s.goal.id,run_id:event.runId});
    assert.equal(routed.terminate,true);assert.equal(inbox.get(event.id)!.state,'handled');
    assert.equal(readFileSync(s.artifact,'utf8'),original);
    const next=inbox.recent(10).find(e=>relay.goalId(e)===s.goal.id&&e.state==='pending')!;assert.ok(next);consume(next.id);
    const started=await tools.get('goal_review_begin').execute('begin',{event_id:next.id,goal_id:s.goal.id,run_id:next.runId});
    const claim=started.details.claim;assert.ok(claim.criteria.some((c:any)=>c.text.includes('加法修复验收报告')));
    assert.equal(existsSync(dirname(claim.inspectionPath)),true);assert.notEqual(claim.inspectionPath,claim.recordPath);
    const result=review(s,claim);result.items.at(-1)!.status='failed';result.items.at(-1)!.summary='原产物尚未落实用户标题';
    await tools.get('goal_review_submit').execute('submit',{event_id:next.id,token:claim.token,review:result});
    assert.equal(s.protocol.getGoal(s.goal.id).status,'rework');assert.equal(s.protocol.getGoal(s.goal.id).reworkCount,1);
    await assert.rejects(tools.get('goal_review_submit').execute('duplicate',{event_id:next.id,token:claim.token,review:result}));
    assert.equal(s.protocol.getGoal(s.goal.id).reworkCount,1);assert.equal(readFileSync(s.artifact,'utf8'),original);
    await orchestrator.dispatch(s.goal.id,10000,s.root);
    const end=Date.now()+15000;
    while(s.protocol.getGoal(s.goal.id).status==='running'){assert.ok(Date.now()<end);await new Promise(r=>setTimeout(r,50));}
    const repaired=s.protocol.getGoal(s.goal.id);assert.equal(repaired.status,'executed');assert.notEqual(repaired.activeRunId,event.runId);
    const output=s.protocol.getActiveRunEvidence(s.goal.id).artifacts[0]!.path;
    assert.match(readFileSync(output,'utf8'),/<h1>加法修复验收报告<\/h1>/);
    assert.equal(readFileSync(s.artifact,'utf8'),original);
    relay.wake(s.goal.id);
    const finalEvent=inbox.recent(20).find(e=>relay.goalId(e)===s.goal.id&&e.runId===repaired.activeRunId&&e.state==='pending')!;consume(finalEvent.id);
    const finalClaim=(await tools.get('goal_review_begin').execute('final',{event_id:finalEvent.id,goal_id:s.goal.id,run_id:finalEvent.runId})).details.claim;
    const passed=review(s,finalClaim);for(const item of passed.items)item.references=[output];
    await tools.get('goal_review_submit').execute('pass',{event_id:finalEvent.id,token:finalClaim.token,review:passed});
    assert.equal(s.protocol.getGoal(s.goal.id).status,'accepted');
    s.protocol.confirmDelivery(s.goal.id,{channel:'fixture',target:'local-only',messageId:'simulated-receipt'});
    assert.equal(s.protocol.getGoal(s.goal.id).status,'delivered');
  }finally{interactions.close();background.close();inbox.close();s.protocol.close();}
});

test('主验收容量等待不消耗 Relay 重试预算，有名额后复用原事件',()=>{
  const s=fixture();let now=Date.now();
  const inbox=new RelayInbox(s.path,{now:()=>now,maxAttempts:1,retryBackoffMs:1});
  const relay=new GoalReviewRelay(s.protocol,inbox);
  try {
    s.protocol.reviseReviewCriteria(s.goal.id,s.protocol.getGoal(s.goal.id).acceptance,'fixture release initial claim');
    relay.wake(s.goal.id);
    const eventId=inbox.enqueue({kind:'result',subject:`goal-review:${s.goal.id}`,runId:s.claim.runId,revision:s.protocol.reviewRevision(s.goal.id)});
    const claimed=inbox.claim(eventId,{...owner,pid:process.pid})!;
    inbox.consume(eventId,claimed.token,{entry:'fixture',sessionId:owner.sessionId});
    const blockers=['b','c'].map(title=>{const goal=s.protocol.createGoal({title,instruction:title,acceptance:[{text:'done'}]});s.protocol.startRun(goal.id,'pi-runner',`${s.root}-${title}`);return goal;});
    assert.throws(()=>s.protocol.beginMainReview(s.goal.id,s.claim.runId,owner,join(s.root,'runs')),/容量已满/);
    inbox.deferGoalReviewCapacity(eventId,{...owner,pid:process.pid,token:claimed.token});
    assert.equal(inbox.get(eventId)?.attempts,0);
    relay.wake(s.goal.id);assert.equal(inbox.get(eventId)?.state,'needs_attention');
    s.protocol.requestCancellation(blockers[0]!.id);s.protocol.confirmCancellation(blockers[0]!.id,s.protocol.getGoal(blockers[0]!.id).activeRunId!);
    now+=10;relay.wake(s.goal.id);assert.equal(inbox.get(eventId)?.state,'pending');
    assert.equal(s.protocol.getGoal(s.goal.id).activeRunId,s.claim.runId);
  }finally{inbox.close();s.protocol.close();}
});
function fixture() {
  const root = mkdtempSync(join(tmpdir(),'main review with spaces '));
  const path = join(root,'state.db');
  const protocol = new DeliveryProtocol(path);
  const goal = protocol.createGoal({title:'report',instruction:'produce evidence',acceptance:[{text:'内容正确'},{text:'可读取',method:'读取文件'}],reviewStrategy:'main-pi-review'});
  const run = protocol.startRun(goal.id,'pi-runner',root);
  const artifact = join(root,'artifact.txt');
  writeFileSync(artifact,'actual artifact');
  const dir = join(root,'runs',goal.id,run.activeRunId!,'coder'); mkdirSync(dir,{recursive:true});
  const business = {taskId:goal.id,runId:run.activeRunId,reason:'goal_complete',summary:'built',artifacts:[artifact]};
  const receipt = {taskId:goal.id,runId:run.activeRunId,phase:'coder',reason:'goal_complete',exitCode:0,identity:{pid:1,creationTime:'fixture'},business,
    artifacts:[{path:artifact,size:readFileSync(artifact).length,sha256:createHash('sha256').update(readFileSync(artifact)).digest('hex')}]};
  const runnerReceipt = join(dir,'result.json'); writeFileSync(runnerReceipt,JSON.stringify(receipt));
  protocol.submitRun(goal.id,run.activeRunId!,{summary:'built',artifacts:[artifact],runnerReceipt});
  const log = join(root,'review.log'); writeFileSync(log,'fixture inspection facts');
  const claim = protocol.beginMainReview(goal.id,run.activeRunId!,owner,join(root,'runs'));
  return {root,path,protocol,goal,run,artifact,log,claim};
}
function review(s: ReturnType<typeof fixture>, claim: ReviewClaim = s.claim): GoalReview {
  return {goalId:s.goal.id,runId:claim.runId,policyVersion:claim.policyVersion,standardsVersion:claim.standardsVersion,artifactHash:claim.artifactHash,
    items:s.protocol.getGoal(s.goal.id).acceptance.map(c=>({id:c.id!,status:'passed',method:'read artifact and check contents',summary:'verified fixture',references:[s.log]}))};
}
test('main acceptance needs all criteria, actual references and the current owner',()=>{
  const s=fixture();
  try {
    // 正式路径没有直接写验收结论的入口：只能通过 goal_review_submit 提交。
    assert.equal('verify' in s.protocol, false);
    const r=review(s);
    assert.throws(()=>s.protocol.submitMainReview(s.claim.token,{...r,items:r.items.slice(1)},owner),/缺项/);
    assert.throws(()=>s.protocol.submitMainReview(s.claim.token,{...r,items:[r.items[0],r.items[0]]},owner),/重复/);
    assert.throws(()=>s.protocol.submitMainReview(s.claim.token,{...r,items:[{...r.items[0],id:'invented'},r.items[1]]},owner),/不存在/);
    assert.throws(()=>s.protocol.submitMainReview(s.claim.token,{...r,items:r.items.map(i=>({...i,references:[join(s.root,'missing')]}))},owner),/ENOENT/);
    assert.throws(()=>s.protocol.submitMainReview(s.claim.token,r,{...owner,generation:'old'}),/generation/);
    assert.equal(s.protocol.submitMainReview(s.claim.token,r,owner).status,'accepted');
    assert.equal(s.protocol.submitMainReview(s.claim.token,r,owner).reworkCount,0);
    assert.throws(()=>s.protocol.submitMainReview(s.claim.token,{...r,items:r.items.map(i=>({...i,status:'failed'}))},owner),/冲突/);
    assert.ok(existsSync(s.claim.recordPath));
  } finally {s.protocol.close();}
});
test('double claim and expired token never rerun Coder',()=>{
  const s=fixture();
  try {
    assert.equal(s.protocol.beginMainReview(s.goal.id,s.run.activeRunId!,owner,join(s.root,'runs')).token,s.claim.token);
    assert.throws(()=>s.protocol.beginMainReview(s.goal.id,s.run.activeRunId!,{...owner,sessionId:'second'},join(s.root,'runs')),/已有领取/);
    const later=s.claim.untilMs+1;
    assert.throws(()=>s.protocol.submitMainReview(s.claim.token,review(s),owner,later),/过期/);
    s.protocol.recoverMainReview(s.goal.id,later);
    const next=s.protocol.beginMainReview(s.goal.id,s.run.activeRunId!,owner,join(s.root,'runs'),later);
    assert.notEqual(next.token,s.claim.token);
    assert.equal(next.runId,s.claim.runId);
    assert.throws(()=>s.protocol.submitMainReview(s.claim.token,review(s),owner,later),/过期/);
  } finally {s.protocol.close();}
});
test('unknown stays pending without business rework, explicit recheck retains old evidence',()=>{
  const s=fixture();
  try {
    const r=review(s);r.items[0].status='unknown';
    assert.equal(s.protocol.submitMainReview(s.claim.token,r,owner).status,'verifying');
    assert.equal(s.protocol.mainReviewWaiting(s.goal.id),false);
    assert.equal(s.protocol.getGoal(s.goal.id).reworkCount,0);
    s.protocol.retryMainReview(s.goal.id,'检查环境现已恢复');
    const next=s.protocol.beginMainReview(s.goal.id,s.run.activeRunId!,owner,join(s.root,'runs'));
    assert.equal(s.protocol.submitMainReview(next.token,review(s,next),owner).status,'accepted');
    assert.ok(existsSync(s.claim.recordPath));
  } finally {s.protocol.close();}
});
test('failed checks create one durable rework action and exhausted budget blocks',()=>{
  const s=fixture();
  try {
    const r=review(s);r.items[0].status='failed';
    assert.equal(s.protocol.submitMainReview(s.claim.token,r,owner).status,'rework');
    assert.equal(s.protocol.hasPendingRework(s.goal.id),true);
    assert.equal(s.protocol.submitMainReview(s.claim.token,r,owner).reworkCount,1);
    const next=s.protocol.startRun(s.goal.id,'pi-runner',s.root);
    assert.notEqual(next.activeRunId,s.run.activeRunId);
    assert.equal(s.protocol.hasPendingRework(s.goal.id),false);
    assert.throws(()=>s.protocol.submitMainReview(s.claim.token,r,owner),/过期/);
  } finally {s.protocol.close();}
});
test('验收后接续跨重启幂等，送达不重复收尾，取消或换 run 使旧事件失效',()=>{
  for(const passed of [false,true]) {
    const s=fixture();
    let inbox=new RelayInbox(s.path),relay=new GoalReviewRelay(s.protocol,inbox);
    try {
      const decision=s.protocol.mainReviewVerdict(s.claim.token,passed,s.log);
      s.protocol.submitMainReview(s.claim.token,decision,owner);
      // 模拟验收已经提交，但还未来得及 enqueue 就崩溃。
      inbox.close(); inbox=new RelayInbox(s.path); relay=new GoalReviewRelay(s.protocol,inbox);
      relay.wakeFollowup(s.goal.id);relay.wakeFollowup(s.goal.id);
      const event=inbox.recent(20).find(e=>relay.followupGoalId(e)===s.goal.id)!;
      assert.ok(event);assert.equal(relay.followupValid(event),true);
      assert.equal(inbox.recent(20).filter(e=>relay.followupGoalId(e)===s.goal.id).length,1);
      if(passed) {
        assert.match(relay.renderFollowup(event),/合入.*安装.*加载.*真实服务/);
        s.protocol.confirmDelivery(s.goal.id,{channel:'fixture',target:'local',messageId:'receipt'});
        relay.wakeFollowup(s.goal.id);
        assert.equal(relay.followupValid(event),true,'送达后仍须核对实际启用');
        assert.equal(inbox.recent(20).filter(e=>relay.followupGoalId(e)===s.goal.id).length,1);
      } else {
        assert.match(relay.renderFollowup(event),/显式登记下一轮/);
        s.protocol.requestCancellation(s.goal.id);
        assert.equal(relay.followupValid(event),false);
        assert.throws(()=>s.protocol.startRun(s.goal.id,'pi-runner',s.root),/不能开始/);
      }
    } finally {inbox.close();s.protocol.close();}
  }
});
test('重注入的收尾与验收事件要求先对账，不重复副作用',()=>{
  const s=fixture(),inbox=new RelayInbox(s.path),relay=new GoalReviewRelay(s.protocol,inbox);
  try{
    const decision=s.protocol.mainReviewVerdict(s.claim.token,true,s.log);
    s.protocol.submitMainReview(s.claim.token,decision,owner);
    const runId=s.protocol.getGoal(s.goal.id).activeRunId!;
    const followup={id:'e1',kind:'result' as const,subject:`goal-closeout:${s.goal.id}`,runId,
      revision:'v1',state:'pending' as const,attempts:1,recoveryCount:1,createdAt:0,updatedAt:0};
    const text=relay.renderFollowup(followup);
    assert.match(text,/重注入/);
    assert.match(text,/只继续未完成部分/);
    assert.match(text,/不重复已经发生的派发、合入、安装、重载或投递/);
    assert.match(text,/先对账再执行/);
    assert.match(text,/不能只核对或只回复/);
    assert.match(text,/task_event_finish/);
    const acceptance={...followup,id:'e2',subject:`goal-review:${s.goal.id}`};
    const acceptanceText=relay.render(acceptance);
    assert.match(acceptanceText,/不重复提交/);
    assert.match(acceptanceText,/不能只查状态/);
  }finally{inbox.close();s.protocol.close();}
});

test('artifact change and cancellation fence late results without counting rework',()=>{
  const s=fixture();
  try {
    writeFileSync(s.artifact,'changed after execution');
    assert.throws(()=>s.protocol.submitMainReview(s.claim.token,review(s),owner),/Artifact changed/);
    assert.equal(s.protocol.getGoal(s.goal.id).reworkCount,0);
    s.protocol.requestCancellation(s.goal.id);
    assert.throws(()=>s.protocol.submitMainReview(s.claim.token,review(s),owner),/过期/);
    const orchestrator=new GoalOrchestrator(s.protocol,new HerdrClient(),s.root,join(s.root,'runs'));
    // 只有 Coder 阶段；没有独立验收进程需要退出收据。
    return orchestrator.recover(s.goal.id).then(g=>assert.equal(g.status,'cancelled')).finally(()=>s.protocol.close());
  } catch(e) {s.protocol.close();throw e;}
});
test('candidate published before failed DB commit is recovered after restart, even after expiry',()=>{
  const s=fixture();
  const raw=new DatabaseSync(s.path);
  raw.exec("CREATE TRIGGER crash_before_accept BEFORE UPDATE OF status ON delivery_goals WHEN NEW.status='accepted' BEGIN SELECT RAISE(ABORT,'fixture crash'); END");
  assert.throws(()=>s.protocol.submitMainReview(s.claim.token,review(s),owner),/fixture crash/);
  assert.ok(existsSync(s.claim.recordPath));
  assert.equal(s.protocol.getGoal(s.goal.id).status,'verifying');
  raw.exec('DROP TRIGGER crash_before_accept');raw.close();s.protocol.close();
  const reopened=new DeliveryProtocol(s.path);
  try {
    assert.equal(reopened.recoverMainReview(s.goal.id,s.claim.untilMs+1).status,'accepted');
    assert.equal(reopened.recoverMainReview(s.goal.id).reworkCount,0);
  } finally {reopened.close();}
});

test('已发布的旧验收候选不能绕过新回复，隐藏待办和重开数据库仍拒绝通过',()=>{
  const s=fixture(),raw=new DatabaseSync(s.path),inbox=new RelayInbox(s.path);
  const interactions=new UserInteractions(s.path,inbox,()=>true);
  try{
    raw.exec("CREATE TRIGGER crash_before_accept BEFORE UPDATE OF status ON delivery_goals WHEN NEW.status='accepted' BEGIN SELECT RAISE(ABORT,'fixture crash'); END");
    assert.throws(()=>s.protocol.submitMainReview(s.claim.token,review(s),owner),/fixture crash/);
    raw.exec('DROP TRIGGER crash_before_accept');
    const row=interactions.create({key:'new-title',source:{taskId:s.goal.id,runId:s.run.activeRunId!,sessionId:owner.sessionId,goal:true},kind:'information',question:'标题？',continuation:'落实标题',chatId:1,botId:2});
    interactions.claimSend(row.id);interactions.sent(row.id,100);interactions.answer(row.id,'新标题',{chatId:1,messageId:100,answerId:'new-answer'});
    raw.prepare("UPDATE relay_inbox SET state='handled' WHERE subject=?").run(`interaction:${row.id}`);
    assert.equal(interactions.pending().length,0);
    assert.throws(()=>s.protocol.recoverMainReview(s.goal.id,s.claim.untilMs+1),/未登记/);
    const reopened=new DeliveryProtocol(s.path);
    try{assert.throws(()=>reopened.recoverMainReview(s.goal.id),/未登记/);assert.equal(reopened.getGoal(s.goal.id).status,'verifying');}finally{reopened.close();}
  }finally{interactions.close();inbox.close();raw.close();s.protocol.close();}
});

test('回复更正替换同问题旧标准；补充落盘后中断可幂等补齐新标准',()=>{
  const s=fixture(),raw=new DatabaseSync(s.path),inbox=new RelayInbox(s.path);
  const background=new BackgroundGoals(s.path,s.protocol,new GoalOrchestrator(s.protocol,new HerdrClient(),s.root,join(s.root,'runs')),inbox);
  background.db.prepare('INSERT INTO background_goals(goal_id,workspace,timeout_ms) VALUES(?,?,?)').run(s.goal.id,s.root,10000);
  const interactions=new UserInteractions(s.path,inbox,()=>true),information=goalInformation(interactions,s.protocol,background);
  try{
    const row=interactions.create({key:'title',source:{taskId:s.goal.id,runId:s.run.activeRunId!,sessionId:owner.sessionId,goal:true},kind:'information',question:'标题？',continuation:'落实标题',chatId:1,botId:2});
    interactions.claimSend(row.id);interactions.sent(row.id,100);interactions.answer(row.id,'旧标题',{chatId:1,messageId:100,answerId:'first'});
    const event=()=>inbox.recent(10).find(e=>e.subject===`interaction:${row.id}`&&e.revision===interactions.get(row.id)!.answerId)!;
    raw.exec("CREATE TRIGGER interrupt_criteria BEFORE UPDATE OF acceptance_json ON delivery_goals BEGIN SELECT RAISE(ABORT,'criteria crash'); END");
    assert.throws(()=>information.apply(event()),/criteria crash/);
    assert.equal(background.get(s.goal.id)!.revision,1);assert.throws(()=>s.protocol.assertInformationCurrent(s.goal.id),/未登记/);
    raw.exec('DROP TRIGGER interrupt_criteria');information.apply(event());
    assert.equal(background.get(s.goal.id)!.revision,1);s.protocol.assertInformationCurrent(s.goal.id);
    const previous=event();
    interactions.answer(row.id,'更正标题',{chatId:1,messageId:100,answerId:'second'});
    assert.equal(information.goalId(previous),undefined);assert.throws(()=>s.protocol.assertInformationCurrent(s.goal.id),/未登记/);
    information.apply(event());information.apply(event());
    const criteria=s.protocol.getGoal(s.goal.id).acceptance.filter(c=>c.id?.startsWith('information:'));
    assert.equal(criteria.length,1);assert.match(criteria[0]!.text,/更正标题/);assert.doesNotMatch(criteria[0]!.text,/旧标题/);
    assert.equal(background.get(s.goal.id)!.revision,2);
  }finally{interactions.close();background.close();inbox.close();raw.close();s.protocol.close();}
});

for(const phase of ['running','criteria-crash'])test(`信息消费后${phase}再退出：真实Relay租约恢复并自动补齐标准`,()=>{
  const s=fixture(),raw=new DatabaseSync(s.path),inbox=new RelayInbox(s.path);
  const background=new BackgroundGoals(s.path,s.protocol,new GoalOrchestrator(s.protocol,new HerdrClient(),s.root,join(s.root,'runs')),inbox);
  background.db.prepare('INSERT INTO background_goals(goal_id,workspace,timeout_ms) VALUES(?,?,?)').run(s.goal.id,s.root,10000);
  const interactions=new UserInteractions(s.path,inbox,()=>true),information=goalInformation(interactions,s.protocol,background);
  try{
    const row=interactions.create({key:'title',source:{taskId:s.goal.id,runId:s.run.activeRunId!,sessionId:owner.sessionId,goal:true},kind:'information',question:'标题？',continuation:'落实标题',chatId:1,botId:2});
    interactions.claimSend(row.id);interactions.sent(row.id,100);interactions.answer(row.id,'恢复标题',{chatId:1,messageId:100,answerId:'recover'});
    const event=inbox.recent(10)[0]!,claimed=inbox.claim(event.id,{...owner,pid:process.pid})!;
    inbox.consume(event.id,claimed.token,{entry:'before-crash',sessionId:owner.sessionId});
    if(phase==='running'){
      raw.prepare("UPDATE delivery_goals SET status='running' WHERE id=?").run(s.goal.id);information.apply(event);
    }else{
      raw.exec("CREATE TRIGGER interrupt_criteria BEFORE UPDATE OF acceptance_json ON delivery_goals BEGIN SELECT RAISE(ABORT,'criteria crash'); END");
      assert.throws(()=>information.apply(event),/criteria crash/);raw.exec('DROP TRIGGER interrupt_criteria');
    }
    assert.equal(background.get(s.goal.id)!.revision,1);assert.throws(()=>s.protocol.assertInformationCurrent(s.goal.id),/未登记/);
    raw.prepare("UPDATE delivery_goals SET status='executed' WHERE id=?").run(s.goal.id);
    const restartedInbox=new RelayInbox(s.path,{now:()=>Date.now()+3600000});
    const restartedInteractions=new UserInteractions(s.path,restartedInbox,()=>true);
    const restarted=goalInformation(restartedInteractions,s.protocol,background);
    try{
      restartedInbox.recoverExpired();assert.equal(restartedInbox.get(event.id)!.state,'needs_attention');
      const relay=new GoalReviewRelay(s.protocol,restartedInbox,id=>restarted.prepare(id));
      relay.wake(s.goal.id);relay.wake(s.goal.id);
      s.protocol.assertInformationCurrent(s.goal.id);
      assert.equal(background.get(s.goal.id)!.revision,1);
      assert.ok(restartedInbox.recent(10).some(e=>relay.goalId(e)===s.goal.id&&e.state==='pending'));
      assert.match(s.protocol.getGoal(s.goal.id).acceptance.at(-1)!.text,/恢复标题/);
      assert.equal(s.protocol.getGoal(s.goal.id).reworkCount,0);
    }finally{restartedInteractions.close();restartedInbox.close();}
  }finally{interactions.close();background.close();inbox.close();raw.close();s.protocol.close();}
});
test('candidate cannot commit after cancellation or historical policy change',()=>{
  for(const kind of ['cancel','historical-policy']) {
    const s=fixture(),raw=new DatabaseSync(s.path);
    try {
      raw.exec("CREATE TRIGGER crash_before_accept BEFORE UPDATE OF status ON delivery_goals WHEN NEW.status='accepted' BEGIN SELECT RAISE(ABORT,'fixture crash'); END");
      assert.throws(()=>s.protocol.submitMainReview(s.claim.token,review(s),owner),/fixture crash/);
      raw.exec('DROP TRIGGER crash_before_accept');
      if(kind==='cancel'){ s.protocol.requestCancellation(s.goal.id); s.protocol.recoverMainReview(s.goal.id,s.claim.untilMs+1); }
      else {
        // 仅模拟旧库在另一进程变更策略版本；读取归一为主验收，但旧 token 的版本必须失配。
        const policy={...s.protocol.getGoal(s.goal.id).reviewPolicy,strategy:'independent-reviewer',version:2};
        raw.prepare('UPDATE delivery_goals SET review_policy_json=? WHERE id=?').run(JSON.stringify(policy),s.goal.id);
        assert.throws(()=>s.protocol.recoverMainReview(s.goal.id,s.claim.untilMs+1),/过期/);
      }
      assert.notEqual(s.protocol.getGoal(s.goal.id).status,'accepted');
    } finally {raw.close();s.protocol.close();}
  }
});

test('standard revision invalidates old token and all new items must be checked',()=>{
  const s=fixture();
  try {
    const r=review(s);
    s.protocol.reviseReviewCriteria(s.goal.id,[...s.goal.acceptance,{id:'added',text:'new requirement',method:'read new section'}],'用户新增要求');
    assert.throws(()=>s.protocol.submitMainReview(s.claim.token,r,owner),/过期/);
    const next=s.protocol.beginMainReview(s.goal.id,s.run.activeRunId!,owner,join(s.root,'runs'));
    assert.equal(next.standardsVersion,2);
    assert.throws(()=>s.protocol.submitMainReview(next.token,{...review(s,next),items:r.items},owner),/缺项/);
  } finally {s.protocol.close();}
});

test('main review exhaustion blocks without creating another execution action',()=>{
  const s=fixture(),raw=new DatabaseSync(s.path);
  try {
    raw.prepare('UPDATE delivery_goals SET max_reworks=0 WHERE id=?').run(s.goal.id);
    const r=review(s);r.items[0].status='failed';
    assert.equal(s.protocol.submitMainReview(s.claim.token,r,owner).status,'blocked');
    assert.equal(s.protocol.hasPendingRework(s.goal.id),false);
  } finally {raw.close();s.protocol.close();}
});

test('formal main-review event waits for user input and abandoned consumption is rechecked',async()=>{
  const s=fixture();
  // Release only the check lease to make a pending formal event; execution remains the same.
  s.protocol.recoverMainReview(s.goal.id,s.claim.untilMs+1);
  let now=1000000, idle=false, injections:any[]=[];
  const inbox=new RelayInbox(':memory:',{now:()=>now,leaseMs:1000,handlingMs:1000,retryBackoffMs:1});
  const relay=new GoalReviewRelay(s.protocol,inbox);relay.wake(s.goal.id);
  const poller=new RelayPoller({inbox,generation:owner.generation,quietMs:0,now:()=>now,sendMessage:m=>injections.push(m),appendEntry:()=>{},isStillValid:e=>relay.valid(e),render:e=>relay.render(e)});
  try {
    poller.attach({isIdle:()=>idle,hasPendingMessages:()=>!idle,sessionId:()=>owner.sessionId});
    await poller.tick();assert.equal(injections.length,0);
    idle=true;await poller.tick();assert.equal(injections.length,1);
    poller.onMessageStart({role:'custom',...injections[0]});
    assert.equal(inbox.recent(1)[0].state,'consumed');
    now+=1001;inbox.recoverExpired();relay.wake(s.goal.id);now+=2;
    await poller.tick();assert.equal(injections.length,2);
    assert.equal(s.protocol.getGoal(s.goal.id).activeRunId,s.claim.runId);
  } finally {poller.detach();inbox.close();s.protocol.close();}
});

test('历史专审策略只读归一为主验收，不再启动专审进程',{timeout:15000},async()=>{
  const root=mkdtempSync(join(tmpdir(),'legacy review ')),path=join(root,'state.db');
  let protocol=new DeliveryProtocol(path);
  assert.throws(()=>protocol.createGoal({title:'review',instruction:'build',acceptance:[{text:'read page'}],reviewStrategy:'independent-reviewer' as unknown as 'main-pi-review',reviewReason:'旧提示要求独立审查'}),/新任务统一由主 Agent 验收/);
  assert.equal(protocol.recentGoals().length,0,'被拒绝的旧调用不能创建目标');
  const goal=protocol.createGoal({title:'review',instruction:'build',acceptance:[{text:'read page'}],reviewStrategy:'main-pi-review'});
  const raw=new DatabaseSync(path);
  // 在临时库构造历史策略；读取时归一，原字段不改写。
  raw.prepare('UPDATE delivery_goals SET review_policy_json=? WHERE id=?')
    .run(JSON.stringify({...goal.reviewPolicy,strategy:'independent-reviewer',reason:'历史专审策略'}),goal.id);
  raw.close();protocol.close();protocol=new DeliveryProtocol(path);
  assert.equal(protocol.getGoal(goal.id).reviewPolicy.strategy,'main-pi-review');
  assert.equal(protocol.getGoal(goal.id).reviewPolicy.version,goal.reviewPolicy.version);
  const runner=new EvidenceRunner({file:process.execPath,args:[fileURLToPath(new URL('./fixtures/finite-worker.mjs',import.meta.url)),'success']});
  const orchestrator=new GoalOrchestrator(protocol,new HerdrClient(),root,join(root,'runs'),runner);
  try {
    assert.equal((await orchestrator.execute(goal.id,10000)).status,'executed');
    const run=protocol.getActiveRun(goal.id);
    assert.equal(existsSync(join(root,'runs',goal.id,run.id,'reviewer','request.json')),false);
  } finally {protocol.close();}
});

test('cancellation of queued rework prevents the pending follow-up from launching',async()=>{
  const s=fixture();
  try {
    const r=review(s);r.items[0].status='failed';
    s.protocol.submitMainReview(s.claim.token,r,owner);
    s.protocol.requestCancellation(s.goal.id);
    assert.equal(s.protocol.hasPendingRework(s.goal.id),false);
    assert.throws(()=>s.protocol.startRun(s.goal.id,'pi-runner',s.root),/不能开始新运行/);
    const orchestrator=new GoalOrchestrator(s.protocol,new HerdrClient(),s.root,join(s.root,'runs'));
    assert.equal((await orchestrator.recover(s.goal.id)).status,'cancelled');
  } finally {s.protocol.close();}
});

test('main review recovers a Coder receipt after restart',async()=>{
  const s=fixture();s.protocol.close();
  const protocol=new DeliveryProtocol(s.path),inbox=new RelayInbox(s.path),relay=new GoalReviewRelay(protocol,inbox);
  try {
    // Reclaimed after expiry; only a new review attempt is scheduled.
    protocol.recoverMainReview(s.goal.id,s.claim.untilMs+1);
    relay.wake(s.goal.id);
    assert.equal(inbox.recent(2).length,1);
    assert.equal(protocol.getGoal(s.goal.id).activeRunId,s.claim.runId);
    const orchestrator=new GoalOrchestrator(protocol,new HerdrClient(),s.root,join(s.root,'runs'));
    assert.equal((await orchestrator.recover(s.goal.id)).status,'verifying');
    assert.equal(existsSync(join(s.root,'runs',s.goal.id,s.claim.runId,'reviewer','request.json')),false);
  } finally {inbox.close();protocol.close();}
});

test('committed acceptance repairs an unfinished Relay event after restart only with intact proof',()=>{
  const s=fixture();const inbox=new RelayInbox(s.path);
  const eventId=inbox.enqueue({kind:'result',subject:`goal-review:${s.goal.id}`,runId:s.claim.runId,revision:s.protocol.reviewRevision(s.goal.id)});
  const claimed=inbox.claim(eventId,{...owner,pid:process.pid})!;
  inbox.consume(eventId,claimed.token,{entry:'fixture',sessionId:owner.sessionId});
  s.protocol.submitMainReview(s.claim.token,review(s),owner);
  inbox.close();s.protocol.close();
  const protocol=new DeliveryProtocol(s.path),reopened=new RelayInbox(s.path),relay=new GoalReviewRelay(protocol,reopened);
  try {
    const record=readFileSync(s.claim.recordPath,'utf8');
    writeFileSync(s.claim.recordPath,'tampered');
    relay.reconcile(s.goal.id);assert.equal(reopened.get(eventId)!.state,'consumed');
    writeFileSync(s.claim.recordPath,record);
    relay.reconcile(s.goal.id);assert.equal(reopened.get(eventId)!.state,'handled');
    relay.reconcile(s.goal.id);assert.equal(protocol.getGoal(s.goal.id).status,'accepted');
    assert.equal(protocol.getGoal(s.goal.id).reworkCount,0);
  } finally {reopened.close();protocol.close();}
});

test('Windows finite Coder dispatch, Relay main acceptance, one rework and delivery', {timeout:30000}, async()=>{
  const root=mkdtempSync(join(tmpdir(),'review integration spaces ')),path=join(root,'state.db');
  const protocol=new DeliveryProtocol(path),inbox=new RelayInbox(path),events=new GoalEvents(path);
  const goal=protocol.createGoal({title:'build',instruction:'build page',acceptance:[{text:'page has required contents'}],reviewStrategy:'main-pi-review',maxReworks:1});
  const runner=new EvidenceRunner({file:process.execPath,args:[fileURLToPath(new URL('./fixtures/finite-worker.mjs',import.meta.url)),'main-rework']});
  const orchestrator=new GoalOrchestrator(protocol,new HerdrClient(),root,join(root,'runs'),runner);
  const relay=new GoalReviewRelay(protocol,inbox);
  let sends=0;
  const monitor=new GoalMonitor(protocol,orchestrator,events,async id=>{sends++;protocol.confirmDelivery(id,{channel:'fixture',target:'test',messageId:'123'});},async()=>assert.fail('unexpected attention'),undefined,undefined,relay);
  const tools=new Map<string,any>();
  let currentOwner:RelayOwner;
  registerGoalReviewTools({registerTool(t:any){tools.set(t.name,t);}} as ExtensionAPI,{protocol,inbox,relay,stateRoot:orchestrator.stateRoot,requireMain(){},owner(){return currentOwner;}});
  const wait=async(status:string)=>{
    const end=Date.now()+15000;
    while(protocol.getGoal(goal.id).status!==status){assert.ok(Date.now()<end,`waiting ${status}, current ${protocol.getGoal(goal.id).status}`);await new Promise(r=>setTimeout(r,50));}
  };
  const check=async(failed:boolean)=>{
    await monitor.tick();
    const event=inbox.recent(20).find(e=>relay.goalId(e)===goal.id&&e.state==='pending')!;assert.ok(event);
    const claim=inbox.claim(event.id,{...owner,pid:process.pid})!;currentOwner={...owner,pid:process.pid,token:claim.token};
    assert.ok(inbox.consume(event.id,claim.token,{entry:'fixture',sessionId:owner.sessionId}));
    const started=await tools.get('goal_review_begin').execute('begin',{event_id:event.id,goal_id:goal.id,run_id:event.runId});
    const c=started.details.claim;
    const artifact=c.execution.artifacts[0].path;assert.match(readFileSync(artifact,'utf8'),/WorkPi/);
    const log=join(root,`${event.runId}-inspection.log`);writeFileSync(log,failed?'required content missing':'content now verified');
    const r:GoalReview={goalId:goal.id,runId:event.runId,policyVersion:c.policyVersion,standardsVersion:c.standardsVersion,artifactHash:c.artifactHash,
      items:c.criteria.map((i:any)=>({id:i.id,status:failed?'failed':'passed',method:'read page',summary:failed?'add required content':'required content exists',references:[log]}))};
    const result=await tools.get('goal_review_submit').execute('submit',{event_id:event.id,token:c.token,review:r});
    assert.equal(result.terminate,true);assert.equal(inbox.get(event.id)!.state,'handled');
    return event.runId;
  };
  try {
    assert.equal((await orchestrator.dispatch(goal.id,10000,root)).status,'running');
    await wait('executed');
    const first=await check(true);
    assert.equal(protocol.getGoal(goal.id).status,'rework');
    await Promise.all([monitor.tick(),monitor.tick()]);
    assert.equal(protocol.getGoal(goal.id).status,'rework');
    const followup=inbox.recent(20).find(e=>relay.followupGoalId(e)===goal.id)!;
    assert.ok(followup);assert.equal(relay.followupValid(followup),true);
    // 模拟主 Pi 读验收问题后显式提交；监控不再自行重跑。
    await orchestrator.dispatch(goal.id,10000,root);
    assert.equal(relay.followupValid(followup),false);
    await wait('executed');
    const second=await check(false);assert.notEqual(first,second);
    assert.match(readFileSync(join(root,'runs',goal.id,second,'coder','prompt.txt'),'utf8'),/add required content/);
    assert.equal(protocol.getGoal(goal.id).reworkCount,1);
    assert.equal(existsSync(join(root,'runs',goal.id,second,'reviewer','request.json')),false);
    await monitor.tick();await monitor.tick();assert.equal(sends,1);assert.equal(protocol.getGoal(goal.id).status,'delivered');
  } finally {await monitor.stop();events.close();inbox.close();protocol.close();}
});

test('整体验收无需逐项记录，实际证据通过或返工且不伪造 items',()=>{
  for(const passed of [true,false]){
    const s=fixture();
    try{
      writeFileSync(s.log,passed?'实际读取产物并执行检查，满足任务要求':'实际读取产物，发现缺少要求的内容');
      const decision=s.protocol.mainReviewVerdict(s.claim.token,passed,s.log);
      const result=s.protocol.submitMainReview(s.claim.token,decision,owner);
      assert.equal(result.status,passed?'accepted':'rework');
      assert.equal(result.reworkCount,passed?0:1);
      const record=JSON.parse(readFileSync(s.claim.recordPath,'utf8'));
      assert.equal(record.review.passed,passed);assert.equal('items' in record.review,false);
      assert.equal(record.references[0].path,s.log);
      assert.equal(s.protocol.submitMainReview(s.claim.token,decision,owner).reworkCount,result.reworkCount);
    }finally{s.protocol.close();}
  }
});

test('整体验收拒绝空证据、错误代际和过期 token',()=>{
  const s=fixture();
  try{
    writeFileSync(s.log,'');
    const decision=s.protocol.mainReviewVerdict(s.claim.token,true,s.log);
    assert.throws(()=>s.protocol.submitMainReview(s.claim.token,decision,owner),/不能为空/);
    writeFileSync(s.log,'实际检查事实');
    assert.throws(()=>s.protocol.submitMainReview(s.claim.token,decision,{...owner,generation:'old'}),/generation/);
    assert.throws(()=>s.protocol.submitMainReview(s.claim.token,decision,owner,s.claim.untilMs+1),/过期/);
    assert.equal(s.protocol.getGoal(s.goal.id).status,'verifying');
  }finally{s.protocol.close();}
});

test('整体验收候选在提交崩溃后可恢复，不改写历史逐项记录',()=>{
  const s=fixture(),raw=new DatabaseSync(s.path);
  try{
    raw.exec("CREATE TRIGGER crash_simple BEFORE UPDATE OF status ON delivery_goals WHEN NEW.status='accepted' BEGIN SELECT RAISE(ABORT,'simple crash'); END");
    const decision=s.protocol.mainReviewVerdict(s.claim.token,true,s.log);
    assert.throws(()=>s.protocol.submitMainReview(s.claim.token,decision,owner),/simple crash/);
    raw.exec('DROP TRIGGER crash_simple');
    s.protocol.close();
    const reopened=new DeliveryProtocol(s.path);
    try{assert.equal(reopened.recoverMainReview(s.goal.id,s.claim.untilMs+1).status,'accepted');}
    finally{reopened.close();}
  }finally{raw.close();}
});

test('实际验收工具支持 passed/evidence 并完成回流事件',async()=>{
  const s=fixture(),inbox=new RelayInbox(s.path),relay=new GoalReviewRelay(s.protocol,inbox),tools=new Map<string,any>();
  try{
    // 领取和事件处置使用同一真实账本，测试不发送外部消息。
    const eventId=inbox.enqueue({kind:'result',subject:`goal-review:${s.goal.id}`,runId:s.claim.runId,revision:s.protocol.reviewRevision(s.goal.id)});
    const claimed=inbox.claim(eventId,{...owner,pid:process.pid})!;
    const relayOwner={...owner,pid:process.pid,token:claimed.token};
    inbox.consume(eventId,claimed.token,{entry:'simple-review-test',sessionId:owner.sessionId});
    registerGoalReviewTools({registerTool(t:any){tools.set(t.name,t);}} as ExtensionAPI,{protocol:s.protocol,inbox,relay,stateRoot:join(s.root,'runs'),owner:()=>relayOwner,requireMain(){}});
    const result=await tools.get('goal_review_submit').execute('submit',{event_id:eventId,token:s.claim.token,passed:true,evidence:s.log});
    assert.equal(result.details.goal.status,'accepted');assert.equal(result.terminate,true);
    assert.equal(inbox.get(eventId)!.state,'handled');
  }finally{inbox.close();s.protocol.close();}
});
