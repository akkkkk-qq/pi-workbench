import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,rmSync,renameSync,symlinkSync,existsSync,readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {tmpdir} from 'node:os';import {join} from 'node:path';
import {DeliveryProtocol,type DeliveryGoal} from '../src/delivery-protocol.ts';
import {FollowupStore} from '../src/followups.ts';
import {FollowupEvents,registerFollowupCheckTools} from '../src/followup-events.ts';
import {FollowupExecution,assertAuthorizationQuote,registerFollowupExecutionTools} from '../src/followup-execution.ts';
import {RelayInbox,type RelayOwner} from '../src/relay-inbox.ts';
import {GoalOrchestrator} from '../src/goal-orchestrator.ts';
import {BackgroundGoals} from '../src/background-goals.ts';
import {HerdrClient} from '../src/herdr.ts';
import {EvidenceRunner} from '../src/evidence-runner.ts';
import {GoalMonitor} from '../src/goal-monitor.ts';
import {GoalEvents} from '../src/goal-events.ts';
import type {ExtensionAPI} from '@earendil-works/pi-coding-agent';

function harness(options:{reject?:boolean;defer?:boolean;submitTimeoutMs?:number}={}) {
  const root=mkdtempSync(join(tmpdir(),'followup execute with spaces '));const path=join(root,'state.db'),workspace=join(root,'project');mkdirSync(workspace);
  let now=Date.parse('2030-01-01T00:00:00Z'),calls=0,verified=0;
  const protocol=new DeliveryProtocol(path),inbox=new RelayInbox(path,{now:()=>now});
  const source=protocol.createGoal({title:'source',instruction:'source instruction',acceptance:[{text:'source criterion'}]});
  const target=protocol.createGoal({title:'target',instruction:'target instruction',acceptance:[{text:'target criterion'}]});
  const store=new FollowupStore(path,protocol,()=>now),checks=new FollowupEvents(store,inbox,async()=>({messageIds:[1]}),()=>now);
  let late!:(r:{goalId:string;runId:string;status:DeliveryGoal['status']})=>void;
  let execution:FollowupExecution;
  const adapter={preflight:()=>{},verifySource:()=>{verified++;},launch:async(id:string,project:string,_timeout:number)=>{
    calls++;execution.assertStartAllowed(id);
    if(options.reject)throw Error('submit unknown');
    const goal=protocol.startRun(id,'fixture',project);const receipt={goalId:id,runId:goal.activeRunId!,status:goal.status};
    if(options.defer)return new Promise<typeof receipt>(resolve=>{late=resolve;});return receipt;
  }};
  execution=new FollowupExecution(checks,adapter,{now:()=>now,submitTimeoutMs:options.submitTimeoutMs??20});checks.execution=execution;
  const item=store.create({goalId:source.id,summary:'check',waitCondition:'explicit condition',scope:'执行已登记目标一次',timezone:'UTC',nextCheckAt:new Date(now+1000).toISOString()});checks.track(item.id);
  const input=()=>({itemId:item.id,expectedVersion:store.get(item.id)!.version,condition:'time' as const,targetGoalId:target.id,workspace,authorization:'我授权到点执行已登记的这个目标一次'});
  const claim=()=>{const event=inbox.listPending()[0]!;assert.ok(event);const who:RelayOwner={generation:'g',sessionId:'s',pid:100};const claimed=inbox.claim(event.id,who)!;inbox.consume(event.id,claimed.token,{fixture:true});return {event,owner:{...who,token:claimed.token}};};
  return {root,path,workspace,protocol,inbox,store,checks,execution,adapter,item,source,target,input,claim,advance:(ms=2000)=>{now+=ms;},clock:()=>now,calls:()=>calls,verified:()=>verified,
    releaseLate(){const goal=protocol.getGoal(target.id);late({goalId:target.id,runId:goal.activeRunId!,status:goal.status});},
    async close(){await checks.stop();await execution.stop();store.close();inbox.close();protocol.close();rmSync(root,{recursive:true,force:true});}};
}

test('旧分步定时工具进入合并登记账本，重试复用事项',async()=>{
  const h=harness();try{
    const item=h.store.create({goalId:h.target.id,summary:'legacy',waitCondition:'time',scope:'执行一次',timezone:'UTC',nextCheckAt:new Date(h.clock()+300000).toISOString()});
    const tools=new Map<string,any>();registerFollowupExecutionTools({registerTool:(t:any)=>tools.set(t.name,t)} as unknown as ExtensionAPI,h.execution,{requireUser(){},owner(){throw Error('unused');}});
    const ctx={sessionManager:{getBranch:()=>[{type:'message',id:'trusted-message',timestamp:new Date(h.clock()).toISOString(),message:{role:'user'}}]}};
    const p={id:item.id,expected_version:item.version,condition:'time',target_goal_id:h.target.id,workspace:h.workspace,authorization_quote:'我授权五分钟后执行一次'};
    await tools.get('followup_execution_authorize').execute('first',p,null,null,ctx);
    await tools.get('followup_execution_authorize').execute('retry',p,null,null,ctx);
    assert.equal(h.store.db.prepare('SELECT COUNT(*) AS n FROM followup_registration_requests').get()!.n,1);
    assert.equal(h.store.list({goalId:h.target.id}).length,1);assert.equal(h.calls(),0);
  }finally{await h.close();}
});

test('一次时间授权不订阅结果，重开连接保持此边界',async()=>{
  const h=harness();try{
    h.store.db.prepare('UPDATE followup_items SET goal_id=? WHERE id=?').run(h.target.id,h.item.id);
    h.execution.authorize(h.input());h.advance();h.checks.tick();const {event,owner}=h.claim();await h.checks.continue(event.id,owner);
    h.store.db.prepare("UPDATE delivery_goals SET status='accepted' WHERE id=?").run(h.target.id);
    const goal=h.protocol.getGoal(h.target.id);assert.equal(h.execution.resultReady(h.item.id,goal),false);
    const other=new FollowupStore(h.path,h.protocol,h.clock),checks=new FollowupEvents(other,h.inbox,async()=>({messageIds:[1]}),h.clock),execution=new FollowupExecution(checks,h.adapter,{now:h.clock});checks.execution=execution;
    try{assert.equal(execution.resultReady(h.item.id,goal),false);checks.tick();assert.equal(h.inbox.listPending().length,0);assert.equal(h.calls(),1);}finally{await checks.stop();await execution.stop();other.close();}
  }finally{await h.close();}
});

test('可信 begin 核对已保存授权后直接提交并结束，省去第二轮模型调用',async()=>{
  const h=harness();try{
    h.execution.authorize(h.input());h.advance();h.checks.tick();const {event,owner}=h.claim();
    h.advance(5000);
    const tools=new Map<string,any>();registerFollowupCheckTools({registerTool:(t:any)=>tools.set(t.name,t)} as unknown as ExtensionAPI,h.checks,()=>owner);
    const result=await tools.get('followup_check_begin').execute('begin',{event_id:event.id});
    assert.equal(result.terminate,true);assert.equal(h.calls(),1);assert.equal(result.details.result.state,'submitted');
    assert.equal(result.details.timing.discoveryDelayMs,1000);assert.equal(result.details.timing.discoveryToBeginMs,5000);
    await assert.rejects(()=>tools.get('followup_check_begin').execute('retry',{event_id:event.id}));assert.equal(h.calls(),1);
  }finally{await h.close();}
});

test('无授权不能执行；显式授权幂等，首次提交只执行一次且不是验收完成',async()=>{
  const h=harness();try{
    h.advance();h.checks.tick();const unapproved=h.claim();await assert.rejects(()=>h.checks.continue(unapproved.event.id,unapproved.owner),/授权/);assert.equal(h.calls(),0);
    h.store.pause(h.item.id,{expectedVersion:2});h.store.resume(h.item.id,{expectedVersion:3,nextCheckAt:new Date(h.clock()+1000).toISOString()});h.checks.tick();
    const input=h.input();const grant=h.execution.authorize(input);assert.equal(h.execution.authorize(input).id,grant.id);assert.equal(h.store.get(h.item.id)!.version,input.expectedVersion+1);
    assert.throws(()=>h.execution.assertStartAllowed(h.target.id),/等待跟进/);
    h.advance();h.checks.tick();const {event,owner}=h.claim();await assert.rejects(()=>h.checks.resolve(event,owner,{outcome:'no_change',evidence:'nothing'}),/执行授权/);
    const receipt=await h.checks.continue(event.id,owner);assert.equal(receipt.state,'submitted');assert.equal(h.calls(),1);assert.equal(h.protocol.getGoal(h.target.id).status,'running');assert.equal(h.store.get(h.item.id)!.nextCheckMs,null);
    await assert.rejects(()=>h.checks.continue(event.id,owner));h.checks.tick();assert.equal(h.calls(),1);assert.throws(()=>h.execution.assertStartAllowed(h.target.id),/提交账本/);
  }finally{await h.close();}
});

test('合并登记保留消息相对时间、重试复用且到点只启动一次',async()=>{
  const h=harness();try{
    const received=h.clock();h.advance(120000);
    const input={requestId:'message-1',receivedAt:received,targetGoalId:h.target.id,summary:'atomic',scope:'test',timezone:'UTC',delaySeconds:300,workspace:h.workspace,authorization:'我授权五分钟后自动执行一次'};
    const first=h.execution.schedule(input);assert.equal(first.item.nextCheckMs,received+300000);assert.equal((first.authorization as any).effective,true);
    assert.equal(h.execution.schedule(input).item.id,first.item.id);
    assert.throws(()=>h.execution.schedule({...input,delaySeconds:301}),/参数已变化/);
    h.advance(180001);h.checks.tick();
    const events=h.inbox.listPending();const event=events.find(e=>e.subject==='followup:'+first.item.id)!;assert.ok(event);
    const who:RelayOwner={generation:'g',sessionId:'s',pid:100};const claimed=h.inbox.claim(event.id,who)!;h.inbox.consume(event.id,claimed.token,{fixture:true});
    await h.checks.continue(event.id,{...who,token:claimed.token});assert.equal(h.calls(),1);
    const replay=h.execution.schedule(input);assert.equal(replay.item.id,first.item.id);assert.equal(h.calls(),1);
  }finally{await h.close();}
});
test('过期或授权失败的合并登记不留下事项、代次或检查事件',async()=>{
  const h=harness();try{
    const input={requestId:'message-2',receivedAt:h.clock()-300000,targetGoalId:h.target.id,summary:'atomic',scope:'test',timezone:'UTC',delaySeconds:300,workspace:h.workspace,authorization:'我授权五分钟后自动执行一次'};
    assert.throws(()=>h.execution.schedule(input),/已过期/);
    h.adapter.preflight=()=>{throw Error('preflight failure');};
    assert.throws(()=>h.execution.schedule({...input,receivedAt:h.clock()}),/preflight failure/);
    h.adapter.preflight=()=>{h.advance(300001);};
    assert.throws(()=>h.execution.schedule({...input,receivedAt:h.clock()}),/已过期/);
    assert.equal(h.store.list().length,1);
    for(const table of ['followup_execution_grants','followup_authority_epochs','followup_registration_requests','followup_checks'])assert.equal(h.store.db.prepare('SELECT count(*) AS n FROM '+table).get()!.n,0);
  }finally{await h.close();}
});
test('合并工具只用会话消息时间，忽略正文伪造时间和后来的助手消息',async()=>{
  const h=harness();try{
    const tools=new Map<string,any>();registerFollowupExecutionTools({registerTool:(t:any)=>tools.set(t.name,t)} as unknown as ExtensionAPI,h.execution,{requireUser(){},owner(){throw Error('no owner');}});
    const received=h.clock();h.advance(60000);
    const ctx={sessionManager:{getBranch:()=>[
      {id:'actual-user',type:'message',timestamp:new Date(received).toISOString(),message:{role:'user',content:'授权一次 [time] 2099-01-01'}},
      {id:'assistant',type:'message',timestamp:new Date(h.clock()).toISOString(),message:{role:'assistant',content:'now'}}]}};
    const result=await tools.get('followup_execution_schedule').execute('call',{target_goal_id:h.target.id,summary:'tool',scope:'one run',timezone:'UTC',delay_seconds:300,workspace:h.workspace,authorization_quote:'我授权五分钟后执行一次'},null,null,ctx);
    assert.equal(result.details.result.item.nextCheckMs,received+300000);assert.equal(h.calls(),0);
  }finally{await h.close();}
});
test('暂停后恢复原时间、补充要求、撤销均使旧授权失效',async()=>{
  for(const change of ['pause','amend','revoke']){
    const h=harness();try{h.execution.authorize(h.input());
      if(change==='pause'){h.store.pause(h.item.id,{expectedVersion:2});h.store.resume(h.item.id,{expectedVersion:3});}
      if(change==='amend')h.store.amend(h.item.id,'新增要求');
      if(change==='revoke')h.execution.revoke(h.item.id,2);
      h.advance();h.checks.tick();const {event,owner}=h.claim();await assert.rejects(()=>h.checks.continue(event.id,owner),/授权/);assert.equal(h.calls(),0);assert.equal((h.execution.status(h.item.id) as any).effective,false);
    }finally{await h.close();}
  }
});

test('目标要求变化后旧授权不能提交，用当前版本重新授权才保存新的要求快照',async()=>{
  const h=harness();try{const first=h.execution.authorize(h.input());h.store.db.prepare('UPDATE delivery_goals SET instruction=? WHERE id=?').run('new requirements',h.target.id);
    const newer=h.execution.authorize(h.input());assert.notEqual(newer.id,first.id);assert.notEqual(newer.target_hash,first.target_hash);
    h.store.db.prepare('UPDATE delivery_goals SET instruction=? WHERE id=?').run('changed again',h.target.id);h.advance();h.checks.tick();const {event,owner}=h.claim();await assert.rejects(()=>h.checks.continue(event.id,owner),/要求已变化/);assert.equal(h.calls(),0);
  }finally{await h.close();}
});

test('来源任务的后台补充要求版本变化，不能沿用旧授权',async()=>{
  const h=harness();let revision=0;
  try{h.adapter.preflight=()=>{};const execution=new FollowupExecution(h.checks,{...h.adapter,requirements:()=>({revision})},{now:h.clock});h.checks.execution=execution;
    try{execution.authorize(h.input());revision++;h.advance();h.checks.tick();const {event,owner}=h.claim();await assert.rejects(()=>h.checks.continue(event.id,owner),/要求已变化/);assert.equal(h.calls(),0);}finally{await execution.stop();}
  }finally{await h.close();}
});

test('来源取消后，即使时间已到也不能启动接续',async()=>{
  const h=harness();try{h.execution.authorize(h.input());h.store.db.prepare("UPDATE delivery_goals SET status='cancelled' WHERE id=?").run(h.source.id);h.advance();h.checks.tick();const {event,owner}=h.claim();await assert.rejects(()=>h.checks.continue(event.id,owner),/来源目标已取消/);assert.equal(h.calls(),0);}finally{await h.close();}
});

test('提交意图入账后、实际启动前要求被改，最后的启动门禁仍会阻止',async()=>{
  const h=harness();let launched=false;
  try{h.execution.authorize(h.input());h.adapter.launch=async id=>{h.store.db.prepare('UPDATE delivery_goals SET instruction=? WHERE id=?').run('changed at admission',id);h.execution.assertStartAllowed(id);launched=true;throw Error('must not reach actual launch');};h.advance();h.checks.tick();const {event,owner}=h.claim();const result=await h.checks.continue(event.id,owner);assert.equal(result.state,'unknown');assert.equal(launched,false);assert.equal(h.protocol.getGoal(h.target.id).activeRunId,null);}finally{await h.close();}
});

test('结果条件等待来源验收；普通检查不会消费执行授权',async()=>{
  const h=harness();try{
    const run=h.protocol.startRun(h.source.id,'fixture',h.workspace);
    h.execution.authorize({...h.input(),condition:'result'});
    h.store.db.prepare("UPDATE delivery_goals SET status='executed' WHERE id=?").run(h.source.id);h.checks.tick();assert.equal(h.inbox.listPending().length,0);
    h.advance();h.checks.tick();const timed=h.claim();await h.checks.resolve(timed.event,timed.owner,{outcome:'no_change',evidence:'来源尚未验收，时间检查无变化'});
    assert.equal((h.execution.status(h.item.id) as any).effective,true);
    h.store.db.prepare("UPDATE delivery_goals SET status='accepted' WHERE id=?").run(h.source.id);h.checks.tick();const accepted=h.claim();assert.equal(accepted.event.runId,run.activeRunId);await h.checks.continue(accepted.event.id,accepted.owner);assert.equal(h.calls(),1);assert.ok(h.verified()>0);
  }finally{await h.close();}
});

test('提交异常持久化 unknown，反复恢复和重新授权都不重派',async()=>{
  const h=harness({reject:true});try{h.execution.authorize(h.input());h.advance();h.checks.tick();const {event,owner}=h.claim();const result=await h.checks.continue(event.id,owner);assert.equal(result.state,'unknown');assert.equal(h.inbox.get(event.id)!.state,'needs_attention');assert.equal(h.protocol.getGoal(h.target.id).activeRunId,null);
    for(let n=0;n<3;n++)h.checks.tick();assert.equal(h.calls(),1);h.store.resume(h.item.id,{expectedVersion:h.store.get(h.item.id)!.version,nextCheckAt:new Date(h.clock()+1000).toISOString()});assert.throws(()=>h.execution.authorize(h.input()),/提交账本/);assert.throws(()=>h.execution.assertStartAllowed(h.target.id),/不能重派/);
  }finally{await h.close();}
});

test('未知首次提交不能被现有 BackgroundGoals.advance 或同步 execute 绕过重试',async()=>{
  const h=harness({reject:true});let launched=0;try{h.execution.authorize(h.input());h.advance();h.checks.tick();const {event,owner}=h.claim();await h.checks.continue(event.id,owner);
    const runner={async run():Promise<never>{launched++;throw Error('unused');},async launch(){launched++;return undefined;},read():never{throw Error('unused');}};
    const orchestrator=new GoalOrchestrator(h.protocol,new HerdrClient(),h.workspace,join(h.root,'runs'),runner);
    orchestrator.initialStartGuard=id=>h.execution.assertStartAllowed(id);
    const background=new BackgroundGoals(h.path,h.protocol,orchestrator,h.inbox);
    try{await assert.rejects(()=>background.submit(h.target.id,h.workspace,60000),/提交账本/);await assert.rejects(()=>background.advance(h.target.id),/提交账本/);await assert.rejects(()=>orchestrator.execute(h.target.id,60000,h.workspace),/提交账本/);assert.equal(launched,0);assert.equal(h.protocol.getGoal(h.target.id).activeRunId,null);}finally{background.close();}
  }finally{await h.close();}
});

test('提交超时后迟到回执只补证据，不改变未知也不新建 run',async()=>{
  const h=harness({defer:true,submitTimeoutMs:5});try{h.execution.authorize(h.input());h.advance();h.checks.tick();const {event,owner}=h.claim();const result=await h.checks.continue(event.id,owner);assert.equal(result.state,'unknown');const run=h.protocol.getGoal(h.target.id).activeRunId;h.releaseLate();await Promise.resolve();await Promise.resolve();assert.ok(h.execution.action(h.target.id)!.late_receipt);assert.equal(h.execution.action(h.target.id)!.state,'unknown');assert.equal(h.protocol.getGoal(h.target.id).activeRunId,run);h.checks.tick();assert.equal(h.calls(),1);}finally{await h.close();}
});

test('提交开始后用户暂停，迟到的提交回执不能撤销暂停',async()=>{
  const h=harness({defer:true,submitTimeoutMs:1000});try{h.execution.authorize(h.input());h.advance();h.checks.tick();const {event,owner}=h.claim();const pending=h.checks.continue(event.id,owner);h.store.pause(h.item.id,{expectedVersion:3});h.releaseLate();const result=await pending;assert.equal(result.state,'submitted');assert.equal(h.store.get(h.item.id)!.state,'paused');assert.equal(h.calls(),1);}finally{await h.close();}
});

test('账本提交意图后崩溃，重开连接只转 unknown；不把未开始推断为可重跑',async()=>{
  const h=harness();try{const grant=h.execution.authorize(h.input());h.advance();h.checks.tick();const {event}=h.claim();const row=h.checks.forEvent(event)!;
    h.store.db.prepare("INSERT INTO followup_execution_actions(id,check_id,grant_id,target_goal_id,state,until_ms) VALUES('crash',?,?,?,'submitting',?)").run(row.id,grant.id,h.target.id,h.clock()+1000);h.store.db.prepare("UPDATE followup_execution_grants SET state='used' WHERE id=?").run(grant.id);h.advance();
    const other=new FollowupStore(h.path,h.protocol,h.clock),checks=new FollowupEvents(other,h.inbox,async()=>({messageIds:[1]}),h.clock),execution=new FollowupExecution(checks,h.adapter,{now:h.clock});checks.execution=execution;
    try{checks.tick();assert.equal(execution.action(h.target.id)!.state,'unknown');assert.equal(h.inbox.get(event.id)!.state,'needs_attention');assert.equal(other.get(h.item.id)!.nextCheckMs,null);assert.equal(h.calls(),0);}finally{await checks.stop();await execution.stop();other.close();}
  }finally{await h.close();}
});

test('真实提交回执已入账但检查收尾前重启，恢复消耗检查且不再次启动',async()=>{
  const h=harness();try{h.execution.authorize(h.input());h.advance();h.checks.tick();const {event,owner}=h.claim();await h.execution.execute(event,owner);assert.equal(h.checks.forEvent(event)!.state,'pending');h.checks.tick();assert.equal(h.store.get(h.item.id)!.nextCheckMs,null);assert.equal(h.checks.forEvent(event)!.state,'done');assert.equal(h.calls(),1);}finally{await h.close();}
});

test('同一个目标即使由两个事项授权，也最多执行一次',async()=>{
  const h=harness({defer:true,submitTimeoutMs:1000});try{h.execution.authorize(h.input());const second=h.store.create({goalId:h.source.id,summary:'second',waitCondition:'time',scope:'一次执行',timezone:'UTC',nextCheckAt:new Date(h.clock()+1000).toISOString()});h.checks.track(second.id);h.execution.authorize({...h.input(),itemId:second.id,expectedVersion:1});h.advance();h.checks.tick();const first=h.claim();const pending=h.checks.continue(first.event.id,first.owner);const other=h.claim();await assert.rejects(()=>h.checks.continue(other.event.id,other.owner),/目标已启动|已登记/);h.releaseLate();await pending;assert.equal(h.calls(),1);}finally{await h.close();}
});

test('授权后项目目录变为其他 junction，不能按旧目录授权执行',async()=>{
  const h=harness();try{h.execution.authorize(h.input());const moved=join(h.root,'old-project'),replacement=join(h.root,'replacement');renameSync(h.workspace,moved);mkdirSync(replacement);symlinkSync(replacement,h.workspace,process.platform==='win32'?'junction':'dir');h.advance();h.checks.tick();const {event,owner}=h.claim();await assert.rejects(()=>h.checks.continue(event.id,owner),/目录引用/);assert.equal(h.calls(),0);}finally{await h.close();}
});

test('授权原文必须来自当前用户，后台工具不能登记或撤销授权',async()=>{
  assert.doesNotThrow(()=>assertAuthorizationQuote('请到点自动执行已登记目标一次','请到点自动执行已登记目标一次'));
  assert.throws(()=>assertAuthorizationQuote('只提醒我，不要做其他事','我授权到点自动执行这个目标'),/用户消息/);
  assert.throws(()=>assertAuthorizationQuote('不要自动执行这个目标','不要自动执行这个目标'),/用户消息/);
  const h=harness();try{const tools=new Map<string,any>();registerFollowupExecutionTools({registerTool:(t:any)=>tools.set(t.name,t)} as unknown as ExtensionAPI,h.execution,{requireUser(){throw Error('internal turn denied');},owner(){throw Error('no trusted owner');}});await assert.rejects(()=>tools.get('followup_execution_authorize').execute('a',{authorization_quote:'授权原文'},null,null,{}),/internal turn/);await assert.rejects(()=>tools.get('followup_execution_revoke').execute('r',{},null,null,{}),/internal turn/);assert.equal(h.execution.grant(h.item.id),undefined);}finally{await h.close();}
});

test('授权到期实际启动有限 Windows worker，重开账本接续原 run 并在主验收后模拟投递',async()=>{
  const h=harness();const runner=new EvidenceRunner({file:process.execPath,args:[fileURLToPath(new URL('./fixtures/finite-worker.mjs',import.meta.url)),'success']});
  const runs=join(h.root,'real-runs'),orchestrator=new GoalOrchestrator(h.protocol,new HerdrClient(),h.workspace,runs,runner);
  const background=new BackgroundGoals(h.path,h.protocol,orchestrator,h.inbox),events=new GoalEvents(h.path);
  const execution=new FollowupExecution(h.checks,{preflight:()=>{},verifySource:()=>{},launch:async(id,workspace,timeout)=>{const goal=await background.submit(id,workspace,timeout);return {goalId:goal.id,runId:goal.activeRunId!,status:goal.status};}},{now:h.clock});
  orchestrator.initialStartGuard=id=>execution.assertStartAllowed(id);h.checks.execution=execution;
  let monitor:GoalMonitor|undefined,restarted:BackgroundGoals|undefined,other:FollowupExecution|undefined;let sends=0;
  const wait=async(phase:string,run:string)=>{const p=join(runs,h.target.id,run,phase,'result.json'),end=Date.now()+15000;while(!existsSync(p)){if(Date.now()>end)throw Error('worker exit receipt timed out');await new Promise(r=>setTimeout(r,50));}return JSON.parse(readFileSync(p,'utf8'));};
  try{
    execution.authorize(h.input());h.advance();h.checks.tick();const {event,owner}=h.claim();const submitted=await h.checks.continue(event.id,owner);assert.equal(submitted.state,'submitted');const run=h.protocol.getGoal(h.target.id).activeRunId!;
    assert.equal(h.protocol.getGoal(h.target.id).status,'running');assert.equal(existsSync(join(runs,h.target.id,run,'coder','result.json')),false);
    other=new FollowupExecution(h.checks,{preflight:()=>{},verifySource:()=>{},launch:async()=>{throw Error('restarted coordinator must not dispatch');}},{now:h.clock});orchestrator.initialStartGuard=id=>other!.assertStartAllowed(id);
    restarted=new BackgroundGoals(h.path,h.protocol,orchestrator,h.inbox);
    monitor=new GoalMonitor(h.protocol,orchestrator,events,async id=>{sends++;return h.protocol.confirmDelivery(id,{channel:'telegram',target:'isolated-fixture',messageId:'fixture-1'});},async()=>({}),undefined,restarted);
    const coder=await wait('coder',run);assert.equal(coder.exitCode,0);await monitor.tick();await monitor.tick();
    assert.equal(h.protocol.getGoal(h.target.id).status,'executed');
    h.protocol.recordAcceptanceForFixture(h.target.id,true,'夹具已核对 page.html',run);
    await monitor.tick();await monitor.tick();
    assert.equal(h.protocol.getGoal(h.target.id).status,'delivered');assert.equal(h.protocol.getGoal(h.target.id).activeRunId,run);assert.equal(sends,1);assert.equal(other.action(h.target.id)!.id,submitted.actionId);await monitor.tick();assert.equal(sends,1);
  }finally{await monitor?.stop();restarted?.close();await other?.stop();await execution.stop();events.close();background.close();await h.close();}
});
