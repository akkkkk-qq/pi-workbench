import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CoordinationAnchorStore } from '../src/coordination-anchor.ts';
import { DeliveryProtocol } from '../src/delivery-protocol.ts';

test('每轮任务快照明确区分无关联与查询失败，保留范围和补充但不复制完整目标证据',()=>{
  const dir=mkdtempSync(join(tmpdir(),'anchor-context-')),path=join(dir,'db');
  const store=new CoordinationAnchorStore(path),protocol=new DeliveryProtocol(path);
  try {
    assert.deepEqual(store.context(protocol),{anchor:null,goal:null,tasks:[]});
    const instruction='完整执行说明'.repeat(5000);
    const goal=protocol.createGoal({title:'范围内修改',instruction,acceptance:[{text:'完整验收标准'.repeat(5000)}]});
    store.set(goal.id,goal.title,'只修改已确认的页面');
    store.note('保留现有登录功能，不删除数据');
    const original=protocol.getGoal(goal.id),context=store.context(protocol);
    assert.equal(context.anchor?.goalId,goal.id);
    assert.equal(context.anchor?.scope,'只修改已确认的页面');
    assert.deepEqual(context.anchor?.notes.map(n=>n.text),['保留现有登录功能，不删除数据']);
    assert.equal(context.goal?.id,goal.id);
    assert.equal(context.goal?.status,'planning');
    assert.ok(JSON.stringify(context).length<JSON.stringify({anchor:store.current(),goal:original}).length/10,
      '实际注入路径不应每轮携带完整执行包和验收证据');
    assert.deepEqual(protocol.getGoal(goal.id),original,'精简注入不修改真实目标和标准');
    assert.throws(()=>store.context({getGoal:()=>{throw Error('任务库读取失败');}}),/任务库读取失败/,
      '不能把读取失败报告成没有任务');
  } finally {store.close();protocol.close();rmSync(dir,{recursive:true,force:true});}
});

test('只释放协议已确认投递或取消的历史关联，保留其他状态和备注',()=>{
  const dir=mkdtempSync(join(tmpdir(),'anchor-terminal-'));const store=new CoordinationAnchorStore(join(dir,'db'));
  try{
    store.set('g1','旧任务','scope');store.note('历史备注');
    for(const status of ['planning','running','executed','verifying','accepted','blocked','needs_reconciliation','cancelling','abandoned']){
      assert.equal(store.releaseResolved({getGoal:()=>({status,delivery:{messageId:1}})}),false);assert.equal(store.current()?.goalId,'g1');
    }
    assert.equal(store.releaseResolved({getGoal:()=>({status:'delivered',delivery:null})}),false);
    assert.throws(()=>store.releaseResolved({getGoal:()=>{throw Error('任务库不可读');}}),/任务库不可读/);
    assert.equal(store.current()?.goalId,'g1');
    assert.equal(store.releaseResolved({getGoal:()=>({status:'delivered',delivery:{messageId:1}})}),true);
    assert.equal(store.current(),undefined);
    assert.match(String(store.db.prepare('SELECT notes_json FROM coordination_anchor').get()!.notes_json),/历史备注/);
    assert.equal(store.set('g2','新任务','new').goalId,'g2');
    assert.equal(store.releaseResolved({getGoal:()=>({status:'cancelled',delivery:null})}),true);
    assert.equal(store.releaseResolved({getGoal:()=>{throw Error('没有关联时不该查询目标');}}),false);
  }finally{store.close();rmSync(dir,{recursive:true,force:true});}
});

test('取消中跨连接仍占协调关联，确认取消后新连接结束关联而不改目标和历史备注',()=>{
  const dir=mkdtempSync(join(tmpdir(),'anchor-cancel-')),path=join(dir,'db');
  const store=new CoordinationAnchorStore(path),protocol=new DeliveryProtocol(path);
  let reopened:CoordinationAnchorStore|undefined;
  try{
    const goal=protocol.createGoal({title:'旧目标',instruction:'只读',acceptance:[{text:'标题正确'}]});
    store.set(goal.id,goal.title,'旧范围');store.note('应保留的备注');
    protocol.startRun(goal.id,'pi-runner',dir);
    protocol.requestCancellation(goal.id);
    reopened=new CoordinationAnchorStore(path);
    assert.equal(reopened.releaseResolved(protocol),false);
    assert.equal(reopened.current()?.goalId,goal.id);
    const run=protocol.getGoal(goal.id).activeRunId!;
    protocol.confirmCancellation(goal.id,run);
    const before=protocol.getGoal(goal.id);
    assert.equal(reopened.releaseResolved(protocol),true);
    assert.equal(store.current(),undefined);
    assert.deepEqual(protocol.getGoal(goal.id),before,'只结束关联，不将取消改成验收或交付成功');
    const history=store.db.prepare('SELECT state,reason,notes_json FROM coordination_anchor WHERE goal_id=?').get(goal.id)!;
    assert.equal(history.state,'cleared');assert.match(String(history.reason),/cancelled/);
    assert.match(String(history.notes_json),/应保留的备注/);
  }finally{reopened?.close();store.close();protocol.close();rmSync(dir,{recursive:true,force:true});}
});

test('多个任务跨连接保留独立备注和焦点，模糊修改拒绝执行', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-anchor-'));
  const path = join(dir, 'test.db');
  const first = new CoordinationAnchorStore(path);
  const second = new CoordinationAnchorStore(path);
  try {
    const anchor = first.set('g1', '页面', '实现首页');
    assert.equal(second.set('g1', '页面', '实现首页').id, anchor.id);
    second.set('g2', '其他', '改登录');
    assert.throws(()=>first.note('含糊补充'),/多个活动任务/);
    assert.throws(()=>first.clear('含糊结束'),/多个活动任务/);
    first.note('不要修改登录','g1');
    second.note('保留现有配色','g1');
    assert.deepEqual(first.get('g1')?.notes.map(n => n.text), ['不要修改登录', '保留现有配色']);
    assert.equal(first.current()?.goalId,'g2');
    assert.throws(() => first.clear(''), /原因/);
    assert.throws(() => first.note(''), /不能为空/);
    second.clear('已明确搁置；本操作不取消 worker','g1');
    assert.equal(first.get('g1'), undefined);
    first.set('g2', '其他', '改登录');
  } finally { first.close(); second.close(); }
  const reopened = new CoordinationAnchorStore(path);
  try { assert.equal(reopened.current()?.goalId, 'g2'); }
  finally { reopened.close(); rmSync(dir, { recursive: true, force: true }); }
});
