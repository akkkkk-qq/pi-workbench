import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,existsSync,readFileSync,writeFileSync,rmSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {DeliveryProtocol} from '../src/delivery-protocol.ts';
import {GoalOrchestrator} from '../src/goal-orchestrator.ts';
import {EvidenceRunner} from '../src/evidence-runner.ts';
import {HerdrClient} from '../src/herdr.ts';
import {GoalMonitor} from '../src/goal-monitor.ts';
import {GoalEvents} from '../src/goal-events.ts';

async function until(predicate:()=>boolean,message:string,timeout=15000){
  const deadline=Date.now()+timeout;
  while(!predicate()){assert.ok(Date.now()<deadline,message);await new Promise(resolve=>setTimeout(resolve,25));}
}
function fixture(){
  const root=mkdtempSync(join(tmpdir(),'capacity-workers-')),path=join(root,'db'),runs=join(root,'runs');
  const protocol=new DeliveryProtocol(path),events=new GoalEvents(path);
  const runner=new EvidenceRunner({file:process.execPath,args:[fileURLToPath(new URL('./fixtures/gated-finite-worker.mjs',import.meta.url))]});
  const orchestrator=new GoalOrchestrator(protocol,new HerdrClient(),root,runs,runner);
  const monitor=new GoalMonitor(protocol,orchestrator,events,async()=>{},async()=>({fixture:true}));
  const create=(name:string,main=true)=>{const workspace=join(root,name);mkdirSync(workspace);const goal=protocol.createGoal({title:name,instruction:'build',acceptance:[{text:'page exists'}],reviewStrategy:main?'main-pi-review':undefined});return {goal,workspace};};
  const stop=async()=>{
    for(const goal of protocol.recentGoals())if(goal.activeRunId&&['running','verifying','needs_reconciliation','cancelling'].includes(goal.status))orchestrator.cancel(goal.id);
    for(const goal of protocol.recentGoals())if(goal.activeRunId&&protocol.getGoal(goal.id).status==='cancelling'){
      await until(()=>existsSync(join(runs,goal.id,goal.activeRunId!,'coder','result.json'))&&!protocol.executionOwned(goal.id),'自有 worker 未退出');
      await orchestrator.recover(goal.id);
    }
    await monitor.stop();events.close();protocol.close();rmSync(root,{recursive:true,force:true});
  };
  return {root,path,runs,protocol,orchestrator,monitor,create,stop};
}
test('真实 Windows 有限 worker 同时存活，第三项排队，退出后重建monitor仅启动一次',async()=>{
  const s=fixture();let other:DeliveryProtocol|undefined;let restarted:GoalMonitor|undefined;
  try{
    const jobs=['A','B','C'].map(name=>s.create(name));
    await Promise.all(jobs.map(({goal,workspace})=>s.orchestrator.dispatch(goal.id,30000,workspace)));
    // 文件先创建后写入：只等 existsSync 会在全量并行时读到空内容，等可解析的握手记录。
    const handshake=(j:typeof jobs[number])=>{try{const value:unknown=JSON.parse(readFileSync(join(j.workspace,'fixture-coder-ready.json'),'utf8'));return typeof value==='object'&&value!==null&&'pid' in value;}catch{return false;}};
    await until(()=>jobs.slice(0,2).every(handshake),'并发 worker 未完成身份握手');
    const pids=jobs.slice(0,2).map(j=>{const value:unknown=JSON.parse(readFileSync(join(j.workspace,'fixture-coder-ready.json'),'utf8'));assert.ok(typeof value==='object'&&value!==null&&'pid' in value&&typeof value.pid==='number');process.kill(value.pid,0);return value.pid;});
    assert.notEqual(pids[0],pids[1]);
    const waiting=jobs[2]!;assert.equal(s.protocol.getGoal(waiting.goal.id).status,'planning');assert.equal(s.protocol.getGoal(waiting.goal.id).activeRunId,null);assert.equal(existsSync(join(waiting.workspace,'fixture-coder-ready.json')),false);
    writeFileSync(join(jobs[0]!.workspace,'fixture-coder-release'),'release');
    await until(()=>s.protocol.getGoal(jobs[0]!.goal.id).status==='executed','首 worker 未产生真实成功退出收据');
    await until(()=>!s.protocol.executionOwned(jobs[0]!.goal.id),'首 worker 租约未释放');
    other=new DeliveryProtocol(s.path);
    const events=new GoalEvents(s.path);
    restarted=new GoalMonitor(other,s.orchestrator,events,async()=>{},async()=>({fixture:true}));
    try{
      await restarted.tick();await until(()=>existsSync(join(waiting.workspace,'fixture-coder-ready.json')),'排队 worker 未接续');
      const runId=other.getGoal(waiting.goal.id).activeRunId;assert.ok(runId);
      await restarted.tick();assert.equal(other.getGoal(waiting.goal.id).activeRunId,runId);assert.equal(other.queuedExecutions().length,0);
      assert.equal(other.executionCapacity().active,2);
    }finally{await restarted.stop();events.close();}
  }finally{await restarted?.stop();other?.close();await s.stop();}
});
