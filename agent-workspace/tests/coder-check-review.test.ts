import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,existsSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import type {ProcessObservation} from '../src/process-identity.ts';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {DeliveryProtocol} from '../src/delivery-protocol.ts';
import {EvidenceRunner} from '../src/evidence-runner.ts';
import {GoalOrchestrator} from '../src/goal-orchestrator.ts';
import {HerdrClient} from '../src/herdr.ts';
import {recoverGoal} from '../src/goal-recovery.ts';

for(const strategy of ['main-pi-review','independent-reviewer',undefined] as const){
 test(`Coder未通过自检保留为待验收，${strategy==='main-pi-review'?'新主验收':`历史${strategy??'legacy'}`}策略同样只读归一`,{timeout:15000},async()=>{
  const root=mkdtempSync(join(tmpdir(),'coder-check-')),path=join(root,'state.db'),p=new DeliveryProtocol(path);
  const g=p.createGoal({title:'等待标题',instruction:'草稿后等待标题',acceptance:[{text:'报告可读'}],...(strategy?{reviewStrategy:'main-pi-review' as const,reviewReason:'回归执行与验收分离'}: {})});
  if(strategy!=='main-pi-review'){
   // 临时库模拟已登记的旧策略目标；现行入口不再创建，读取时统一归一为主验收。
   const db=new DatabaseSync(path);
   try{db.prepare('UPDATE delivery_goals SET review_policy_json=? WHERE id=?').run(strategy?JSON.stringify({...g.reviewPolicy,strategy}):null,g.id);}
   finally{db.close();}
  }
  const runner=new EvidenceRunner({file:process.execPath,args:[fileURLToPath(new URL('./fixtures/finite-worker.mjs',import.meta.url)),'formal-review-self-check-failed']});
  try{
   const o=new GoalOrchestrator(p,new HerdrClient(),root,join(root,'runs'),runner),result=await o.execute(g.id,10000);
   // 自检未通过只是证据：三种策略都停在待主 Agent 验收，不启动独立验收进程，也不自动返工。
   assert.equal(result.status,'executed');
   assert.equal(result.reworkCount,0);
   assert.equal(p.getGoal(g.id).reviewPolicy.strategy,'main-pi-review');
   assert.equal(p.getActiveRunEvidence(g.id).checks?.[0]?.passed,false);
   assert.equal(existsSync(join(root,'runs',g.id,result.activeRunId!,'reviewer')),false);
   assert.throws(()=>p.confirmDelivery(g.id,{channel:'telegram',target:'fixture',messageId:'1'}),/验收通过/);
  }finally{p.close();}
 });
}

function oldSubmission(){
 const root=mkdtempSync(join(tmpdir(),'old-coder-check-')),path=join(root,'state.db'),p=new DeliveryProtocol(path);
 const goal=p.createGoal({title:'草稿',instruction:'等待用户标题',reviewStrategy:'main-pi-review',acceptance:[{text:'标题为用户输入'}]});
 const run=p.startRun(goal.id,'pi-runner',root),id=run.activeRunId!,dir=join(root,'runs',goal.id,id,'coder');mkdirSync(dir,{recursive:true});
 const artifact=join(root,'report.md'),data=Buffer.from('# 标题待确认');writeFileSync(artifact,data);
 const identity={pid:123,creationTime:'2026-10-24T00:00:00Z'};
 const business={taskId:goal.id,runId:id,reason:'goal_complete',summary:'草稿已完成',artifacts:[artifact],checks:[{name:'用户标题',passed:false,details:'等待输入'}]};
 const receipt=join(dir,'result.json');writeFileSync(receipt,JSON.stringify({taskId:goal.id,runId:id,phase:'coder',reason:'goal_complete',exitCode:0,identity,business,artifacts:[{path:artifact,size:data.length,sha256:createHash('sha256').update(data).digest('hex')}]}));
 writeFileSync(join(dir,'process.json'),JSON.stringify({taskId:goal.id,runId:id,identity}));
 p.submitRun(goal.id,id,{summary:business.summary,checks:business.checks,artifacts:[artifact],runnerReceipt:receipt});
 // 独立数据库重建旧版本的提交状态，真实收据及run_submitted证据保持不变。
 const db=new DatabaseSync(path);db.prepare("UPDATE delivery_goals SET status='blocked' WHERE id=?").run(goal.id);db.prepare("UPDATE delivery_runs SET status='blocked' WHERE id=?").run(id);
 const observation:ProcessObservation={claimed:identity,state:'gone',detail:'fixture exact process has exited'};
 return {root,path,p,db,goal,id,dir,artifact,receipt,observation,close(){db.close();p.close();}};
}

test('旧自检阻塞显式核对原收据后仅恢复待验收，重复恢复不再推进',()=>{
 const s=oldSubmission();try{
  const before=readFileSync(s.receipt,'utf8');
  assert.equal(s.p.reconcileCoderChecks(s.goal.id,s.id,s.observation).status,'executed');
  assert.equal(s.p.getGoal(s.goal.id).reworkCount,0);assert.equal(readFileSync(s.receipt,'utf8'),before);
  assert.throws(()=>s.p.reconcileCoderChecks(s.goal.id,s.id,s.observation));
  const claim=s.p.beginMainReview(s.goal.id,s.id,{sessionId:'s',generation:'g'},join(s.root,'runs'));
  const goal=s.p.submitMainReview(claim.token,{goalId:s.goal.id,runId:s.id,policyVersion:claim.policyVersion,standardsVersion:claim.standardsVersion,artifactHash:claim.artifactHash,items:[{id:'item-1',status:'unknown',method:'读取草稿',summary:'仍须向用户询问标题',references:[s.artifact]}]},{sessionId:'s',generation:'g'});
  assert.equal(goal.status,'verifying');assert.equal(goal.reworkCount,0);
 }finally{s.close();}
});

test('公开恢复入口接到首次正式自检阻塞时实际调用受保护的对账路径',async()=>{
 const s=oldSubmission();try{
  const orchestrator=new GoalOrchestrator(s.p,new HerdrClient(),s.root,join(s.root,'runs'));
  const result=await recoverGoal(s.goal.id,{protocol:s.p,orchestrator,mainReviewActive:false,herdrGoals:{} as Parameters<typeof recoverGoal>[1]['herdrGoals'],reviewRelay:{} as Parameters<typeof recoverGoal>[1]['reviewRelay']});
  assert.equal(result.goal.status,'executed');assert.equal(result.nextAction,'main-review');
 }finally{s.close();}
});

test('主验收领取前产物变化保留待核对，显式证明退出后只转需新run的返工',async()=>{
 const s=oldSubmission();try{
  s.p.reconcileCoderChecks(s.goal.id,s.id,s.observation);
  writeFileSync(s.artifact,'# 用户标题已经被主代理写入');
  s.p.recordRunIssue(s.goal.id,s.id,'Artifact changed since runner receipt');
  assert.equal(s.p.getGoal(s.goal.id).status,'needs_reconciliation');
  assert.throws(()=>s.p.recoverInvalidatedReview(s.goal.id,'未知退出不能恢复',s.id),/退出/);
  assert.throws(()=>s.p.recoverInvalidatedReview(s.goal.id,'仍存活不能恢复',s.id,{...s.observation,state:'same_process_alive'}),/退出/);
  const orchestrator=new GoalOrchestrator(s.p,new HerdrClient(),s.root,join(s.root,'runs'));
  const result=await recoverGoal(s.goal.id,{protocol:s.p,orchestrator,mainReviewActive:false,herdrGoals:{} as Parameters<typeof recoverGoal>[1]['herdrGoals'],reviewRelay:{} as Parameters<typeof recoverGoal>[1]['reviewRelay']});
  assert.equal(result.goal.status,'rework');assert.equal(result.goal.reworkCount,0);
  assert.equal(s.p.getActiveRun(s.goal.id).status,'interrupted');
  assert.equal(result.nextAction,'inspect');
 }finally{s.close();}
});

for(const variant of ['cancel','snapshot','lease','unchanged']){
 test(`领取前产物变更恢复拒绝${variant}`,()=>{
  const s=oldSubmission();try{
   s.p.reconcileCoderChecks(s.goal.id,s.id,s.observation);
   if(variant!=='unchanged')writeFileSync(s.artifact,'changed before claim');
   s.p.recordRunIssue(s.goal.id,s.id,'Artifact changed since runner receipt');
   if(variant==='cancel')writeFileSync(join(s.dir,'cancel.json'),'{}');
   if(variant==='snapshot'){
    const stored=s.p.getActiveRunEvidence(s.goal.id);stored.artifacts[0].sha256='invalid snapshot';
    s.db.prepare('UPDATE delivery_runs SET evidence_json=? WHERE id=?').run(JSON.stringify(stored),s.id);
   }
   if(variant==='lease')s.p.acquireExecution(s.goal.id,'active-worker');
   assert.throws(()=>s.p.recoverInvalidatedReview(s.goal.id,'对账',s.id,s.observation));
   assert.equal(s.p.getGoal(s.goal.id).status,'needs_reconciliation');
  }finally{s.close();}
 });
}

test('历史无策略行领取前变更同样按主验收恢复，且不写回策略字段',()=>{
 const s=oldSubmission();try{
  s.p.reconcileCoderChecks(s.goal.id,s.id,s.observation);
  writeFileSync(s.artifact,'changed before claim');
  s.p.recordRunIssue(s.goal.id,s.id,'Artifact changed since runner receipt');
  s.db.prepare('UPDATE delivery_goals SET review_policy_json=NULL WHERE id=?').run(s.goal.id);
  const goal=s.p.recoverInvalidatedReview(s.goal.id,'对账',s.id,s.observation);
  assert.equal(goal.status,'rework');
  assert.equal(goal.reviewPolicy.strategy,'main-pi-review');
  const row=s.db.prepare('SELECT review_policy_json FROM delivery_goals WHERE id=?').get(s.goal.id) as {review_policy_json:string|null};
  assert.equal(row.review_policy_json,null,'读取归一不改写历史字段');
 }finally{s.close();}
});

for(const variant of ['changed-artifact','replaced-receipt','stored-evidence','lease','cancel','review','budget','later-run','identity','alive','unverifiable','execution-error']){
 test(`旧提交恢复拒绝${variant}`,()=>{
  const s=oldSubmission();try{
   if(variant==='changed-artifact')writeFileSync(s.artifact,'changed');
   if(variant==='replaced-receipt'){const r=JSON.parse(readFileSync(s.receipt,'utf8'));r.business.summary='replacement';writeFileSync(s.receipt,JSON.stringify(r));}
   if(variant==='stored-evidence')s.db.prepare("UPDATE delivery_runs SET evidence_json='{}' WHERE id=?").run(s.id);
   if(variant==='lease')s.p.acquireExecution(s.goal.id,'other');
   if(variant==='cancel')writeFileSync(join(s.dir,'cancel.json'),'{}');
   if(variant==='review'){
    s.db.prepare("UPDATE delivery_goals SET status='executed' WHERE id=?").run(s.goal.id);
    s.p.beginMainReview(s.goal.id,s.id,{sessionId:'s',generation:'g'},join(s.root,'runs'));
    s.db.prepare("UPDATE delivery_goals SET status='blocked' WHERE id=?").run(s.goal.id);
   }
   if(variant==='budget')s.db.prepare('UPDATE delivery_goals SET rework_count=1 WHERE id=?').run(s.goal.id);
   if(variant==='later-run'){
    s.db.prepare("UPDATE delivery_goals SET status='rework' WHERE id=?").run(s.goal.id);s.p.startRun(s.goal.id,'pi-runner',s.root);
    s.db.prepare("UPDATE delivery_goals SET status='blocked',active_run_id=? WHERE id=?").run(s.id,s.goal.id);
   }
   if(variant==='identity')s.observation.claimed.pid=456;
   if(variant==='alive')s.observation.state='same_process_alive';
   if(variant==='unverifiable')s.observation.state='unverifiable';
   if(variant==='execution-error'){
    const r=JSON.parse(readFileSync(s.receipt,'utf8'));r.business.error='cannot execute';writeFileSync(s.receipt,JSON.stringify(r));
   }
   assert.throws(()=>s.p.reconcileCoderChecks(s.goal.id,s.id,s.observation));
   assert.notEqual(s.p.getGoal(s.goal.id).status,'accepted');
  }finally{s.close();}
 });
}

test('历史无策略行与遗留 Reviewer 目录不阻断自检对账',()=>{
 const s=oldSubmission();try{
  // 旧专审目标留下的 reviewer 目录只是历史文件，不参与恢复判定。
  mkdirSync(join(s.dir,'..','reviewer-1'));
  s.db.prepare('UPDATE delivery_goals SET review_policy_json=NULL WHERE id=?').run(s.goal.id);
  const goal=s.p.reconcileCoderChecks(s.goal.id,s.id,s.observation);
  assert.equal(goal.status,'executed');
  assert.equal(goal.reviewPolicy.strategy,'main-pi-review');
  assert.equal(existsSync(join(s.dir,'..','reviewer-1')),true,'历史目录原样保留');
  const row=s.db.prepare('SELECT review_policy_json FROM delivery_goals WHERE id=?').get(s.goal.id) as {review_policy_json:string|null};
  assert.equal(row.review_policy_json,null,'对账不改写历史策略字段');
 }finally{s.close();}
});
