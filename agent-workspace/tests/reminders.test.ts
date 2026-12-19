import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DeliveryProtocol} from '../src/delivery-protocol.ts';
import {GoalScheduler} from '../src/scheduler.ts';
import {registerReminderTools} from '../src/reminders.ts';
import type {ExtensionAPI} from '@earendil-works/pi-coding-agent';

const now=Date.parse('2030-01-01T00:00:00Z');
const input={requestId:'user-message',text:'起来活动一下，顺便喝杯水',dueAt:'2030-01-01T08:00:20+08:00',timezone:'Asia/Shanghai',graceMs:60000};

test('纯提醒到点直接通知，不创建目标、不调用执行者，重复 tick 和另一连接不重复发送',async()=>{
  const root=mkdtempSync(join(tmpdir(),'reminder-')),path=join(root,'state.db');
  const p=new DeliveryProtocol(path),peer=new DeliveryProtocol(path);let sends=0,executions=0;
  const execute=async()=>{executions++;throw Error('纯提醒不能启动 Coder');};
  const send=async(text:string)=>{assert.equal(text,input.text);sends++;return {messageIds:[100]};};
  const a=new GoalScheduler(p,{execute},send),b=new GoalScheduler(peer,{execute},send);
  try{
    const item=p.scheduleReminder(input,now);
    a.tick(now+19999);assert.equal(sends,0);
    a.tick(now+20000);b.tick(now+20000);a.tick(now+20001);
    await Promise.all([a.stop(),b.stop()]);
    assert.equal(sends,1);assert.equal(executions,0);assert.deepEqual(p.recentGoals(),[]);
    const saved=p.reminders().find(r=>r.id===item.id)!;
    assert.equal(saved.state,'sent');assert.deepEqual(JSON.parse(saved.receipt!),{messageIds:[100]});
  }finally{await a.stop();await b.stop();p.close();peer.close();}
});

test('提醒登记幂等，重启保留；取消、过期以及发送结果未知均不补发',async()=>{
  const root=mkdtempSync(join(tmpdir(),'reminder-restart-')),path=join(root,'state.db');
  let p=new DeliveryProtocol(path);let sends=0;
  const first=p.scheduleReminder(input,now);
  assert.equal(p.scheduleReminder(input,now+21000).id,first.id,'迟到重试复用登记，不顺延');
  assert.throws(()=>p.scheduleReminder({...input,text:'changed'},now),/变化/);
  const cancelled=p.scheduleReminder({...input,requestId:'cancel'},now);p.cancelReminder(cancelled.id);
  const skipped=p.scheduleReminder({...input,requestId:'expired',graceMs:0},now);
  p.close();p=new DeliveryProtocol(path);
  const a=new GoalScheduler(p,{async execute(){throw Error('must not execute');}},async()=>{sends++;throw Error('ACK lost');});
  a.tick(now+21000);await a.stop();assert.equal(sends,1);
  assert.equal(p.reminders().find(r=>r.id===first.id)!.state,'unknown');
  assert.equal(p.reminders().find(r=>r.id===skipped.id)!.state,'skipped');
  p.close();p=new DeliveryProtocol(path);
  const b=new GoalScheduler(p,{async execute(){throw Error('must not execute');}},async()=>{sends++;return {messageIds:[101]};});
  try{b.tick(now+22000);await b.stop();assert.equal(sends,1);assert.throws(()=>p.cancelReminder(first.id),/未知/);}finally{await b.stop();p.close();}
});

test('发送前持久领取后崩溃保留未知，不因重启再次发送；缺真实回执不能算送达',async()=>{
  const path=join(mkdtempSync(join(tmpdir(),'reminder-claim-')),'state.db');
  let p=new DeliveryProtocol(path);const r=p.scheduleReminder(input,now);
  assert.equal(p.claimDueReminders(now+20000).length,1);
  p.close();p=new DeliveryProtocol(path);
  assert.equal(p.claimDueReminders(now+20000).length,0);
  assert.throws(()=>p.finishReminder(r.id,{}),/回执/);
  assert.equal(p.reminders()[0].state,'unknown');p.close();
});

test('工具使用当前用户消息时间计算相对提醒；拒绝后台委托、错误引文及两个时间参数',async()=>{
  const p=new DeliveryProtocol(':memory:'),tools=new Map<string,any>();
  let internal=false;const received=Date.now()-1000;
  registerReminderTools({registerTool:(tool:any)=>tools.set(tool.name,tool)} as unknown as ExtensionAPI,p,()=>{if(internal)throw Error('后台回合不能创建提醒');});
  const quote='十分钟后提醒我喝水';const ctx={sessionManager:{getBranch:()=>[{type:'message',id:'current-user',timestamp:new Date(received).toISOString(),message:{role:'user',content:[{type:'text',text:quote}]}}]}};
  const args={text:'喝杯水',timezone:'Asia/Shanghai',delay_seconds:600,request_quote:quote};
  const create=()=>tools.get('reminder_create').execute('call',args,null,null,ctx);
  try{
    internal=true;await assert.rejects(create,/后台/);assert.equal(p.reminders().length,0);
    internal=false;
    await assert.rejects(()=>tools.get('reminder_create').execute('call',{...args,request_quote:'其他委托'},null,null,ctx),/原文/);
    await assert.rejects(()=>tools.get('reminder_create').execute('call',{...args,due_at:'2030-01-01T08:00:20+08:00'},null,null,ctx),/二选一/);
    const first=await create(),retry=await create();
    assert.equal(first.details.reminder.due_ms,received+600000);
    assert.equal(first.details.reminder.id,retry.details.reminder.id);assert.equal(p.reminders().length,1);
    assert.equal(p.recentGoals().length,0);
    await tools.get('reminder_cancel').execute('cancel',{id:first.details.reminder.id},null,null,ctx);
    assert.equal(p.reminders()[0].state,'cancelled');
  }finally{p.close();}
});

test('提醒拒绝无偏移时间、过期登记、空内容与无效时区',()=>{
  const p=new DeliveryProtocol(':memory:');try{
    assert.throws(()=>p.scheduleReminder({...input,dueAt:'2030-01-01T08:00:20'},now),/偏移/);
    assert.throws(()=>p.scheduleReminder(input,now+20001),/未来/);
    assert.throws(()=>p.scheduleReminder({...input,text:' '},now),/内容/);
    assert.throws(()=>p.scheduleReminder({...input,timezone:'bad-timezone'},now));
    assert.equal(p.reminders().length,0);
  }finally{p.close();}
});

test('reminder_create 参数 schema 明确声明 due_at 须携带时区偏移',()=>{
  const p=new DeliveryProtocol(':memory:');
  const registered:Array<{name:string;description:string;parameters:{properties?:Record<string,{description?:string}>}}>=[];
  try{
    registerReminderTools({registerTool(def){registered.push(def as never);}} as Pick<ExtensionAPI,'registerTool'>,p,()=>{});
    const createTool=registered.find(t=>t.name==='reminder_create');
    assert.ok(createTool);
    assert.match(createTool.description,/\+08:00/);
    assert.match(createTool.parameters.properties?.due_at?.description??'',/偏移/);
  }finally{p.close();}
});
