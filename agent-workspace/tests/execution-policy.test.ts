import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {DeliveryProtocol,ExecutionCapacityWait} from '../src/delivery-protocol.ts';
import {readExecutionLimit, readExecutionPolicy} from '../src/execution-policy.ts';

function child(database:string,goalId:string,workspace:string):Promise<string>{
  return new Promise((resolve,reject)=>{
    const proc=spawn(process.execPath,['--import','tsx',fileURLToPath(new URL('./fixtures/capacity-admission.ts',import.meta.url)),database,goalId,workspace],{windowsHide:true});
    let output='',error='';proc.stdout.on('data',data=>output+=String(data));proc.stderr.on('data',data=>error+=String(data));
    proc.on('error',reject);proc.on('exit',code=>code===0?resolve(output):reject(Error(error)));
  });
}
for(const limit of [1,3])test(`限制 ${limit} 跨独立进程竞争不超发，重开连接保持设置`,async()=>{
  const root=mkdtempSync(join(tmpdir(),'capacity-policy-')),path=join(root,'db');
  const protocol=new DeliveryProtocol(path);
  try{
    protocol.setExecutionLimit({maxConcurrent:limit});
    const other=new DeliveryProtocol(path);
    try{
      assert.equal(other.executionCapacity().limit,limit);
      const goals=Array.from({length:5},(_,i)=>protocol.createGoal({title:String(i),instruction:'fixture',acceptance:[{text:'done'}]}));
      const results=await Promise.all(goals.map((goal,i)=>child(path,goal.id,join(root,String(i)))));
      assert.equal(results.filter(x=>x==='started').length,limit);assert.equal(other.executionCapacity().active,limit);
      other.setExecutionLimit({maxConcurrent:1});
      assert.equal(protocol.executionCapacity().active,limit,'降限保留已有 run');
      for(const goal of goals.filter(g=>protocol.getGoal(g.id).status==='running'))protocol.requestCancellation(goal.id);
      const waiting=goals.find(g=>protocol.getGoal(g.id).status==='planning')!;
      assert.throws(()=>protocol.startRun(waiting.id,'fixture',join(root,'new')),ExecutionCapacityWait);
      assert.equal(protocol.executionCapacity().active,limit,'取消未确认仍占位');
      for(const goal of goals.filter(g=>protocol.getGoal(g.id).status==='cancelling'))protocol.confirmCancellation(goal.id,protocol.getGoal(goal.id).activeRunId!);
      protocol.startRun(waiting.id,'fixture',join(root,'new'));
      assert.equal(other.executionCapacity().active,1);
      for(const invalid of [0,17,1.2,NaN,Infinity])assert.throws(()=>protocol.setExecutionLimit({maxConcurrent:invalid}),/1 至 16/);
      assert.equal(other.executionCapacity().limit,1);
    }finally{other.close();}
  }finally{protocol.close();rmSync(root,{recursive:true,force:true});}
});
test('Node 配置边界只接收缺省或 1 至 16 整数，不泄露配置内容',()=>{
  const root=mkdtempSync(join(tmpdir(),'execution-config-')),path=join(root,'workbench.json');
  try{
    for(const [config,expected] of [[{},2],[{execution:{maxConcurrent:1}},1],[{execution:{maxConcurrent:16}},16]] satisfies Array<[unknown,number]>){writeFileSync(path,JSON.stringify(config));assert.equal(readExecutionLimit(path),expected);}
    for(const literal of ['1.0','1e0']){writeFileSync(path,`{"execution":{"maxConcurrent":${literal}}}`);assert.equal(readExecutionLimit(path),1);}
    for(const execution of [null,[],{},1,{maxConcurrent:0},{maxConcurrent:17},{maxConcurrent:1.5},{maxConcurrent:'2'},{maxConcurrent:2,unknown:3}]){
      writeFileSync(path,JSON.stringify({execution}));assert.throws(()=>readExecutionLimit(path),/1 至 16/);
    }
  }finally{rmSync(root,{recursive:true,force:true});}
});


test('dispatch_mode 默认 finite，显式 herdr-direct 持久化且旧行按 finite 读取',()=>{
  const root=mkdtempSync(join(tmpdir(),'dispatch-mode-')),path=join(root,'db');
  const protocol=new DeliveryProtocol(path);
  try{
    const legacy=protocol.createGoal({title:'legacy',instruction:'fixture',acceptance:[{text:'done'}]});
    assert.equal(legacy.dispatchMode,'finite');
    const direct=protocol.createGoal({title:'direct',instruction:'fixture',acceptance:[{text:'done'}],dispatchMode:'herdr-direct'});
    assert.equal(protocol.getGoal(direct.id).dispatchMode,'herdr-direct');
    assert.equal(protocol.getGoal(legacy.id).dispatchMode,'finite');
  }finally{protocol.close();rmSync(root,{recursive:true,force:true});}
});
test('defaultDispatchMode 配置边界只接受 finite 或 herdr-direct',()=>{
  const root=mkdtempSync(join(tmpdir(),'dispatch-policy-')),path=join(root,'workbench.json');
  try{
    for(const [mode,expected] of [['finite','finite'],['herdr-direct','herdr-direct']] as const){
      writeFileSync(path,JSON.stringify({execution:{maxConcurrent:2,defaultDispatchMode:mode}}));
      assert.deepEqual(readExecutionPolicy(path),{maxConcurrent:2,defaultDispatchMode:expected});
      assert.equal(readExecutionLimit(path),2);
    }
    writeFileSync(path,JSON.stringify({execution:{maxConcurrent:2,defaultDispatchMode:'unknown'}}));
    assert.throws(()=>readExecutionPolicy(path),/defaultDispatchMode/);
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('两个独立进程同时升级旧补充表，不产生重复列错误或丢旧回复',async()=>{
  const root=mkdtempSync(join(tmpdir(),'requirements-migration-')),path=join(root,'db');
  const protocol=new DeliveryProtocol(path);
  const goals=Array.from({length:2},(_,i)=>protocol.createGoal({title:String(i),instruction:'fixture',acceptance:[{text:'done'}]}));
  protocol.close();
  const legacy=new DatabaseSync(path);
  legacy.exec("DROP TABLE background_information_answers; CREATE TABLE background_information_answers(answer_key TEXT PRIMARY KEY,goal_id TEXT NOT NULL,note TEXT NOT NULL); INSERT INTO background_information_answers VALUES('old','historic','原字段回复');");legacy.close();
  try{
    assert.deepEqual(await Promise.all(goals.map((goal,i)=>child(path,goal.id,join(root,String(i))))),['started','started']);
    const upgraded=new DatabaseSync(path);
    try{
      assert.equal(upgraded.prepare('SELECT note FROM background_information_answers WHERE answer_key=?').get('old')!.note,'原字段回复');
      assert.equal(upgraded.prepare('PRAGMA table_info(background_information_answers)').all().length,6);
    }finally{upgraded.close();}
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('未知执行和未确认取消保留容量，尚有空位也拒绝父子目录并行',()=>{
  const root=mkdtempSync(join(tmpdir(),'capacity-uncertainty-')),protocol=new DeliveryProtocol(join(root,'db'));
  const create=(title:string)=>protocol.createGoal({title,instruction:'fixture',acceptance:[{text:'done'}]});
  try{
    protocol.setExecutionLimit({maxConcurrent:3});
    const raw=new DatabaseSync(join(root,'db'));
    try{
      for(const invalid of [0,17,1.5,'invalid'])assert.throws(()=>raw.prepare('UPDATE delivery_execution_policy SET max_concurrent=? WHERE id=1').run(invalid),/CHECK constraint/);
      assert.throws(()=>raw.prepare('INSERT INTO delivery_execution_policy(id,max_concurrent) VALUES(2,2)').run(),/CHECK constraint/);
    }finally{raw.close();}
    assert.equal(protocol.executionCapacity().limit,3);
    const first=create('first');protocol.startRun(first.id,'pi-runner',join(root,'first'));
    const overlap=create('overlap');assert.throws(()=>protocol.startRun(overlap.id,'pi-runner',join(root,'first','child')),/目录仍由另一运行占用/);
    const second=create('second');protocol.startRun(second.id,'pi-runner',join(root,'second'));
    protocol.recordRunIssue(first.id,protocol.getGoal(first.id).activeRunId!,'fixture unknown stop');
    protocol.requestCancellation(second.id);
    assert.equal(protocol.executionCapacity().active,2);
    const third=create('third');protocol.startRun(third.id,'pi-runner',join(root,'third'));
    const waiting=create('waiting');assert.throws(()=>protocol.startRun(waiting.id,'pi-runner',join(root,'waiting')),ExecutionCapacityWait);
    assert.equal(protocol.getGoal(first.id).status,'needs_reconciliation');assert.equal(protocol.getGoal(second.id).status,'cancelling');
    protocol.confirmCancellation(second.id,protocol.getGoal(second.id).activeRunId!);
    protocol.startRun(waiting.id,'pi-runner',join(root,'waiting'));assert.equal(protocol.executionCapacity().active,3);
  }finally{protocol.close();rmSync(root,{recursive:true,force:true});}
});
