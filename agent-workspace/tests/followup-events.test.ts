import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {FollowupStore,registerFollowupTools} from '../src/followups.ts';
import {FollowupEvents,registerFollowupCheckTools,followupCheckToolAllowed} from '../src/followup-events.ts';
import {RelayInbox,type RelayOwner} from '../src/relay-inbox.ts';
import {RelayPoller} from '../src/relay.ts';
import type {DeliveryGoal} from '../src/delivery-protocol.ts';
import type {ExtensionAPI} from '@earendil-works/pi-coding-agent';

function harness(send?:(text:string)=>Promise<unknown>) {
  const dir=mkdtempSync(join(tmpdir(),'followup-events-')),path=join(dir,'state.db');
  let now=Date.parse('2030-01-01T00:00:00Z');
  const goal={id:'goal',status:'running',activeRunId:'run-1'} as DeliveryGoal;
  const goals={getGoal(){return goal;}};
  const store=new FollowupStore(path,goals,()=>now),inbox=new RelayInbox(path,{now:()=>now});
  const sent:string[]=[];
  const checks=new FollowupEvents(store,inbox,send??(async text=>{sent.push(text);return{messageIds:[1]};}),()=>now);
  const create=(notify:'notify'|'quiet'='notify')=>{
    const item=store.create({goalId:goal.id,summary:'等待确认',waitCondition:'用户确认',scope:'只提醒，不执行',timezone:'UTC',notify,nextCheckAt:new Date(now+1000).toISOString()});checks.track(item.id);return item;
  };
  const claim=()=>{
    const event=inbox.listPending()[0]!;assert.ok(event);
    const identity:RelayOwner={generation:'gen',sessionId:'session',pid:100};
    const claimed=inbox.claim(event.id,identity)!;assert.ok(claimed);assert.ok(inbox.consume(event.id,claimed.token,{fixture:true}));
    return {event,owner:{...identity,token:claimed.token}};
  };
  return {dir,path,store,inbox,checks,goal,goals,create,claim,sent,advance:(ms=2000)=>{now+=ms;},clock:()=>now,
    async close(){await checks.stop();store.close();inbox.close();rmSync(dir,{recursive:true,force:true});}};
}

test('同一到期事件重复扫描和多连接重读只排入一次，检查无变化不通知且消费一次性时间',async()=>{
  const h=harness();try{
    const item=h.create();h.advance();h.checks.tick();h.checks.tick();
    const other=new FollowupStore(h.path,h.goals,h.clock);const checks=new FollowupEvents(other,h.inbox,async()=>assert.fail('must not send'),h.clock);
    checks.tick();assert.equal(h.inbox.listPending().length,1);assert.equal(h.store.get(item.id)!.state,'ready');
    const {event,owner}=h.claim();await h.checks.resolve(event,owner,{outcome:'no_change',evidence:'只等待用户确认，当前没有新确认'});
    h.checks.tick();assert.equal(h.sent.length,0);assert.equal(h.store.get(item.id)!.state,'waiting');assert.equal(h.store.get(item.id)!.nextCheckMs,null);assert.equal(h.inbox.get(event.id)!.state,'handled');
    checks.tick();assert.equal(h.inbox.listPending().length,0);await checks.stop();other.close();
  }finally{await h.close();}
});

test('用户对话忙碌时由既有 Relay 保留事件，空闲后才注入',async()=>{
  const h=harness();let idle=false;const messages:any[]=[];
  const poller=new RelayPoller({inbox:h.inbox,generation:'g',sendMessage:m=>messages.push(m),appendEntry:()=>{},isStillValid:e=>h.checks.valid(e),render:e=>h.checks.render(e),quietMs:0,now:h.clock});
  try{h.create();h.advance();h.checks.tick();poller.attach({isIdle:()=>idle,hasPendingMessages:()=>false,sessionId:()=> 's'});await poller.tick();assert.equal(messages.length,0);assert.equal(h.inbox.listPending().length,1);idle=true;await poller.tick();assert.equal(messages.length,1);assert.match(messages[0].content,/没有有效授权时只检查/);}finally{poller.detach();await h.close();}
});

test('可信检查回合的工具门禁阻止写文件、shell 和重新委派，正常用户回合不受影响',async()=>{
  const h=harness();const messages:any[]=[];
  const poller=new RelayPoller({inbox:h.inbox,generation:'g',sendMessage:m=>messages.push(m),appendEntry:()=>{},isStillValid:e=>h.checks.valid(e),render:e=>h.checks.render(e),allowTool:(_e,name)=>followupCheckToolAllowed(name),quietMs:0,now:h.clock});
  try{h.create();h.advance();h.checks.tick();poller.attach({isIdle:()=>true,hasPendingMessages:()=>false,sessionId:()=> 's'});await poller.tick();poller.onMessageStart({role:'custom',customType:'workbench-relay-event',details:messages[0].details});
    assert.doesNotThrow(()=>poller.validateTool('followup_check_begin'));assert.doesNotThrow(()=>poller.validateTool('read'));
    for(const name of ['bash','write','edit','delivery_goal_execute','herdr_delegate_async','followup_resume','followup_execution_authorize','followup_execution_revoke'])assert.throws(()=>poller.validateTool(name),/未获准/);
    poller.onMessageStart({role:'user'});assert.doesNotThrow(()=>poller.validateTool('bash'));
  }finally{poller.detach();await h.close();}
});

test('暂停和关闭使已排入事件失效，迟到结果不能改变最新状态',async()=>{
  for(const close of [false,true]){
    const h=harness();try{const item=h.create();h.advance();h.checks.tick();const {event,owner}=h.claim();
      if(close)h.store.closeItem(item.id,{reason:'human'});else h.store.pause(item.id,{expectedVersion:2});
      await assert.rejects(()=>h.checks.resolve(event,owner,{outcome:'changed',evidence:'old',message:'old'}));h.checks.tick();assert.equal(h.sent.length,0);assert.equal(h.store.get(item.id)!.state,close?'closed':'paused');assert.equal(h.inbox.get(event.id)!.state,'expired');
    }finally{await h.close();}
  }
});

test('补充要求后旧事件失效，排入含最新版本的检查，不丢失等待事项',async()=>{
  const h=harness();try{const item=h.create();h.advance();h.checks.tick();const old=h.claim();h.store.amend(item.id,'新的确认条件');h.checks.tick();h.checks.tick();const current=h.claim();assert.notEqual(old.event.id,current.event.id);assert.equal(current.event.revision,'v3');await assert.rejects(()=>h.checks.resolve(old.event,old.owner,{outcome:'no_change',evidence:'stale'}));await h.checks.resolve(current.event,current.owner,{outcome:'no_change',evidence:'按新增条件确认无变化'});assert.equal(h.store.get(item.id)!.notes.length,1);}finally{await h.close();}
});

test('任务结果事件按关联 run 去重，既有已完成结果不在创建时重新提醒',async()=>{
  const h=harness();try{
    h.goal.status='delivered';const item=h.create();h.checks.tick();assert.equal(h.inbox.listPending().length,0);
    h.goal.activeRunId='run-2';h.goal.status='running';h.checks.tick();assert.equal(h.inbox.listPending().length,0);
    h.goal.status='executed';h.checks.tick();const {event,owner}=h.claim();assert.equal(h.checks.forEvent(event)!.kind,'result');await h.checks.resolve(event,owner,{outcome:'changed',evidence:'关联 run-2 产生执行结果，尚未验收',message:'关联任务产生结果，等待验收'});
    assert.equal(h.sent.length,1);h.goal.status='accepted';h.checks.tick();h.goal.status='delivered';h.checks.tick();assert.equal(h.inbox.listPending().length,0);assert.equal(h.store.get(item.id)!.nextCheckMs!==null,true);
  }finally{await h.close();}
});

test('离线过期合并一次，重开数据库仍使用同一稳定事件',async()=>{
  const h=harness();try{const item=h.create();h.advance(7*86400000);h.checks.tick();const id=h.inbox.listPending()[0]!.id;
    const other=new FollowupStore(h.path,h.goals,h.clock);const checks=new FollowupEvents(other,h.inbox,async()=>({}),h.clock);checks.tick();assert.equal(h.inbox.listPending().length,1);assert.equal(h.inbox.listPending()[0]!.id,id);await checks.stop();other.close();assert.equal(h.store.get(item.id)!.state,'ready');
  }finally{await h.close();}
});

test('关联任务 run 被替换，旧结果不得提醒或继续，新 run 只在产生结果后触发',async()=>{
  const h=harness();try{h.create();h.goal.status='executed';h.checks.tick();const old=h.claim();h.goal.activeRunId='replacement';h.goal.status='running';assert.equal(h.checks.valid(old.event),false);h.checks.tick();assert.equal(h.inbox.get(old.event.id)!.state,'expired');await assert.rejects(()=>h.checks.resolve(old.event,old.owner,{outcome:'changed',evidence:'late',message:'late'}));h.checks.tick();assert.equal(h.inbox.listPending().length,0);h.goal.status='executed';h.checks.tick();assert.equal(h.inbox.listPending().length,1);assert.equal(h.sent.length,0);}finally{await h.close();}
});

test('通知失败保留 unknown，不当作送达，不重复发送',async()=>{
  let sends=0;const h=harness(async()=>{sends++;throw Error('network unknown');});try{const item=h.create();h.advance();h.checks.tick();const {event,owner}=h.claim();const result=await h.checks.resolve(event,owner,{outcome:'decision',evidence:'等待用户选择',message:'请确认是否继续'});assert.equal(result.notice_state,'unknown');assert.equal(h.inbox.get(event.id)!.state,'needs_attention');assert.equal(h.store.get(item.id)!.nextCheckMs,null);for(let n=0;n<3;n++)h.checks.tick();await assert.rejects(()=>h.checks.resolve(event,owner,{outcome:'decision',evidence:'retry',message:'retry'}));assert.equal(sends,1);}finally{await h.close();}
});

test('空或伪回执不能标记通知送达',async()=>{
  for(const receipt of [undefined,{}, {messageIds:[]},{messageIds:[0]}]) {
    const h=harness(async()=>receipt);try{h.create();h.advance();h.checks.tick();const {event,owner}=h.claim();const row=await h.checks.resolve(event,owner,{outcome:'decision',evidence:'等待用户确认',message:'请确认'});assert.equal(row.notice_state,'unknown');assert.equal(row.receipt,null);assert.equal(h.inbox.get(event.id)!.state,'needs_attention');}finally{await h.close();}
  }
});

test('模型不得把未验收结果或缺少产物核对的结果通知为可交付',async()=>{
  const h=harness();try{h.create();h.advance();h.checks.tick();const {event,owner}=h.claim();await assert.rejects(()=>h.checks.resolve(event,owner,{outcome:'deliverable',evidence:'model says ready',message:'ready'}),/交付协议/);h.goal.status='accepted';await assert.rejects(()=>h.checks.resolve(event,owner,{outcome:'deliverable',evidence:'accepted',message:'ready'}),/产物核对/);assert.equal(h.sent.length,0);assert.equal(h.checks.valid(event),true);}finally{await h.close();}
});

test('quiet 偏好抑制通知；发送后新暂停不会被迟到回执撤销',async()=>{
  const quiet=harness();try{quiet.create('quiet');quiet.advance();quiet.checks.tick();const {event,owner}=quiet.claim();const r=await quiet.checks.resolve(event,owner,{outcome:'changed',evidence:'new result',message:'notice'});assert.equal(r.notice_state,'suppressed');assert.equal(quiet.sent.length,0);}finally{await quiet.close();}
  let release!:(v:unknown)=>void;const h=harness(()=>new Promise(resolve=>{release=resolve;}));try{const item=h.create();h.advance();h.checks.tick();const {event,owner}=h.claim();const pending=h.checks.resolve(event,owner,{outcome:'changed',evidence:'new',message:'notice'});h.store.pause(item.id,{expectedVersion:2});release({messageIds:[1]});await pending;assert.equal(h.store.get(item.id)!.state,'paused');assert.equal(h.store.get(item.id)!.version,3);}finally{await h.close();}
});

test('发送意图之后崩溃，恢复只标未知；已有本地处置恢复不重复发送',async()=>{
  for(const state of ['sending','suppressed','sent']){
    const h=harness();try{const item=h.create();h.advance();h.checks.tick();const {event}=h.claim();const row=h.checks.forEvent(event)!;
      h.store.db.prepare('UPDATE followup_checks SET outcome=?,evidence=?,notice_state=?,notice_until=? WHERE id=?').run('changed','persisted',state,h.clock()+1000,row.id);
      h.advance();h.checks.tick();h.checks.tick();assert.equal(h.sent.length,0);assert.equal(h.store.get(item.id)!.nextCheckMs,null);assert.equal(h.checks.get(row.id)!.notice_state,state==='sending'?'unknown':state);
    }finally{await h.close();}
  }
});

test('工具返回实际能力，改期可同步纠正旧摘要且旧参数重放被拒绝',async()=>{
  const h=harness();try{const tools=new Map<string,any>();registerFollowupTools({registerTool:(t:any)=>tools.set(t.name,t)} as unknown as ExtensionAPI,h.store,{onCreated:id=>h.checks.track(id)});
    const created=await tools.get('followup_create').execute('c',{goal_id:'goal',summary:'明天十点检查',wait_condition:'确认',scope:'只提醒',timezone:'UTC'});
    const view=JSON.parse(created.content[0].text);assert.equal(view.scheduling.automatic_checks,false);
    const id=created.details.item.id;h.store.pause(id,{expectedVersion:1});const request={expectedVersion:2,summary:'等待确认',nextCheckAt:'2030-01-01T01:00:00Z'};const updated=h.store.resume(id,request);assert.equal(updated.summary,'等待确认');assert.equal(h.store.resume(id,request).version,updated.version);assert.throws(()=>h.store.resume(id,{...request,summary:'old'}));
    registerFollowupCheckTools({registerTool:(t:any)=>tools.set(t.name,t)} as unknown as ExtensionAPI,h.checks,()=>{throw Error('no trusted admission');});await assert.rejects(()=>tools.get('followup_check_begin').execute('b',{event_id:'fake'}),/no trusted admission/);
  }finally{await h.close();}
});
