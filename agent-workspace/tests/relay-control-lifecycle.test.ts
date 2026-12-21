import assert from 'node:assert/strict';
import test from 'node:test';
import {RelayInbox} from '../src/relay-inbox.ts';
import {registerRelay} from '../src/relay.ts';
import {CONTROL_PORT_KEY,CONTROL_MESSAGE_KEY,CORE_HANDSHAKE_KEY,RELAY_OWNER_KEY} from '../src/internal-control.ts';

function harness(){
 const globals=globalThis as any, oldFlags=globals[CORE_HANDSHAKE_KEY],oldOwner=globals[RELAY_OWNER_KEY];
 let leaf='initial',generation='bridge',content:any;
 const handlers=new Map<string,Function[]>(),inbox=new RelayInbox(':memory:');
 const id=inbox.enqueue({kind:'result',subject:'task'});
 globals[CORE_HANDSHAKE_KEY]={session:true,agent:true,loop:true,bridge:true};
 globals[RELAY_OWNER_KEY]=()=>({pid:process.pid,profile:'default',sessionId:'s',generation,epoch:1,leafId:leaf,target:{chatId:1},idle:true});
 const relay=registerRelay({pi:{on(name:string,fn:Function){handlers.set(name,[...(handlers.get(name)??[]),fn]);},registerTool(){},sendMessage(){},sendUserMessage(value:any){content=value;},appendEntry(type:string){leaf=type;}} as any,inbox,generation:'g',quietMs:0,isStillValid:()=>true,render:()=> 'test'});
 const ctx={sessionManager:{getSessionId:()=> 's'},ui:{setStatus(){}},abort(){}};
 const emit=(name:string,event:any)=> (handlers.get(name)??[]).map(fn=>fn(event,ctx));
 return {relay,inbox,id,emit,setLeaf(value:string){leaf=value;},replaceOwner(){generation='replacement';},
 async start(){relay.poller.attach({isIdle:()=>true,hasPendingMessages:()=>false,sessionId:()=> 's'});await relay.poller.tick();return globals[CONTROL_PORT_KEY].take(content);},
 startMessage(capability:any){const message:any={role:'user'};Object.defineProperty(message,CONTROL_MESSAGE_KEY,{value:capability});globals[CONTROL_PORT_KEY].observe({type:'message_start',message},'s');emit('message_start',{message});},
 internal(){return globals[CONTROL_PORT_KEY].internal('s');},
 close(){relay.dispose();inbox.close();globals[CORE_HANDSHAKE_KEY]=oldFlags;globals[RELAY_OWNER_KEY]=oldOwner;}};
}

test('真实消息顺序：准入后 system/user/assistant 正常持久化不撤销可信回合',async()=>{
 const h=harness();try{const cap=await h.start();assert.equal(cap.check(),true);assert.equal(cap.check(),true);
 h.setLeaf('system-persisted');h.startMessage(cap);h.setLeaf('user-persisted');assert.equal(h.internal(),true);
 h.setLeaf('assistant-persisted');assert.equal(h.internal(),true);assert.doesNotThrow(()=>h.relay.poller.activeOwner(h.id));
 }finally{h.close();}
});
for(const phase of ['before-start','active'] as const)for(const revoke of ['tree','input','owner'] as const){
 test(`${phase}：${revoke} 撤销已准入事件`,async()=>{const h=harness();try{
 const cap=await h.start();assert.equal(cap.check(),true);if(phase==='active')h.startMessage(cap);
 if(revoke==='tree')h.emit('session_tree',{});else if(revoke==='input')h.emit('input',{source:'interactive'});else h.replaceOwner();
 if(phase==='before-start')h.startMessage(cap);
 assert.equal(h.internal(),false);assert.throws(()=>h.relay.poller.activeOwner(h.id));
 }finally{h.close();}});
}
test('尚未经过核心准入的 token 不能直接激活可信回合',async()=>{const h=harness();try{const cap=await h.start();h.startMessage(cap);assert.equal(h.internal(),false);}finally{h.close();}});

test('恢复事件结束后，下一个独立验收事件获得自己的回合权限',async()=>{
 const h=harness();try{
 const first=await h.start();assert.equal(first.check(),true);h.startMessage(first);
 h.inbox.complete(h.id,{kind:'terminal',evidence:'fixture disposition',summary:'done'},h.relay.poller.activeOwner(h.id));
 h.setLeaf('first-turn-ended');
 h.emit('agent_end',{messages:[]});
 // 核心结束旧回合，然后对下一条事件执行 begin；旧 scope 不得阻止新事件消费。
 (globalThis as any)[CONTROL_PORT_KEY].observe({type:'agent_end'},'s');
 const secondId=h.inbox.enqueue({kind:'result',subject:'next-task'});
 const second=await h.start();
 (globalThis as any)[CONTROL_PORT_KEY].begin('s');
 assert.equal(second.check(),true);h.setLeaf('next-system');h.startMessage(second);
 assert.equal(h.internal(),true);assert.doesNotThrow(()=>h.relay.poller.activeOwner(secondId));
 }finally{h.close();}
});

for(const phase of ['scan','claim'])for(const change of ['tree-back','owner','session','lease','handled','replacement'])test(`${phase} 等待中的旧 tick 不跨越 ${change}`,async()=>{
 const globals=globalThis as any,oldFlags=globals[CORE_HANDSHAKE_KEY],oldOwner=globals[RELAY_OWNER_KEY];
 let now=1000,leaf='old',generation='bridge',session='s',sends=0,checks=0,release:()=>void=()=>{},entered:()=>void=()=>{};
 const gate=new Promise<void>(resolve=>{release=resolve;}),waiting=new Promise<void>(resolve=>{entered=resolve;});
 const inbox=new RelayInbox(':memory:',{now:()=>now,leaseMs:1000});const id=inbox.enqueue({kind:'result',subject:'race'}),handlers=new Map<string,Function[]>();
 globals[CORE_HANDSHAKE_KEY]={session:true,agent:true,loop:true,bridge:true};globals[RELAY_OWNER_KEY]=()=>({pid:process.pid,profile:'default',sessionId:session,generation,epoch:1,leafId:leaf,target:{chatId:1},idle:true});
 const relay=registerRelay({pi:{on(name:string,fn:Function){handlers.set(name,[...(handlers.get(name)??[]),fn]);},registerTool(){},sendMessage(){},sendUserMessage(){sends++;},appendEntry(type:string){leaf=type;}} as any,inbox,generation:'g',quietMs:0,now:()=>now,isStillValid:()=>true,isStillValidAsync:async()=>{if(++checks===(phase==='scan'?1:2)){entered();await gate;}return true;},render:()=> 'test'});
 const emit=(name:string)=>(handlers.get(name)??[]).forEach(fn=>fn({},{}));
 try{relay.poller.attach({isIdle:()=>true,hasPendingMessages:()=>false,sessionId:()=>session});const tick=relay.poller.tick();await waiting;
 let expected='pending';
 if(change==='tree-back'){leaf='other';emit('session_tree');leaf='old';emit('session_tree');}
 if(change==='owner')generation='new';if(change==='session')session='new';
 if(change==='lease')now+=2000;
 if(change==='handled'||change==='replacement'){
  if(phase==='claim'){now+=2000;inbox.recoverExpired();now+=60000;}
  const owner={generation:'other',sessionId:'s',pid:process.pid},claim=inbox.claim(id,owner)!;assert.ok(claim);
  if(change==='handled'){inbox.consume(id,claim.token,{fixture:true});inbox.complete(id,{kind:'terminal',evidence:'legal other handler',summary:'done'},{...owner,token:claim.token});expected='handled';}
  else expected='enqueued';
 }
 release();await tick;
 // scan 阶段尚未领取，单纯时间推进并不撤销授权，可合法继续领取。
 if(phase==='scan'&&change==='lease')assert.equal(sends,1);
 else{assert.equal(sends,0);assert.equal(inbox.get(id)?.state,expected);}
 }finally{release();relay.dispose();inbox.close();globals[CORE_HANDSHAKE_KEY]=oldFlags;globals[RELAY_OWNER_KEY]=oldOwner;}
});

test('发送函数抛错但可能已排队：保留未知，不释放重注入',async()=>{
 let now=1000;const inbox=new RelayInbox(':memory:',{now:()=>now,leaseMs:1000});let sends=0;
 const {RelayPoller}=await import('../src/relay.ts');
 const poller=new RelayPoller({inbox,generation:'g',quietMs:0,isStillValid:()=>true,appendEntry:()=>{},render:()=> 'test',sendMessage:()=>{sends++;throw Error('queued then transport error');}});
 try{const id=inbox.enqueue({kind:'reconcile',subject:'goal-recovery:unknown'});poller.attach({isIdle:()=>true,hasPendingMessages:()=>false,sessionId:()=> 's'});await poller.tick();await poller.tick();
 now+=60000;inbox.recoverRecoveryEvent(id);await poller.tick();
 assert.equal(sends,1);assert.equal(inbox.get(id)?.state,'needs_attention');}finally{poller.detach();inbox.close();}
});

test('确定尚未调用发送函数的失败，可按原 token 释放',async()=>{
 const inbox=new RelayInbox(':memory:');let sends=0;const {RelayPoller}=await import('../src/relay.ts');
 const poller=new RelayPoller({inbox,generation:'g',quietMs:0,isStillValid:()=>true,appendEntry:()=>{},render:()=>{throw Error('render failed before sending');},sendMessage:()=>{sends++;}});
 try{const id=inbox.enqueue({kind:'result',subject:'not-sent'});poller.attach({isIdle:()=>true,hasPendingMessages:()=>false,sessionId:()=> 's'});await poller.tick();assert.equal(sends,0);assert.equal(inbox.get(id)?.state,'pending');}finally{poller.detach();inbox.close();}
});

test('消息已可能排队但尚未消费时撤销，保留未知而不是租约过期后重注入',async()=>{
 const h=harness();try{await h.start();h.emit('input',{source:'interactive'});assert.equal(h.inbox.get(h.id)?.state,'needs_attention');assert.equal(h.inbox.listPending(1).length,0);}finally{h.close();}
});
