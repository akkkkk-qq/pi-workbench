import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {PiCrashRecovery} from '../src/pi-crash-recovery.mjs';

test('守护领取使用出生身份；重复观察者及未知存活子进程不能抢占',()=>{
  const root=mkdtempSync(join(tmpdir(),'crash-owner-'));let childState:'alive'|'unknown'|'reused'='alive';
  const probe={inspect(pid:number){return {exists:true,creationTime:pid===process.pid?'owner':childState==='unknown'?null:childState==='reused'?'other':'child'};}};
  const first=new PiCrashRecovery(root,{probe,backoffMs:20});
  try {
    assert.throws(()=>new PiCrashRecovery(root,{probe,backoffMs:20}),/拒绝重复/);
    first.bind(999);first.close();
    childState='unknown';assert.throws(()=>new PiCrashRecovery(root,{probe,backoffMs:20}),/身份未知/);
    childState='reused';const next=new PiCrashRecovery(root,{probe,backoffMs:20});next.close();
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('恢复预算和主动停止跨进程保留，仅显式重置开启下一次人工启动',()=>{
  const root=mkdtempSync(join(tmpdir(),'crash-budget-')),probe={inspect(){return {exists:true,creationTime:'owner'};}};
  let manager=new PiCrashRecovery(root,{budget:2,backoffMs:20,probe});
  try {
    assert.equal(manager.prepare({},{}).delayMs,20);manager.close();
    manager=new PiCrashRecovery(root,{budget:2,backoffMs:20,probe});assert.equal(manager.prepare({},{}).delayMs,40);
    assert.throws(()=>manager.prepare({},{}),/预算上限/);manager.stop('主动停止');assert.throws(()=>manager.beginLaunch('forbidden'),/主动停止/);manager.close();
    assert.throws(()=>new PiCrashRecovery(root,{budget:2,backoffMs:20,probe}),/主动停止/);
    manager=new PiCrashRecovery(root,{budget:2,backoffMs:20,probe,reset:true});assert.equal(manager.record().attempts,0);
  }finally{manager.close();rmSync(root,{recursive:true,force:true});}
});

test('状态 JSON 发布受阻不改变启动、恢复预算或停止事实，解除障碍后可重新发布',t=>{
  const root=mkdtempSync(join(tmpdir(),'crash-status-')),statusPath=join(root,'status.json');
  const probe={inspect(pid:number){return {exists:true,creationTime:pid===process.pid?'owner':'child'};}};
  let manager=new PiCrashRecovery(root,{budget:2,backoffMs:20,probe,statusPath});
  const diagnostics:string[]=[];
  t.mock.method(process.stderr,'write',(chunk:unknown)=>{diagnostics.push(String(chunk));return true;});
  const evidence={instanceId:'original'},session={sessionId:'session-1'};
  try {
    rmSync(statusPath);mkdirSync(statusPath);
    const token=manager.beginLaunch('replacement');
    assert.equal(typeof token,'string');assert.ok(token.length>0);
    assert.equal(manager.record().attempts,0);assert.equal(manager.record().attention,null);
    assert.throws(()=>manager.beginLaunch('duplicate'),/已有待核对/);
    assert.throws(()=>manager.bind(999,'wrong-token'),/不属于当前启动意图/);
    manager.bind(999,token);assert.equal(manager.report('recovering'),undefined);
    const child=manager.record().child_json;assert.ok(child);
    assert.deepEqual(JSON.parse(child),{pid:999,creationTime:'child'});
    assert.equal(manager.record().attention,null);
    assert.deepEqual(manager.prepare(evidence,session),{attempt:1,delayMs:20});
    manager.attention('等待核对');assert.equal(manager.record().attention,'等待核对');
    manager.ready();assert.equal(manager.record().attention,null);assert.equal(manager.record().attempts,1);
    assert.deepEqual(manager.prepare(evidence,session),{attempt:2,delayMs:40});
    const exhausted=manager.record();
    assert.throws(()=>manager.prepare(evidence,session),/预算上限/);
    assert.deepEqual(manager.record(),exhausted);
    manager.stop('人工停止');assert.equal(manager.record().stopped,1);assert.equal(manager.record().attention,'人工停止');
    const stopped=manager.record();
    assert.throws(()=>manager.beginLaunch('forbidden'),/主动停止/);
    assert.throws(()=>manager.prepare(evidence,session),/主动停止/);
    assert.deepEqual(manager.record(),stopped);
    if(process.platform==='win32')assert.equal(diagnostics.filter(line=>line.includes('status=stopped ')).length,2);
    for(const status of ['launching','recovering','backoff','needs_attention','ready','stopped']) {
      assert.ok(diagnostics.some(line=>line.includes(status)&&line.includes(statusPath)&&/E[A-Z]+/.test(line)),`缺少 ${status} 发布故障诊断`);
    }
    rmSync(statusPath,{recursive:true});
    assert.equal(manager.report('stopped'),undefined);
    const snapshot=JSON.parse(readFileSync(statusPath,'utf8'));
    assert.deepEqual(snapshot,{schemaVersion:1,status:'stopped',supervisor:{pid:process.pid,creationTime:'owner'},child:{pid:999,creationTime:'child'},launch:null,attempts:2,budget:2,stopped:true,reason:'人工停止',updatedAt:snapshot.updatedAt});
    assert.ok(Number.isFinite(Date.parse(snapshot.updatedAt)));
    manager.exited(999);manager.close();
    rmSync(statusPath);mkdirSync(statusPath);
    manager=new PiCrashRecovery(root,{budget:2,backoffMs:20,probe,statusPath,reset:true});
    assert.equal(manager.record().attempts,0);assert.equal(manager.record().stopped,0);
    assert.throws(()=>new PiCrashRecovery(root,{probe,backoffMs:20,statusPath}),/拒绝重复/);
    assert.ok(diagnostics.some(line=>line.includes('watching')&&line.includes(statusPath)));
  }finally{manager.close();rmSync(root,{recursive:true,force:true});}
});

test('状态发布受阻仍传播数据库、持久 JSON 和出生身份错误',()=>{
  const root=mkdtempSync(join(tmpdir(),'crash-status-errors-')),statusPath=join(root,'status.json');
  const probe={inspect(pid:number){return {exists:true,creationTime:pid===process.pid?'owner':null};}};
  const manager=new PiCrashRecovery(root,{probe,backoffMs:20,statusPath});
  const database=new DatabaseSync(join(root,'crash-recovery.db'));
  try {
    rmSync(statusPath);mkdirSync(statusPath);
    const before=manager.record();
    assert.throws(()=>manager.bind(999),/出生身份无法核对/);assert.deepEqual(manager.record(),before);
    for(const column of ['child_json','launch_json']) {
      database.prepare(`UPDATE crash_recovery SET ${column}=? WHERE id=1`).run('{invalid');
      assert.throws(()=>manager.report('watching'),SyntaxError);
      assert.equal(database.prepare(`SELECT ${column} FROM crash_recovery WHERE id=1`).get()?.[column],'{invalid');
      database.prepare(`UPDATE crash_recovery SET ${column}=NULL WHERE id=1`).run();
    }
  }finally{database.close();manager.close();rmSync(root,{recursive:true,force:true});}
  assert.throws(()=>manager.report('watching'),/database is not open/);
});

test('Windows 临时发布故障解除后立即重试补上原快照',{skip:process.platform!=='win32'},t=>{
  const root=mkdtempSync(join(tmpdir(),'crash-status-retry-')),statusPath=join(root,'status.json');
  const probe={inspect(){return {exists:true,creationTime:'owner'};}};
  const manager=new PiCrashRecovery(root,{probe,backoffMs:20,statusPath});
  const diagnostics:string[]=[];
  t.mock.method(process.stderr,'write',(chunk:unknown)=>{
    diagnostics.push(String(chunk));
    rmSync(statusPath,{recursive:true});
    return true;
  });
  try {
    rmSync(statusPath);mkdirSync(statusPath);
    const token=manager.beginLaunch('replacement');
    const snapshot=JSON.parse(readFileSync(statusPath,'utf8'));
    assert.equal(diagnostics.length,1);assert.match(diagnostics[0],/EPERM|EACCES|EBUSY/);
    assert.equal(snapshot.status,'launching');assert.equal(snapshot.launch.token,token);
    assert.equal(snapshot.launch.instanceId,'replacement');
    assert.equal(snapshot.attempts,0);assert.equal(snapshot.stopped,false);
    assert.throws(()=>manager.beginLaunch('duplicate'),/已有待核对/);
  }finally{manager.close();rmSync(root,{recursive:true,force:true});}
});

test('状态发布诊断输出失败不阻断已提交的恢复状态',t=>{
  const root=mkdtempSync(join(tmpdir(),'crash-status-log-')),statusPath=join(root,'status.json');
  const probe={inspect(){return {exists:true,creationTime:'owner'};}};
  const manager=new PiCrashRecovery(root,{probe,backoffMs:20,statusPath});
  t.mock.method(process.stderr,'write',()=>{throw Error('stderr unavailable');});
  try {
    rmSync(statusPath);mkdirSync(statusPath);
    assert.deepEqual(manager.prepare({instanceId:'original'},{sessionId:'session-1'}),{attempt:1,delayMs:20});
    assert.equal(manager.record().attempts,1);assert.equal(manager.record().attention,null);
    manager.stop('人工停止');assert.equal(manager.record().stopped,1);assert.equal(manager.record().attention,'人工停止');
    assert.throws(()=>manager.beginLaunch('forbidden'),/主动停止/);
  }finally{manager.close();rmSync(root,{recursive:true,force:true});}
});
