import test from 'node:test';
import assert from 'node:assert/strict';
import type {EgoBinding} from '../src/ego-task-registry.mjs';
import type {RelayEvent} from '../src/relay-inbox.ts';
import {EGO_RETURN_PREFIX,egoReturnSubject,egoReturnToken,egoReturnValid,renderEgoReturn} from '../src/ego-return.ts';

const now=1_764_000_000_000;
function binding(overrides:Partial<EgoBinding>={}):EgoBinding {
  return {task_id:'goal-1',run_id:'session',owner_session_id:'session',source_json:'{"kind":"main"}',token:'token-1',
    state:'bound',space_id:'7',space_name:'work-pi-test',terminal_reason:null,cleanup_state:'none',cleanup_receipt_json:null,
    observed_ownership:'agent',ownership_observed_at:'2026-11-26T00:00:00.000Z',return_event_at:'2026-11-26T00:00:10.000Z',
    return_event_id:'event-1',handoff_at:null,created_at:'2026-11-26T00:00:00.000Z',updated_at:'2026-11-26T00:00:10.000Z',...overrides};
}
function event(overrides:Partial<RelayEvent>={}):RelayEvent {
  return {id:'event-1',kind:'result',subject:'ego-return:token-1',runId:'session',revision:'2026-11-26T00:00:10.000Z',
    state:'pending',attempts:0,recoveryCount:0,createdAt:now,updatedAt:now,...overrides};
}
test('ego 接回 subject 可往返并拒绝空 token',()=>{
  assert.equal(egoReturnSubject('token-1'),`${EGO_RETURN_PREFIX}token-1`);
  assert.equal(egoReturnToken(egoReturnSubject('token-1')),'token-1');
  assert.equal(egoReturnToken('goal-1'),undefined);
  assert.throws(()=>egoReturnSubject(' '),/token/);
});
test('ego 接回只在原主会话、原事件且 ownership 仍为 agent 时有效',()=>{
  assert.equal(egoReturnValid(event(),binding(),'session'),true);
  // enqueue 与 markReturnRaised 之间允许按同一 revision 注入，避免短暂竞态误判过期。
  assert.equal(egoReturnValid(event(),binding({return_event_id:null}),'session'),true);
  assert.equal(egoReturnValid(event(),binding({observed_ownership:'user'}),'session'),false);
  assert.equal(egoReturnValid(event(),binding({owner_session_id:'other'}),'other'),false);
  assert.equal(egoReturnValid(event(),binding({owner_session_id:'other'}),'session'),false);
  assert.equal(egoReturnValid(event({runId:'other'}),binding(),'session'),false);
  assert.equal(egoReturnValid(event({revision:'old'}),binding(),'session'),false);
  assert.equal(egoReturnValid(event(),binding({terminal_reason:'main_task_ended'}),'session'),false);
  assert.equal(egoReturnValid(event(),binding({cleanup_state:'done'}),'session'),false);
  assert.equal(egoReturnValid(event(),binding({state:'needs_reconciliation'}),'session'),false);
  assert.equal(egoReturnValid(event(),binding({source_json:'{"kind":"goal"}'}),'session'),false);
  assert.equal(egoReturnValid(event(),undefined,'session'),false);
});
test('ego 接回渲染保留核对与不自动接管的边界',()=>{
  const text=renderEgoReturn(event(),binding());
  assert.match(text,/listTaskSpaces/);
  assert.match(text,/ownership=agent/);
  assert.match(text,/不是任务成功/);
  assert.match(text,/不等于用户授权/);
  assert.match(text,/不 claim\/takeover/);
  assert.match(text,/task_event_finish/);
  assert.match(text,/正式目标/);
  assert.match(renderEgoReturn(event({recoveryCount:1}),binding()),/再次接回/);
  assert.match(renderEgoReturn(event(),undefined),/登记已不存在/);
});
