import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DeliveryProtocol } from '../src/delivery-protocol.ts';
import { GoalScheduler } from '../src/scheduler.ts';
import { GoalOrchestrator } from '../src/goal-orchestrator.ts';
import { EvidenceRunner } from '../src/evidence-runner.ts';
import { HerdrClient } from '../src/herdr.ts';

const now = Date.parse('2030-01-01T00:00:00Z');
function input(workspace: string) {
  return {title:'Scheduled check',instruction:'Create checked page and report',acceptance:[{text:'page exists'}],
    dueAt:'2030-01-01T08:02:00+08:00',timezone:'Asia/Shanghai',workspace,
    latePolicy:'run_once' as const,notification:'failure_only' as const};
}

test('schedule persists; early scan, cancellation, and overdue skip never launch', () => {
  const root=mkdtempSync(join(tmpdir(),'schedule-state-'));
  const path=join(root,'state.db');
  let p=new DeliveryProtocol(path);
  const cancelled=p.scheduleGoal(input(root),now);
  const skipped=p.scheduleGoal({...input(root),latePolicy:'skip',graceMs:1000},now);
  assert.equal(p.dueSchedules(now).length,0);
  p.close(); p=new DeliveryProtocol(path);
  assert.equal(p.schedules().length,2);
  p.cancelSchedule(cancelled.id);
  assert.equal(p.dueSchedules(now+200000).length,0);
  assert.equal(p.scheduleForGoal(skipped.goal_id)?.state,'skipped');
  assert.equal(p.getGoal(cancelled.goal_id).status,'cancelled');
  assert.equal(p.getGoal(skipped.goal_id).activeRunId,null);
  p.close();
});

test('定时派发崩溃后只恢复一个 Coder run，等待主 Agent 验收', async () => {
  const root=mkdtempSync(join(tmpdir(),'schedule-run-'));
  const path=join(root,'state.db');
  let p=new DeliveryProtocol(path);
  const s=p.scheduleGoal(input(join(root,'project')),now);
  p.dueSchedules(now+120001); // simulate crash after durable dispatch, before execute
  p.close(); p=new DeliveryProtocol(path);
  const peer=new DeliveryProtocol(path);
  const runner=new EvidenceRunner({file:process.execPath,args:[fileURLToPath(new URL('./fixtures/finite-worker.mjs',import.meta.url)),'success']});
  const a=new GoalScheduler(p,new GoalOrchestrator(p,new HerdrClient(),root,join(root,'runs'),runner));
  const b=new GoalScheduler(peer,new GoalOrchestrator(peer,new HerdrClient(),root,join(root,'runs'),runner));
  try {
    a.tick(now+120001); b.tick(now+120001); a.tick(now+120002);
    await Promise.all([a.stop(),b.stop()]);
    const goal=p.getGoal(s.goal_id);
    assert.equal(goal.status,'executed','执行完成不能代替主 Agent 实际验收');
    assert.equal(goal.reviewPolicy?.strategy,'main-pi-review');
    assert.equal(goal.delivery,null);
    assert.equal(p.dueSchedules(now+900000).length,0);
    const receipt=JSON.parse(readFileSync(join(root,'runs',goal.id,goal.activeRunId!,'coder','result.json'),'utf8'));
    assert.equal(receipt.exitCode,0);
    assert.equal(receipt.runId,goal.activeRunId);
    assert.equal(existsSync(join(root,'runs',goal.id,goal.activeRunId!,'reviewer','request.json')),false);
    const reopened=new DeliveryProtocol(path);
    let repeatedLaunches=0;
    const resumed=new GoalScheduler(reopened,{async execute(){repeatedLaunches++;throw Error('不能重复执行');}});
    try{
      resumed.tick(now+900001);resumed.tick(now+900002);await resumed.stop();
      assert.equal(repeatedLaunches,0,'重开数据库和重复扫描不能重派已执行的任务');
      assert.equal(reopened.getGoal(goal.id).activeRunId,goal.activeRunId);
      assert.equal(reopened.getGoal(goal.id).status,'executed');
    }finally{await resumed.stop();reopened.close();}
    assert.throws(()=>p.cancelSchedule(s.id),/已触发/);
  } finally { await a.stop();await b.stop();p.close();peer.close(); }
});

test('invalid dates, relative workspace and early direct execution are rejected', async () => {
  const p=new DeliveryProtocol(':memory:');
  const root=mkdtempSync(join(tmpdir(),'schedule-guard-'));
  try {
    assert.throws(()=>p.scheduleGoal({...input(root),dueAt:'2030-01-01T08:02:00'},now),/ISO/);
    assert.throws(()=>p.scheduleGoal({...input(root),workspace:'relative'},now),/绝对路径/);
    assert.throws(()=>p.scheduleGoal(input(root),now+900000),/未来/);
    const s=p.scheduleGoal(input(root),now);
    await assert.rejects(new GoalOrchestrator(p,new HerdrClient(),root,join(root,'runs')).execute(s.goal_id),/尚未触发/);
    assert.equal(p.getGoal(s.goal_id).activeRunId,null);
  } finally { p.close(); }
});

test('pre-run failure is durable and uncertain notification is not resent', async () => {
  const p=new DeliveryProtocol(':memory:');
  const root=mkdtempSync(join(tmpdir(),'schedule-error-'));
  const s=p.scheduleGoal(input(root),now);
  let attempts=0;
  const a=new GoalScheduler(p,{async execute(){throw Error('preflight unavailable');}},async()=>{attempts++;throw Error('ACK lost');});
  a.tick(now+120001);
  await a.stop();
  assert.equal(p.scheduleForGoal(s.goal_id)?.state,'attention');
  const b=new GoalScheduler(p,{async execute(){throw Error('must not execute again');}},async()=>{attempts++;throw Error('ACK lost');});
  b.tick(now+120002); b.tick(now+120003);
  await b.stop();
  assert.equal(attempts,1);
  p.close();
});
