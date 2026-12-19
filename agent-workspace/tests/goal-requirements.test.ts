import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {DeliveryProtocol} from '../src/delivery-protocol.ts';
import {requirementSource} from '../src/goal-requirements.ts';
import {GoalReviewRelay} from '../src/goal-review-relay.ts';
import {RelayInbox} from '../src/relay-inbox.ts';
import type {GoalReview,ReviewClaim} from '../src/goal-review.ts';

const owner={sessionId:'main',generation:'one'};
function fixture(){
  const root=mkdtempSync(join(tmpdir(),'goal-requirements-')),path=join(root,'db');
  const protocol=new DeliveryProtocol(path),other=new DeliveryProtocol(path),inbox=new RelayInbox(path);
  const goal=protocol.createGoal({title:'report',instruction:'produce evidence',acceptance:[{text:'correct'}],reviewStrategy:'main-pi-review'});
  const close=()=>{inbox.close();other.close();protocol.close();rmSync(root,{recursive:true,force:true});};
  return {root,path,protocol,other,inbox,goal,close};
}
function submit(s:ReturnType<typeof fixture>){
  const run=s.protocol.getGoal(s.goal.id).activeRunId!;
  const artifact=join(s.root,'artifact.txt');writeFileSync(artifact,'actual artifact');
  const dir=join(s.root,'runs',s.goal.id,run,'coder');mkdirSync(dir,{recursive:true});
  const business={taskId:s.goal.id,runId:run,reason:'goal_complete',summary:'built',artifacts:[artifact]};
  const runnerReceipt=join(dir,'result.json');
  writeFileSync(runnerReceipt,JSON.stringify({taskId:s.goal.id,runId:run,phase:'coder',reason:'goal_complete',exitCode:0,identity:{pid:1,creationTime:'fixture'},business,
    artifacts:[{path:artifact,size:readFileSync(artifact).length,sha256:createHash('sha256').update(readFileSync(artifact)).digest('hex')}]}));
  s.protocol.submitRun(s.goal.id,run,{summary:'built',artifacts:[artifact],runnerReceipt});
}
function review(s:ReturnType<typeof fixture>,claim:ReviewClaim):GoalReview{
  const log=join(s.root,'review.log');writeFileSync(log,'actual inspection');
  return {goalId:s.goal.id,runId:claim.runId,policyVersion:claim.policyVersion,standardsVersion:claim.standardsVersion,artifactHash:claim.artifactHash,
    items:s.protocol.getGoal(s.goal.id).acceptance.map(c=>({id:c.id!,status:'passed',method:'read actual artifact',summary:'verified',references:[log]}))};
}
const requirement='页面必须包含日期';
test('同一真实用户来源稳定幂等，短字段和否定要求仍是数据，后台和伪造文本拒绝',()=>{
  const session={getSessionId:()=>owner.sessionId,getBranch:()=>[
    {type:'message',id:'old',message:{role:'user',content:'旧要求'}},
    {type:'message',id:'current',message:{role:'user',content:[{type:'text',text:'加日期，不要外发'}]}},
    {type:'message',id:'assistant',message:{role:'assistant',content:'自编要求'}},
  ]};
  assert.equal(requirementSource(session,true,'加日期'),requirementSource(session,true,'不要外发'));
  assert.equal(requirementSource(session,true,'加日期'),JSON.stringify([owner.sessionId,'current']));
  assert.throws(()=>requirementSource(session,false,'加日期'),/前台用户/);
  assert.throws(()=>requirementSource(session,true,'自编要求'),/原文/);
  assert.throws(()=>requirementSource(session,true,'旧要求'),/原文/);
  assert.throws(()=>requirementSource({...session,getBranch:()=>[]},true,'加日期'),/身份/);
});
test('planning 补充同事务进入标准，排队身份不变，重试不增 goal/run/version',()=>{
  const s=fixture();
  try{
    s.protocol.queueExecution(s.goal.id,s.root,10000,'finite');const before=s.protocol.queuedExecutions();
    const input={goalId:s.goal.id,expectedRunId:null,sourceKey:'requirement:user-planning',requirement};
    s.other.rememberRequirement(input);const saved=s.protocol.getGoal(s.goal.id);
    s.protocol.rememberRequirement(input);
    assert.deepEqual(s.protocol.queuedExecutions(),before);assert.equal(s.protocol.recentGoals().length,1);
    assert.equal(saved.activeRunId,null);assert.equal(saved.acceptance.at(-1)?.text,requirement);
    assert.equal(s.protocol.getGoal(s.goal.id).reviewPolicy?.standardsVersion,saved.reviewPolicy?.standardsVersion);
    const running=s.protocol.startRun(s.goal.id,'pi-runner',s.root);
    assert.notEqual(running.activeRunId,null);assert.ok(running.acceptance.some(c=>c.text===requirement));
    assert.throws(()=>s.other.rememberRequirement(input),/运行已变化/);
  }finally{s.close();}
});
test('running 仅保存，重开连接prepare只合并一次，旧 token和candidate恢复不能漏补充',()=>{
  const s=fixture();let reopened:DeliveryProtocol|undefined;
  try{
    s.protocol.startRun(s.goal.id,'pi-runner',s.root);const runId=s.protocol.getGoal(s.goal.id).activeRunId!;
    const input={goalId:s.goal.id,expectedRunId:runId,sourceKey:'requirement:user-running',requirement};
    const before=s.protocol.getGoal(s.goal.id);s.other.rememberRequirement(input);s.protocol.rememberRequirement(input);
    assert.deepEqual(s.protocol.getGoal(s.goal.id).acceptance,before.acceptance);
    assert.equal(s.protocol.applyRequirements(s.goal.id).acceptance.length,before.acceptance.length);
    submit(s);
    assert.throws(()=>s.protocol.beginMainReview(s.goal.id,runId,owner,join(s.root,'runs')),/补充未登记/);
    reopened=new DeliveryProtocol(s.path);
    const relay=new GoalReviewRelay(reopened,s.inbox,id=>reopened!.applyRequirements(id));
    relay.wake(s.goal.id);const updated=s.protocol.getGoal(s.goal.id);
    relay.wake(s.goal.id);assert.equal(s.protocol.getGoal(s.goal.id).reviewPolicy?.standardsVersion,updated.reviewPolicy?.standardsVersion);
    assert.equal(updated.acceptance.filter(c=>c.text===requirement).length,1);
    s.protocol.reviseReviewCriteria(s.goal.id,updated.acceptance.map(c=>c.text===requirement?{...c,required:false}:c),'尝试降为可选');
    assert.throws(()=>s.protocol.beginMainReview(s.goal.id,runId,owner,join(s.root,'runs')),/补充未登记/);
    relay.wake(s.goal.id);
    const claim=s.protocol.beginMainReview(s.goal.id,runId,owner,join(s.root,'runs'));
    const candidate=review(s,claim);mkdirSync(join(s.root,'runs',s.goal.id,runId,'main-review'),{recursive:true});
    writeFileSync(claim.recordPath,JSON.stringify({review:candidate}));
    s.other.rememberRequirement({...input,sourceKey:'requirement:new-user',requirement:'报告还必须显示作者'});
    assert.throws(()=>s.protocol.submitMainReview(claim.token,candidate,owner),/补充未登记/);
    assert.throws(()=>reopened!.recoverMainReview(s.goal.id),/补充未登记/);
    assert.throws(()=>s.protocol.beginMainReview(s.goal.id,runId,owner,join(s.root,'runs')),/补充未登记/);
    relay.wake(s.goal.id);
    assert.throws(()=>s.protocol.submitMainReview(claim.token,candidate,owner),/过期/);
    const next=s.protocol.beginMainReview(s.goal.id,runId,owner,join(s.root,'runs'));assert.equal(next.criteria.length,3);
    const failed=review(s,next);failed.items.at(-1)!.status='failed';
    s.protocol.submitMainReview(next.token,failed,owner);assert.equal(s.protocol.getGoal(s.goal.id).reworkCount,1);
    s.other.rememberRequirement({...input,sourceKey:'requirement:rework',requirement:'还要增加中文标题'});
    assert.throws(()=>s.protocol.startRun(s.goal.id,'pi-runner',s.root),/补充未登记/);
    s.protocol.applyRequirements(s.goal.id);
    const newRun=s.protocol.startRun(s.goal.id,'pi-runner',s.root);assert.notEqual(newRun.activeRunId,runId);
    assert.equal(s.protocol.recentGoals().length,1);assert.equal(newRun.acceptance.length,4);
    assert.throws(()=>s.other.rememberRequirement({...input,sourceKey:'requirement:late'}),/运行已变化/);
  }finally{reopened?.close();s.close();}
});
test('取消、终态和旧run补充明确拒绝，不创建新目标',()=>{
  for(const state of ['cancelling','cancelled','accepted'] as const){
    const s=fixture();
    try{
      s.protocol.startRun(s.goal.id,'pi-runner',s.root);const runId=s.protocol.getGoal(s.goal.id).activeRunId!;
      if(state==='accepted'){submit(s);const claim=s.protocol.beginMainReview(s.goal.id,runId,owner,join(s.root,'runs'));s.protocol.submitMainReview(claim.token,review(s,claim),owner);}
      else{s.protocol.requestCancellation(s.goal.id);if(state==='cancelled')s.protocol.confirmCancellation(s.goal.id,runId);}
      assert.throws(()=>s.other.rememberRequirement({goalId:s.goal.id,expectedRunId:runId,sourceKey:'requirement:late',requirement}),/不能追加/);
      assert.equal(s.protocol.recentGoals().length,1);
    }finally{s.close();}
  }
});
