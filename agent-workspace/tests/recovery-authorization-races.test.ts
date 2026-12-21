import assert from 'node:assert/strict';import test from 'node:test';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';import {tmpdir} from 'node:os';import {join} from 'node:path';import {DatabaseSync} from 'node:sqlite';
import {DeliveryProtocol} from '../src/delivery-protocol.ts';import {GoalOrchestrator} from '../src/goal-orchestrator.ts';import {HerdrClient} from '../src/herdr.ts';import {RelayInbox} from '../src/relay-inbox.ts';import {GoalRecoveryRelay} from '../src/recovery-relay.ts';import {registerRelay} from '../src/relay.ts';import {registerRecoveryTools} from '../src/recovery-tools.ts';import {CONTROL_PORT_KEY,CONTROL_MESSAGE_KEY,CORE_HANDSHAKE_KEY,RELAY_OWNER_KEY} from '../src/internal-control.ts';

async function fixture(){
 const root=mkdtempSync(join(tmpdir(),'recovery-auth-')),project=join(root,'project');mkdirSync(project);
 const protocol=new DeliveryProtocol(join(root,'state.db'));let now=1000;
 const inbox=new RelayInbox(join(root,'relay.db'),{now:()=>now,handlingMs:1000});
 const goal=protocol.createGoal({title:'auth',instruction:'local file',acceptance:[{text:'complete'}]});const parent=protocol.startRun(goal.id,'pi-runner',project,[],undefined,{budgetMs:1200}).activeRunId!;
 const dir=join(root,'runs',goal.id,parent,'coder');mkdirSync(dir,{recursive:true});const identity={pid:999991,creationTime:'2026-10-28T01:00:00Z'};
 const save=(name:string,data:unknown)=>writeFileSync(join(dir,name),JSON.stringify(data));
 save('request.json',{taskId:goal.id,runId:parent,phase:'coder',timeoutMs:1200});save('result.json',{taskId:goal.id,runId:parent,phase:'coder',reason:'timeout',exitCode:1,identity,business:null,artifacts:[]});save('process.json',{taskId:goal.id,runId:parent,identity});save('supervisor.json',{taskId:goal.id,runId:parent,identity:{...identity,pid:999992}});protocol.recordRunIssue(goal.id,parent,'timeout');
 const o=new GoalOrchestrator(protocol,new HerdrClient(),root,join(root,'runs'),undefined,{inspect:()=>({exists:false,creationTime:null})},{list:()=>[]});
 const recovery=new GoalRecoveryRelay(protocol,inbox,id=>o.recovery(id));const assessment=o.recovery(goal.id);recovery.wake(goal.id,assessment);
 // 保留此前其他证据版本的合法历史，撤销只能阻止本次新增，不能清历史。
 protocol.recordRecoveryCheck(goal.id,parent,{fingerprint:'previous-evidence',disposition:'wait',report:{findings:'historical'} as any});
 const globals=globalThis as any,oldFlags=globals[CORE_HANDSHAKE_KEY],oldProvider=globals[RELAY_OWNER_KEY];let leaf='initial',ownerGeneration='bridge',target=1,content:any;
 globals[CORE_HANDSHAKE_KEY]={session:true,agent:true,loop:true,bridge:true};globals[RELAY_OWNER_KEY]=()=>({pid:process.pid,profile:'default',sessionId:'s',generation:ownerGeneration,epoch:1,leafId:leaf,target:{chatId:target},idle:true});
 const handlers=new Map<string,Function[]>(),tools=new Map<string,any>();const pi:any={on(name:string,fn:Function){handlers.set(name,[...(handlers.get(name)??[]),fn]);},registerTool(tool:any){tools.set(tool.name,tool);},sendMessage(){},sendUserMessage(value:any){content=value;},appendEntry(type:string){leaf=type;}};
 const relay=registerRelay({pi,inbox,generation:'g',quietMs:0,now:()=>now,isStillValid:e=>recovery.valid(e),render:()=> 'test'});
 const ctx={sessionManager:{getSessionId:()=> 's'},ui:{setStatus(){}},abort(){}};const emit=(name:string,event:any)=>(handlers.get(name)??[]).forEach(fn=>fn(event,ctx));
 registerRecoveryTools(pi,{protocol,inbox,relay:recovery,orchestrator:o,requireMain(){},owner:id=>relay.poller.activeOwner(id)});
 relay.poller.attach({isIdle:()=>true,hasPendingMessages:()=>false,sessionId:()=> 's'});await relay.poller.tick();
 const cap=globals[CONTROL_PORT_KEY].take(content);assert.equal(cap.check(),true);const message:any={role:'user'};Object.defineProperty(message,CONTROL_MESSAGE_KEY,{value:cap});globals[CONTROL_PORT_KEY].observe({type:'message_start',message},'s');emit('message_start',{message});
 const event=inbox.recent(10)[0];let wrongAssessment=false,release:()=>void=()=>{};const gate=new Promise<void>(resolve=>{release=resolve;});o.recoveryAsync=async()=>{await gate;const result=o.recovery(goal.id);return wrongAssessment?{...result,fingerprint:'not-the-authorized-revision'}:result;};
 const baseline=()=>{const db=new DatabaseSync(join(root,'state.db'),{readOnly:true});try{return{goal:protocol.getGoal(goal.id),intent:db.prepare('SELECT COUNT(*) AS n FROM delivery_continuations').get(),checks:db.prepare('SELECT COUNT(*) AS n FROM delivery_recovery_checks').get(),record:protocol.recoveryRecord(goal.id,parent),event:inbox.get(event.id)?.state};}finally{db.close();}};
 return{tools,goal,parent,event,baseline,release,expireDuringCommit(){
  const report={version:1 as const,goalId:goal.id,parentRunId:parent,fingerprint:event.revision,findings:'checked',completed:[],missing:['file'],unknown:[],nextInstruction:'complete',inheritance:[],parentFiles:[],externalEffects:'none' as const,workspace:project};
  protocol.registerContinuation(goal.id,parent,{fingerprint:event.revision,report,timeoutMs:1200,
    authorize:()=>inbox.assertOwner(event.id,relay.poller.activeOwner(event.id)),
    revalidate:()=>{now+=2000;return{fingerprint:event.revision,executable:true,blockers:[]};}});
 },mutate(mode:string){
  if(mode==='input')emit('input',{source:'interactive'});
  if(mode==='tree-back'){leaf='other';emit('session_tree',{});leaf='initial';emit('session_tree',{});}
  if(mode==='owner')ownerGeneration='replacement';if(mode==='target')target=2;if(mode==='lease')now+=2000;
  if(mode==='append')leaf='normal-message';
  if(mode==='assessment-version')wrongAssessment=true;
  if(mode==='handled'){const second=new RelayInbox(join(root,'relay.db'),{now:()=>now});try{second.complete(event.id,{kind:'terminal',evidence:'other legal handler',summary:'done'},relay.poller.activeOwner(event.id));}finally{second.close();}}
  if(mode==='cancel')protocol.requestCancellation(goal.id);
  if(mode==='run'){const db=new DatabaseSync(join(root,'state.db'));db.prepare("UPDATE delivery_goals SET status='rework' WHERE id=?").run(goal.id);db.close();protocol.startRun(goal.id,'pi-runner',project);}
 },close(){release();relay.dispose();inbox.close();protocol.close();globals[CORE_HANDSHAKE_KEY]=oldFlags;globals[RELAY_OWNER_KEY]=oldProvider;rmSync(root,{recursive:true,force:true});}};
}
for(const tool of ['begin','continue','wait','escalate'])for(const mode of ['input','tree-back','owner','target','lease','handled','cancel','run','assessment-version','append'])test(`${tool} 等待后原授权连续性：${mode}`,async()=>{
 const f=await fixture();try{
 const pending=f.tools.get(tool==='begin'?'goal_recovery_begin':'goal_recovery_submit').execute('test',{event_id:f.event.id,goal_id:f.goal.id,run_id:f.parent,disposition:tool,findings:'checked',next_instruction:'complete file',external_effects:'none',inheritance:[]});
 f.mutate(mode);const before=f.baseline();f.release();
 if(mode==='append'){await pending;if(tool!=='begin')assert.equal(f.baseline().event,'handled');}
 else{await assert.rejects(pending);assert.deepEqual(f.baseline(),before,'撤销后不得新增本次意图/处置/handled，也不得删除已有合法记录');}
 }finally{f.close();}
});

test('同步事务复核证据期间租约到期，写前第二道授权检查回滚所有新增记录',async()=>{
 const f=await fixture();try{const before=f.baseline();assert.throws(()=>f.expireDuringCommit());assert.deepEqual(f.baseline(),before);}finally{f.close();}
});
