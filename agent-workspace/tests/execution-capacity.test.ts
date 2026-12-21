import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DeliveryProtocol,ExecutionCapacityWait} from '../src/delivery-protocol.ts';
import {GoalOrchestrator} from '../src/goal-orchestrator.ts';
import {HerdrClient} from '../src/herdr.ts';
import {BackgroundGoals} from '../src/background-goals.ts';
import {RelayInbox} from '../src/relay-inbox.ts';
import {GoalMonitor} from '../src/goal-monitor.ts';
import {GoalEvents} from '../src/goal-events.ts';

test('两个名额跨连接共享；未知退出保留名额，队列重开后只启动一次',async()=>{
  const root=mkdtempSync(join(tmpdir(),'execution-capacity-')),path=join(root,'db');
  const protocol=new DeliveryProtocol(path),other=new DeliveryProtocol(path),inbox=new RelayInbox(path);
  let launches=0;
  const runner:any={launch:async()=>{launches++;},read:()=>{throw Error('没有退出证据');}};
  const orchestrator=new GoalOrchestrator(protocol,new HerdrClient(),root,join(root,'runs'),runner);
  const service=new BackgroundGoals(path,protocol,orchestrator,inbox);
  try {
    const goals=['A','B','C'].map(title=>protocol.createGoal({title,instruction:title,acceptance:[{text:'完成'}]}));
    for(const goal of goals){const workspace=join(root,goal.title);mkdirSync(workspace);await service.submit(goal.id,workspace,10000);}
    assert.equal(launches,2);assert.equal(other.getGoal(goals[2]!.id).status,'planning');
    assert.equal(other.queuedExecutions()[0]?.goal_id,goals[2]!.id);
    protocol.recordQueueIssue(goals[2]!.id,'fixture temporary launch failure');
    await service.submit(goals[2]!.id,join(root,'C'),10000);
    assert.equal(protocol.queuedExecutions()[0]!.error,null,'显式同参数重试解除旧异常，容量仍满则继续等待');
    const a=goals[0]!.id,b=goals[1]!.id,c=goals[2]!.id;
    protocol.requestCancellation(a);await service.advance(c);assert.equal(launches,2);
    protocol.confirmCancellation(a,protocol.getGoal(a).activeRunId!);
    await service.advance(c);assert.equal(launches,3);assert.equal(other.queuedExecutions().length,0);
    assert.equal(protocol.getGoal(b).status,'running');
    await service.submit(c,join(root,'C'),10000);assert.equal(launches,3);
  }finally{service.close();inbox.close();other.close();protocol.close();rmSync(root,{recursive:true,force:true});}
});

test('验收也占名额，容量等待不更改 executed 或生成新 run',()=>{
  const root=mkdtempSync(join(tmpdir(),'review-capacity-')),protocol=new DeliveryProtocol(join(root,'db'));
  for(const name of ['a','b','c'])mkdirSync(join(root,name));
  try {
    const goals=['A','B','C'].map(title=>protocol.createGoal({title,instruction:title,acceptance:[{text:'完成'}]}));
    const a=goals[0]!.id;protocol.startRun(a,'fixture',join(root,'a'));
    const artifact=join(root,'report.txt');writeFileSync(artifact,'proof');protocol.submitRun(a,protocol.getGoal(a).activeRunId!,{summary:'fixture',artifacts:[artifact]});
    protocol.startRun(goals[1]!.id,'fixture',join(root,'b'));protocol.startRun(goals[2]!.id,'fixture',join(root,'c'));
    assert.equal(protocol.getGoal(a).status,'executed');
    assert.throws(()=>protocol.startRun(protocol.createGoal({title:'overlap',instruction:'x',acceptance:[{text:'x'}]}).id,'fixture',join(root,'b','child')),ExecutionCapacityWait);
  }finally{protocol.close();rmSync(root,{recursive:true,force:true});}
});

test('排队接续的启动异常持久可见，仅通知一次且不自动重试未知条件',async()=>{
  const root=mkdtempSync(join(tmpdir(),'queue-attention-')),path=join(root,'db');
  const protocol=new DeliveryProtocol(path),events=new GoalEvents(path);let attempts=0,notices=0;
  const goal=protocol.createGoal({title:'queued',instruction:'build',acceptance:[{text:'done'}]});
  protocol.queueExecution(goal.id,join(root,'missing'),1000,'finite');
  const orchestrator={async dispatch(){attempts++;throw Error('工作区身份失效');}} as unknown as GoalOrchestrator;
  const monitor=new GoalMonitor(protocol,orchestrator,events,async()=>{},async()=>{notices++;return {fixture:true};});
  try {
    await monitor.tick();await new Promise(resolve=>setTimeout(resolve,20));
    assert.match(protocol.queuedExecutions()[0]!.error!,/身份失效/);
    await monitor.tick();assert.equal(attempts,1);assert.equal(notices,1);
    assert.equal(protocol.getGoal(goal.id).activeRunId,null);
  }finally{await monitor.stop();events.close();protocol.close();rmSync(root,{recursive:true,force:true});}
});
