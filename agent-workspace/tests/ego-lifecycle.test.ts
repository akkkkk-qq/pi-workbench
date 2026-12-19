import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {EgoTaskRegistry} from '../src/ego-task-registry.mjs';
import {EgoLifecycle,egoTaskIsTerminal,type EgoSpace} from '../src/ego-lifecycle.ts';
import {createEgoCleanupPort,egoCleanupScript} from '../src/ego-cleanup-port.ts';
import {RESULT_MARKER} from '../src/browser-ego.mjs';

function fixture(t:any) {
  const root=mkdtempSync(join(tmpdir(),'ego-lifecycle-'));
  const path=join(root,'registry.db'),registry=new EgoTaskRegistry(path);
  t.after(()=>{registry.close();rmSync(root,{recursive:true,force:true});});
  const identity={task_id:'goal',run_id:'session',owner_session_id:'session',source:{kind:'main'}};
  const binding=registry.reserve(identity).binding;
  return {root,path,registry,identity,binding};
}
test('只清扫终态 agent；用户和已委托给用户的空间永不清扫',async t=>{
  const {path,registry,identity,binding}=fixture(t);
  registry.bind(identity,binding.token,'2');registry.end(identity,binding.token);
  let ownership='user',count=0;
  const lifecycle=new EgoLifecycle(path,{
    list:async()=>[{id:2,name:binding.space_name!,ownership}],
    finish:async()=>{count++;return 'finished';},
  },()=>{});
  await lifecycle.tick();ownership='agentDelegatedToUser';await lifecycle.tick();assert.equal(count,0);
  ownership='agent';await lifecycle.tick();await lifecycle.tick();assert.equal(count,1);
  assert.equal(registry.current(identity)?.cleanup_state,'done');
});
test('列表含 ID 为 0 的用户空间时仍可清扫关联终态 agent 空间，用户空间保持不动',async t=>{
  const {root,path,registry,identity,binding}=fixture(t);
  registry.bind(identity,binding.token,'2');registry.end(identity,binding.token);
  const spaces=[{id:0,name:'',ownership:'user'},{id:2,name:binding.space_name!,ownership:'agent'}];
  const finished:number[]=[],errors:string[]=[];
  // 执行真实清扫脚本，仅替换官方接口，避免访问真实浏览器空间。
  const port=createEgoCleanupPort(root,async source=>{
    let result:unknown;
    const run=new Function('listTaskSpaces','taskSpace','console',`return (async()=>{${source}})()`);
    await run(async()=>spaces,async(id:number)=>{
      assert.equal(id,2);
      return {ownership:'agent',finish:async()=>{finished.push(id);}};
    },{log(line:string){result=JSON.parse(line.slice(RESULT_MARKER.length));}});
    return {ok:true,exitCode:0,result,stdout:'',stderr:'',durationMs:0};
  });
  assert.deepEqual(await port.list(),spaces);
  const lifecycle=new EgoLifecycle(path,port,message=>errors.push(message));
  await lifecycle.tick();await lifecycle.tick();
  assert.deepEqual(errors,[]);assert.deepEqual(finished,[2]);
  assert.equal(registry.current(identity)?.cleanup_state,'done');
  assert.deepEqual(spaces[0],{id:0,name:'',ownership:'user'});
});
test('清扫列表仍拒绝负数、非安全整数、缺失字段及非法结构',async()=>{
  const valid={id:0,name:'',ownership:'user'};
  const invalid:unknown[]=[null,{},[null],[{}],...[-1,0.5,Number.MAX_SAFE_INTEGER+1,'0'].map(id=>[{...valid,id}]),[{...valid,name:null}],[{...valid,ownership:null}]];
  for(const result of invalid){
    const port=createEgoCleanupPort('unused',async()=>({ok:true,exitCode:0,result,stdout:'',stderr:'',durationMs:0}));
    await assert.rejects(port.list(),/ego 空间列表格式未知/);
  }
});
test('非终态、未知任务及无关联空间均保留；不根据年龄推断结束',async t=>{
  const {path,registry,identity,binding}=fixture(t);registry.bind(identity,binding.token,'2');
  let count=0;
  const lifecycle=new EgoLifecycle(path,{list:async()=>[{id:2,name:binding.space_name!,ownership:'agent'},{id:3,name:'unregistered',ownership:'agent'}],finish:async()=>{count++;return 'finished';}},()=>{});
  await lifecycle.tick();assert.equal(count,0);
  registry.end(identity,binding.token);await lifecycle.tick();assert.equal(count,1);
});
test('崩溃前只有创建意图：按唯一保存名字找回空间，不重新创建',async t=>{
  const {path,registry,identity,binding}=fixture(t);registry.end(identity,binding.token);
  let id=0;
  const lifecycle=new EgoLifecycle(path,{list:async()=>[{id:22,name:binding.space_name!,ownership:'agent'}],finish:async space=>{id=space.id;return 'finished';}},()=>{});
  await lifecycle.tick();assert.equal(id,22);assert.equal(registry.current(identity)?.cleanup_state,'done');
});
test('finish 回执未知或清扫时崩溃，重启不重放 finish',async t=>{
  const {path,registry,identity,binding}=fixture(t);registry.bind(identity,binding.token,'2');registry.end(identity,binding.token);
  let count=0;
  const port={list:async()=>[{id:2,name:binding.space_name!,ownership:'agent'}],finish:async():Promise<'finished'>=>{count++;throw Error('lost receipt');}};
  await new EgoLifecycle(path,port,()=>{}).tick();assert.equal(registry.current(identity)?.cleanup_state,'unknown');
  await new EgoLifecycle(path,port,()=>{}).tick();assert.equal(count,1);
});
test('不同 lifecycle 并发 tick 只领取一次清扫',async t=>{
  const {path,registry,identity,binding}=fixture(t);registry.bind(identity,binding.token,'2');registry.end(identity,binding.token);
  let count=0;
  const port={list:async()=>[{id:2,name:binding.space_name!,ownership:'agent'}],finish:async()=>{count++;return 'finished' as const;}};
  await Promise.all([new EgoLifecycle(path,port,()=>{}).tick(),new EgoLifecycle(path,port,()=>{}).tick()]);assert.equal(count,1);
});
test('名字或 ID 不匹配、名字重复均保留',async t=>{
  const {path,registry,identity,binding}=fixture(t);registry.bind(identity,binding.token,'2');registry.end(identity,binding.token);
  const port={list:async()=>[{id:2,name:'different',ownership:'agent'},{id:3,name:binding.space_name!,ownership:'agent'}],finish:async()=>{throw Error('must not finish');}};
  await new EgoLifecycle(path,port,()=>{}).tick();assert.equal(registry.current(identity)?.cleanup_state,'none');
});
test('清扫脚本在执行现场二次核对所有权，不能 takeover 或 claim',async()=>{
  const expected={id:2,name:'expected',ownership:'agent'};
  let ownership='agent',finishes=0,lists=0;
  const run=new Function('listTaskSpaces','taskSpace','console',`return (async()=>{${egoCleanupScript(expected)}})()`);
  await run(async()=>{lists++;return [{...expected,ownership:lists===1?'agent':'agentDelegatedToUser'}];},async()=>({ownership,finish:async()=>{finishes++;}}),{log(){}});
  assert.equal(finishes,0);assert.doesNotMatch(egoCleanupScript(expected),/takeOverTaskSpace|claimTaskSpace/);
  lists=0;
  await run(async()=>[{...expected,ownership}],async()=>({ownership,finish:async()=>{finishes++;}}),{log(){}});
  assert.equal(finishes,1);
});
test('正式目标仅确认终态才清扫，blocked、cancelling、旧 run 不算',t=>{
  const {root,binding}=fixture(t);const databasePath=join(root,'tasks.db');
  const db=new DatabaseSync(databasePath);
  db.exec("CREATE TABLE delivery_goals(id TEXT,status TEXT,active_run_id TEXT);INSERT INTO delivery_goals VALUES('goal','running','run')");
  const worker={...binding,run_id:'run:coder',source_json:JSON.stringify({kind:'goal',databasePath})};
  try {
    for(const status of ['running','blocked','cancelling','executed','verifying']){
      db.prepare('UPDATE delivery_goals SET status=?').run(status);assert.equal(egoTaskIsTerminal(worker),false);
    }
    for(const status of ['accepted','delivered','cancelled','abandoned']){
      db.prepare('UPDATE delivery_goals SET status=?').run(status);assert.equal(egoTaskIsTerminal(worker),true);
    }
    db.exec("UPDATE delivery_goals SET active_run_id='new'");assert.equal(egoTaskIsTerminal(worker),false);
  }finally{db.close();}
});
test('旧版本登记数据库可迁移；缺少原名字的旧记录不会被清扫',async t=>{
  const {root}=fixture(t);const path=join(root,'old.db');const old=new DatabaseSync(path);
  old.exec("CREATE TABLE ego_task_bindings(task_id TEXT,run_id TEXT,owner_session_id TEXT,source_json TEXT,token TEXT UNIQUE,state TEXT,space_id TEXT UNIQUE,created_at TEXT,updated_at TEXT,PRIMARY KEY(task_id,run_id));INSERT INTO ego_task_bindings VALUES('old','s','s','{\"kind\":\"main\"}','token','bound','2','old','old')");old.close();
  const registry=new EgoTaskRegistry(path);
  try{const row=registry.list()[0];assert.equal(row.space_name,null);assert.equal(row.cleanup_state,'none');}
  finally{registry.close();}
  let listed=false;await new EgoLifecycle(path,{list:async()=>{listed=true;return [];},finish:async()=>{throw Error();}},()=>{},()=>true).tick();assert.equal(listed,false);
});
test('上次 finish 回执丢失但空间已消失时只记观察，不补造 finish 成功',async t=>{
  const {path,registry,identity,binding}=fixture(t);registry.bind(identity,binding.token,'2');registry.end(identity,binding.token);
  registry.claimCleanup(binding.token);registry.cleanupResult(binding.token,'unknown');
  const lifecycle=new EgoLifecycle(path,{list:async()=>[],finish:async()=>{throw Error('must not finish');}},()=>{});
  await lifecycle.tick();
  const row=registry.current(identity)!;assert.equal(row.cleanup_state,'done');
  assert.deepEqual(JSON.parse(row.cleanup_receipt_json!),{observation:'space_absent',finishConfirmed:false});
});
test('活跃主会话空间从 agentDelegatedToUser 回到 agent 时登记一次接回事件',async t=>{
  const {path,registry,identity,binding}=fixture(t);
  registry.bind(identity,binding.token,'2');
  let ownership='agent';const returns:Array<{token:string;at:string}>=[];
  const lifecycle=new EgoLifecycle(path,{list:async()=>[{id:2,name:binding.space_name!,ownership}],finish:async()=>{throw Error('must not finish');}},()=>{},undefined,0,()=> 'session');
  lifecycle.onReturn=(row,at)=>{returns.push({token:row.token,at});return 'ego-event-1';};
  await lifecycle.tick();
  ownership='agentDelegatedToUser';await lifecycle.tick();
  ownership='agent';await lifecycle.tick();
  assert.equal(returns.length,1);
  const row=registry.current(identity)!;
  assert.equal(row.return_event_id,'ego-event-1');
  assert.equal(row.return_event_at,returns[0]?.at);
  await lifecycle.tick();assert.equal(returns.length,1);
});
test('user 空间回到 agent 不自动接回',async t=>{
  const {path,registry,identity,binding}=fixture(t);
  registry.bind(identity,binding.token,'2');
  let ownership='agent',count=0;
  const lifecycle=new EgoLifecycle(path,{list:async()=>[{id:2,name:binding.space_name!,ownership}],finish:async()=>{throw Error('must not finish');}},()=>{},undefined,0,()=> 'session');
  lifecycle.onReturn=()=>{count++;return 'event';};
  await lifecycle.tick();ownership='user';await lifecycle.tick();ownership='agent';await lifecycle.tick();
  assert.equal(count,0);
});
test('接回事件写入失败时保留待发状态，下一轮重试同一时间',async t=>{
  const {path,registry,identity,binding}=fixture(t);
  registry.bind(identity,binding.token,'2');
  let ownership='agent',calls=0;const at:string[]=[];
  const lifecycle=new EgoLifecycle(path,{list:async()=>[{id:2,name:binding.space_name!,ownership}],finish:async()=>{throw Error('must not finish');}},()=>{},undefined,0,()=> 'session');
  lifecycle.onReturn=(_row,returnAt)=>{calls++;at.push(returnAt);return calls===1?undefined:'event-2';};
  await lifecycle.tick();ownership='agentDelegatedToUser';await lifecycle.tick();ownership='agent';await lifecycle.tick();
  assert.equal(calls,1);assert.equal(registry.current(identity)?.return_event_id,null);
  await lifecycle.tick();assert.equal(calls,2);assert.equal(at[1],at[0]);assert.equal(registry.current(identity)?.return_event_id,'event-2');
});
test('接管请求后的快速交还可由 handoff 时间补回',async t=>{
  const {path,registry,identity,binding}=fixture(t);
  registry.bind(identity,binding.token,'2');
  let count=0;
  const lifecycle=new EgoLifecycle(path,{list:async()=>[{id:2,name:binding.space_name!,ownership:'agent'}],finish:async()=>{throw Error('must not finish');}},()=>{},undefined,0,()=> 'session');
  lifecycle.onReturn=()=>{count++;return 'event';};
  await lifecycle.tick();
  registry.markHandoff(binding.token,new Date(Date.now()-31_000).toISOString());
  await lifecycle.tick();
  assert.equal(count,1);
});
test('其他主会话或已结束登记不自动接回',async t=>{
  const {path,registry,identity,binding}=fixture(t);
  registry.bind(identity,binding.token,'2');
  let ownership='agent',count=0;
  const lifecycle=new EgoLifecycle(path,{list:async()=>[{id:2,name:binding.space_name!,ownership}],finish:async()=>{throw Error('must not finish');}},()=>{},undefined,0,()=> 'other-session');
  lifecycle.onReturn=()=>{count++;return 'event';};
  await lifecycle.tick();ownership='agentDelegatedToUser';await lifecycle.tick();ownership='agent';await lifecycle.tick();
  assert.equal(count,0);
  const same=new EgoLifecycle(path,{list:async()=>[{id:2,name:binding.space_name!,ownership:'user'}],finish:async()=>{throw Error('must not finish');}},()=>{},undefined,0,()=> 'session');
  registry.end(identity,binding.token);same.onReturn=()=>{count++;return 'event';};
  await same.tick();assert.equal(count,0);
});
