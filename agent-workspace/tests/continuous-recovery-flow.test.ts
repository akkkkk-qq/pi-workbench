import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtempSync,readFileSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {DeliveryProtocol} from '../src/delivery-protocol.ts';
import {GoalOrchestrator} from '../src/goal-orchestrator.ts';
import {EvidenceRunner} from '../src/evidence-runner.ts';
import {HerdrClient} from '../src/herdr.ts';
import {RelayInbox} from '../src/relay-inbox.ts';
import {GoalEvents} from '../src/goal-events.ts';
import {BackgroundGoals} from '../src/background-goals.ts';
import {GoalMonitor} from '../src/goal-monitor.ts';
import {GoalRecoveryRelay} from '../src/recovery-relay.ts';
import {GoalReviewRelay} from '../src/goal-review-relay.ts';
import {registerRecoveryTools} from '../src/recovery-tools.ts';
import {registerGoalReviewTools} from '../src/goal-review-tools.ts';
import {registerRelay} from '../src/relay.ts';
import {CONTROL_PORT_KEY,CONTROL_MESSAGE_KEY,CORE_HANDSHAKE_KEY,RELAY_OWNER_KEY} from '../src/internal-control.ts';

test('自动定时接力：超时、可信 Relay、恢复、主验收和唯一模拟投递', {timeout:240000}, async()=>{
 const root=mkdtempSync(join(tmpdir(),'continuous-recovery-')),db=join(root,'state.db');
 console.log('evidence root',root);
 const protocol=new DeliveryProtocol(db),inbox=new RelayInbox(db),events=new GoalEvents(db);
 const goal=protocol.createGoal({title:'续作页面',instruction:'补齐 page.html',acceptance:[{text:'page.html 包含 continued'}],reviewStrategy:'main-pi-review',maxRecoveries:1});
 const runner=new EvidenceRunner({file:process.execPath,args:[fileURLToPath(new URL('./fixtures/recovery-worker.mjs',import.meta.url))]});
 const orchestrator=new GoalOrchestrator(protocol,new HerdrClient(),root,join(root,'runs'),runner);
 const background=new BackgroundGoals(db,protocol,orchestrator,inbox);
 // 与 index.ts 一致：核心消息准入复核后台异步快照，不在事件循环里同步探测进程。
 // 同步探测在整机负载高时会超时并把事实读成未知，导致同一证据的指纹漂移。
 const recovery=new GoalRecoveryRelay(protocol,inbox,id=>orchestrator.recoveryForRelay(id),id=>orchestrator.recoveryAsync(id));
 const review=new GoalReviewRelay(protocol,inbox);
 const globals=globalThis as any,oldFlags=globals[CORE_HANDSHAKE_KEY],oldOwner=globals[RELAY_OWNER_KEY];
 const tools=new Map<string,any>(),handlers=new Map<string,Function[]>(),failures:unknown[]=[],stages:string[]=[];
 let idle=true,leaf='initial',sends=0;
 globals[CORE_HANDSHAKE_KEY]={session:true,agent:true,loop:true,bridge:true};
 globals[RELAY_OWNER_KEY]=()=>({pid:process.pid,profile:'isolated',sessionId:'test-session',generation:'bridge',epoch:1,leafId:leaf,target:{chatId:1},idle});
 const ctx={sessionManager:{getSessionId:()=> 'test-session'},ui:{setStatus(){}},abort(){failures.push(Error('core aborted'));}};
 const emit=(name:string,event:any)=>{for(const fn of handlers.get(name)??[])fn(event,ctx);};
 const api:any={on(name:string,fn:Function){handlers.set(name,[...(handlers.get(name)??[]),fn]);},registerTool(tool:any){tools.set(tool.name,tool);},appendEntry(type:string){leaf=type;},sendMessage(){throw Error('unexpected legacy injection');},sendUserMessage(content:object){
  // 模拟核心仅在收到正式 Relay 发出的对象时执行准入，再交给模型替身。
  queueMicrotask(()=>void respond(content).catch(error=>failures.push(error)));
 }};
 const relay=registerRelay({pi:api,inbox,generation:'test-relay',quietMs:0,intervalMs:250,
  isStillValid:event=>recovery.goalId(event)?recovery.valid(event):review.valid(event),
  isStillValidAsync:event=>recovery.goalId(event)?recovery.validAsync(event):Promise.resolve(review.valid(event)),
  render:event=>recovery.goalId(event)?recovery.render(event):review.render(event),
  allowManualDisposition:()=>false,
  allowTool:(event,name)=>recovery.goalId(event)?recovery.toolAllowed(event,name):review.toolAllowed(event,name,relay.poller.activeOwner(event.id))});
 const requireMain=()=>assert.equal(globals[CONTROL_PORT_KEY].internal('test-session'),true,'tool requires admitted control turn');
 registerRecoveryTools(api,{protocol,inbox,relay:recovery,orchestrator,requireMain,owner:id=>relay.poller.activeOwner(id)});
 registerGoalReviewTools(api,{protocol,inbox,relay:review,stateRoot:orchestrator.stateRoot,requireMain,owner:id=>relay.poller.activeOwner(id)});
 async function call(name:string,params:unknown){emit('tool_call',{toolName:name});return tools.get(name).execute(name,params);}
 async function respond(content:object){
  const port=globals[CONTROL_PORT_KEY],cap=port.take(content);assert.ok(cap,'core receives exact injected object');
  assert.equal(cap.check(),true,'core admission succeeds');idle=false;
  const message={role:'user'};Object.defineProperty(message,CONTROL_MESSAGE_KEY,{value:cap});
  leaf='system-persisted';port.observe({type:'message_start',message},'test-session');emit('message_start',{message});leaf='user-persisted';
  try{
   const event=inbox.get(cap.eventId)!;const params={event_id:event.id,goal_id:goal.id,run_id:event.runId};
   if(recovery.goalId(event)){
    stages.push('recovery');const begun=await call('goal_recovery_begin',params);assert.ok(begun.details);
    // 模型依据领取工具返回的证据提交，避免额外的同步进程探测阻塞事件循环。
    const assessment:ReturnType<GoalOrchestrator['recovery']>=begun.details.assessment;
    assert.ok(assessment.partialFiles.length);
    for(const file of assessment.partialFiles)assert.match(readFileSync(file.path,'utf8'),/partial/);
    await call('goal_recovery_submit',{...params,disposition:'continue',findings:'读取阶段文件，最终页面未生成',next_instruction:'保留阶段文件补齐页面',inheritance:assessment.partialFiles.map(({path,sha256})=>({path,sha256})),external_effects:'none'});
   }else{
    stages.push('review');const begun=await call('goal_review_begin',params),c=begun.details.claim;
    assert.match(readFileSync(join(c.workspace,'page.html'),'utf8'),/continued/);
    writeFileSync(c.inspectionPath,'实际读取 page.html，包含 continued');
    await call('goal_review_submit',{event_id:event.id,token:c.token,review:{goalId:goal.id,runId:event.runId,policyVersion:c.policyVersion,standardsVersion:c.standardsVersion,artifactHash:c.artifactHash,items:c.criteria.map((i:any)=>({id:i.id,status:'passed',method:'读取页面',summary:'包含 continued',references:[c.inspectionPath]}))}});
   }
  }finally{emit('agent_end',{messages:[]});port.observe({type:'agent_end'},'test-session');idle=true;}
 }
 const monitor=new GoalMonitor(protocol,orchestrator,events,async id=>{protocol.assertArtifacts(id);sends++;protocol.confirmDelivery(id,{channel:'fixture',target:'local',messageId:'simulated-1'});},async()=>({localOnly:true}),1000,background,review,undefined,recovery);
 try{
  relay.poller.attach({isIdle:()=>idle,hasPendingMessages:()=>false,sessionId:()=> 'test-session'});monitor.start();
  await background.submit(goal.id,join(root,'project'),6000);
  const deadline=Date.now()+210000;
  while(protocol.getGoal(goal.id).status!=='delivered'&&Date.now()<deadline&&!failures.length)await new Promise(r=>setTimeout(r,100));
  if(protocol.getGoal(goal.id).status==='delivered')await new Promise(r=>setTimeout(r,10500));
  writeFileSync(join(root,'observation.json'),JSON.stringify({goal:protocol.getGoal(goal.id),stages,sends,failures:failures.map(String),events:inbox.recent(20)},null,2));
  assert.deepEqual(failures,[]);assert.equal(protocol.getGoal(goal.id).status,'delivered');assert.deepEqual(stages,['recovery','review']);assert.equal(sends,1);assert.equal(protocol.getGoal(goal.id).recoveryCount,1);
 }finally{relay.dispose();await monitor.stop();background.close();events.close();inbox.close();protocol.close();globals[CORE_HANDSHAKE_KEY]=oldFlags;globals[RELAY_OWNER_KEY]=oldOwner;}
});

