import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {EgoTaskRegistry} from '../src/ego-task-registry.mjs';
import {registerEgoTaskTools} from '../src/ego-task-tools.ts';

const identity={task_id:'test-goal',run_id:'session-a',owner_session_id:'session-a',source:{kind:'main'}};
function fixture(t:any) {
  const root=mkdtempSync(join(tmpdir(),'ego 登记 test-'));
  const path=join(root,'bindings.db');
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  return {root,path};
}
test('创建许可只发一次，重启保留 intent 且不补发',t=>{
  const {path}=fixture(t);let registry=new EgoTaskRegistry(path);
  const first=registry.reserve(identity);assert.equal(first.mayCreate,true);
  assert.match(first.binding.space_name!,/^work-pi-/);
  assert.equal(registry.reserve(identity).binding.space_name,first.binding.space_name);
  assert.equal(registry.reserve(identity).mayCreate,false);registry.close();
  registry=new EgoTaskRegistry(path);
  try {assert.equal(registry.reserve(identity).mayCreate,false);assert.equal(registry.current(identity)?.state,'intent');}
  finally{registry.close();}
});
test('同一执行只绑定原空间，另一个任务不能领取相同空间',t=>{
  const {path}=fixture(t);const registry=new EgoTaskRegistry(path);
  try {
    const first=registry.reserve(identity);
    registry.bind(identity,first.binding.token,'17');
    assert.equal(registry.bind(identity,first.binding.token,'17').space_id,'17');
    assert.throws(()=>registry.bind(identity,first.binding.token,'18'),/不能改绑/);
    const other={...identity,task_id:'other'};const second=registry.reserve(other);
    assert.throws(()=>registry.bind(other,second.binding.token,'17'),/UNIQUE/);
    assert.equal(registry.current(other)?.state,'intent');
    assert.throws(()=>registry.bind(identity,'wrong','17'),/意图不匹配/);
  }finally{registry.close();}
});
test('未知创建保留原 token，核对原空间后可补登记但无新创建许可',t=>{
  const {path}=fixture(t);const registry=new EgoTaskRegistry(path);
  try {
    const first=registry.reserve(identity);
    registry.markUnknown(identity,first.binding.token);
    assert.equal(registry.reserve(identity).mayCreate,false);
    assert.equal(registry.current(identity)?.state,'needs_reconciliation');
    registry.bind(identity,first.binding.token,'20');
    assert.equal(registry.current(identity)?.state,'bound');
  }finally{registry.close();}
});
test('另一会话不能冒领原任务，主会话 run 必须来自会话',t=>{
  const {path}=fixture(t);const registry=new EgoTaskRegistry(path);
  try {
    registry.reserve(identity);
    assert.throws(()=>registry.current({...identity,owner_session_id:'other'}),/当前会话/);
    assert.throws(()=>registry.current({...identity,source:{kind:'legacy',databasePath:join(tmpdir(),'other.db')}}),/归属不一致/);
  }finally{registry.close();}
});
test('取消、迟到 run 和来源丢失拒绝继续登记；仍可查询与保存未知',t=>{
  const {path,root}=fixture(t);const databasePath=join(root,'tasks.db');
  const tasks=new DatabaseSync(databasePath);
  tasks.exec("CREATE TABLE delivery_goals(id TEXT,status TEXT,active_run_id TEXT); INSERT INTO delivery_goals VALUES('goal','running','run');");
  const worker={task_id:'goal',run_id:'run:coder',owner_session_id:'worker',source:{kind:'goal',databasePath}};
  const registry=new EgoTaskRegistry(path);
  try {
    const first=registry.reserve(worker);
    tasks.exec("UPDATE delivery_goals SET status='cancelling'");
    assert.throws(()=>registry.bind(worker,first.binding.token,'21'),/task_ended/);
    assert.throws(()=>registry.reserve(worker),/task_ended/);
    assert.equal(registry.current(worker)?.state,'intent');
    registry.markUnknown(worker,first.binding.token);
    tasks.exec("UPDATE delivery_goals SET status='running',active_run_id='new-run'");
    assert.throws(()=>registry.bind(worker,first.binding.token,'21'),/stale_run/);
    tasks.exec('DELETE FROM delivery_goals');
    assert.throws(()=>registry.reserve(worker),/task_source_unavailable/);
  }finally{registry.close();tasks.close();}
});
test('两个数据库连接竞争同一任务只取得一次创建许可',t=>{
  const {path}=fixture(t);const a=new EgoTaskRegistry(path),b=new EgoTaskRegistry(path);
  try {assert.equal(a.reserve(identity).mayCreate,true);assert.equal(b.reserve(identity).mayCreate,false);}
  finally{a.close();b.close();}
});
test('Windows Worker CLI 支持中文空格路径，跨进程恢复同一登记',t=>{
  const {root}=fixture(t);const databasePath=join(root,'任务 来源.db');
  const tasks=new DatabaseSync(databasePath);
  tasks.exec("CREATE TABLE tasks(id INTEGER,status TEXT,cancel_requested INTEGER); INSERT INTO tasks VALUES(1,'running',0)");tasks.close();
  const request=join(root,'请求.json');writeFileSync(request,JSON.stringify({operation:'reserve',task_id:'1',run_id:'legacy-1'}));
  const invoke=()=>spawnSync(process.execPath,[resolve('scripts/ego-task-binding.mjs'),request,'--task-kind','legacy','--task-db',databasePath],{encoding:'utf8',env:{...process.env,PI_CODING_AGENT_DIR:root}});
  const first=invoke();assert.equal(first.status,0,first.stderr);assert.equal(JSON.parse(first.stdout).mayCreate,true);
  const again=invoke();assert.equal(again.status,0,again.stderr);assert.equal(JSON.parse(again.stdout).mayCreate,false);
});
test('主 Pi 工具从真实扩展上下文绑定会话，拒绝无会话调用',async t=>{
  const {path}=fixture(t);let tool:any;
  registerEgoTaskTools({registerTool(value:any){tool=value;}} as any,path);
  const invoke=(operation:string,session:string|undefined,extra:object={})=>tool.execute('call',{
    operation,task_id:'current-goal',...extra},undefined,undefined,{sessionManager:{getSessionId:()=>session}});
  await assert.rejects(()=>invoke('reserve',undefined),/身份未知/);
  const first=await invoke('reserve','actual-session');
  assert.equal(first.details.binding.owner_session_id,'actual-session');
  assert.equal(first.details.binding.run_id,'actual-session');
  assert.equal(first.details.mayCreate,true);
  await invoke('bind','actual-session',{token:first.details.binding.token,space_id:'30'});
  const next=await invoke('reserve','actual-session');assert.equal(next.details.mayCreate,false);
  assert.equal(next.details.binding.space_id,'30');
});
test('ego 交还只从 agentDelegatedToUser 回到 agent 触发，user 空间不自动唤醒',t=>{
  const {path}=fixture(t);const registry=new EgoTaskRegistry(path);
  try {
    const first=registry.reserve(identity),token=first.binding.token;
    registry.bind(identity,token,'40');
    assert.deepEqual(registry.observeOwnership(token,'agent','2026-11-26T00:00:00.000Z'),{previous:null,returnAt:null});
    assert.deepEqual(registry.observeOwnership(token,'agentDelegatedToUser','2026-11-26T00:00:10.000Z'),{previous:'agent',returnAt:null});
    const returned=registry.observeOwnership(token,'agent','2026-11-26T00:00:20.000Z');
    assert.equal(returned?.previous,'agentDelegatedToUser');
    assert.equal(returned?.returnAt,'2026-11-26T00:00:20.000Z');
    assert.equal(registry.markReturnRaised(token,returned!.returnAt!,'event-1'),true);
    assert.equal(registry.markReturnRaised(token,returned!.returnAt!,'event-2'),false);
    assert.deepEqual(registry.observeOwnership(token,'agent','2026-11-26T00:00:30.000Z'),{previous:'agent',returnAt:null});
    const secondIdentity={...identity,task_id:'user-space'};
    const second=registry.reserve(secondIdentity),other=second.binding.token;
    registry.bind(secondIdentity,other,'41');
    registry.observeOwnership(other,'agent','2026-11-26T00:01:00.000Z');
    registry.observeOwnership(other,'user','2026-11-26T00:01:10.000Z');
    assert.deepEqual(registry.observeOwnership(other,'agent','2026-11-26T00:01:20.000Z'),{previous:'user',returnAt:null});
  } finally {registry.close();}
});
test('接管请求后的快速交还可按 handoff 时间补回，但不足 30 秒不唤醒',t=>{
  const {path}=fixture(t);const registry=new EgoTaskRegistry(path);
  try {
    const identity2={...identity,task_id:'handoff-fast'};
    const {binding}=registry.reserve(identity2),token=binding.token;
    registry.bind(identity2,token,'42');
    registry.observeOwnership(token,'agent','2026-11-26T00:00:00.000Z');
    registry.markHandoff(token,'2026-11-26T00:00:10.000Z');
    assert.deepEqual(registry.observeOwnership(token,'agent','2026-11-26T00:00:20.000Z'),{previous:'agent',returnAt:null});
    const returned=registry.observeOwnership(token,'agent','2026-11-26T00:00:40.000Z');
    assert.equal(returned?.returnAt,'2026-11-26T00:00:40.000Z');
  } finally {registry.close();}
});
test('用户重新拿回空间时未发出的接回事件作废',t=>{
  const {path}=fixture(t);const registry=new EgoTaskRegistry(path);
  try {
    const identity2={...identity,task_id:'pending-return'};
    const {binding}=registry.reserve(identity2),token=binding.token;
    registry.bind(identity2,token,'43');
    registry.observeOwnership(token,'agent','2026-11-26T00:00:00.000Z');
    registry.observeOwnership(token,'agentDelegatedToUser','2026-11-26T00:00:10.000Z');
    assert.equal(registry.observeOwnership(token,'agent','2026-11-26T00:00:20.000Z')?.returnAt,'2026-11-26T00:00:20.000Z');
    registry.observeOwnership(token,'user','2026-11-26T00:00:30.000Z');
    assert.deepEqual(registry.observeOwnership(token,'agent','2026-11-26T00:00:40.000Z'),{previous:'user',returnAt:null});
  } finally {registry.close();}
});

test('旧列级 UNIQUE 迁移后允许复用已清扫 space_id，且凭实时列表对账已消失旧空间',async t=>{
  const {root}=fixture(t);const path=join(root,'legacy-recycle.db');
  const legacy=new DatabaseSync(path);
  legacy.exec("CREATE TABLE ego_task_bindings(task_id TEXT,run_id TEXT,owner_session_id TEXT,source_json TEXT,token TEXT UNIQUE,state TEXT,space_id TEXT UNIQUE,created_at TEXT,updated_at TEXT,PRIMARY KEY(task_id,run_id));");
  legacy.exec("INSERT INTO ego_task_bindings VALUES('cleaned','s0','s0','{\"kind\":\"main\"}','tok-cleaned','bound','2','t0','t0')");
  legacy.close();

  const registry=new EgoTaskRegistry(path);
  try {
    registry.observeAbsent('tok-cleaned');
    // 1. 已确认清扫（cleanup_state=done）的历史编号可直接复用
    const reuseId={task_id:'reuse-cleaned',run_id:'s1',owner_session_id:'s1',source:{kind:'main'}};
    const r1=registry.reserve(reuseId);
    assert.equal(registry.bind(reuseId,r1.binding.token,'2').space_id,'2');

    // 2. 未清扫的旧登记占用编号 3：只要旧 space_name 仍在实时列表，严禁抢占；确认消失后记为 space_absent 并绑定
    const staleId={task_id:'stale-task',run_id:'s-old',owner_session_id:'s-old',source:{kind:'main'}};
    const stale=registry.reserve(staleId);
    registry.bind(staleId,stale.binding.token,'3');
  } finally {registry.close();}

  let liveSpaces:Array<{id:number;name:string;ownership:string}>=[];
  let tool:any;
  registerEgoTaskTools({registerTool(v:any){tool=v;}} as any,path,async()=>liveSpaces);
  const ctx={sessionManager:{getSessionId:()=>'s-new'}};
  const fresh=(await tool.execute('c1',{operation:'reserve',task_id:'fresh-task'},undefined,undefined,ctx)).details;
  const staleRow=new EgoTaskRegistry(path);
  const oldName=staleRow.list().find(r=>r.task_id==='stale-task')!.space_name!;
  staleRow.close();

  // 旧空间仍在实时列表时拒绝绑定
  liveSpaces=[{id:3,name:fresh.binding.space_name,ownership:'agent'},{id:9,name:oldName,ownership:'agent'}];
  await assert.rejects(()=>tool.execute('c2',{operation:'bind',task_id:'fresh-task',token:fresh.binding.token,space_id:'3'},undefined,undefined,ctx),/未确认消失/);

  // 旧空间已不在实时列表，且编号 3 唯一对应新空间名时完成对账绑定
  liveSpaces=[{id:3,name:fresh.binding.space_name,ownership:'agent'}];
  const bound=(await tool.execute('c3',{operation:'bind',task_id:'fresh-task',token:fresh.binding.token,space_id:'3'},undefined,undefined,ctx)).details;
  assert.equal(bound.space_id,'3');
  assert.equal(bound.state,'bound');

  const check=new EgoTaskRegistry(path);
  try {
    const oldAfter=check.list().find(r=>r.task_id==='stale-task')!;
    assert.equal(oldAfter.cleanup_state,'done');
    assert.equal(JSON.parse(oldAfter.cleanup_receipt_json!).observation,'space_absent');
    assert.equal(JSON.parse(oldAfter.cleanup_receipt_json!).finishConfirmed,false);
  } finally {check.close();}
});
