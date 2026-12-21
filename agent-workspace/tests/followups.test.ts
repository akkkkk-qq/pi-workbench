import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { DeliveryProtocol } from '../src/delivery-protocol.ts';
import { FollowupStore, registerFollowupTools } from '../src/followups.ts';

const NOW = Date.parse('2030-01-01T00:00:00Z');
const CHECK_AT = '2030-01-01T08:02:00+08:00'; // = 00:02Z，晚于 NOW 两分钟
const CHECK_MS = Date.parse(CHECK_AT);

test('等待事项按最新版本改期；旧请求不能覆盖改期', () => {
  const h = setup('reschedule');
  const other = new FollowupStore(h.path, h.protocol, () => NOW);
  try {
    const item = h.store.create(h.input());
    h.store.pause(item.id, { expectedVersion: 1 });
    h.store.resume(item.id, { expectedVersion: 2, nextCheckAt: CHECK_AT });
    const version = other.get(item.id)!.version;
    const nextCheckAt = '2030-01-01T00:20:00Z';
    const updated = h.store.resume(item.id, { expectedVersion: version, nextCheckAt, timezone: 'UTC' });
    assert.equal(updated.version, version + 1);
    assert.equal(updated.nextCheckMs, Date.parse(nextCheckAt));
    assert.equal(updated.timezone, 'UTC');
    assert.equal(other.get(item.id)!.nextCheckMs, Date.parse(nextCheckAt));
    assert.equal(h.store.resume(item.id, { expectedVersion: version, nextCheckAt, timezone: 'UTC' }).version, updated.version);
    assert.throws(() => h.store.resume(item.id, { expectedVersion: 2, nextCheckAt: CHECK_AT }), /已过时/);
    assert.throws(() => h.store.resume(item.id, { expectedVersion: updated.version, nextCheckAt: '2029-12-31T00:00:00Z' }), /未来/);
    assert.equal(h.store.get(item.id)!.version, updated.version);
  } finally { other.close(); h.store.close(); h.protocol.close(); rmSync(h.dir, { recursive: true, force: true }); }
});

test('恢复请求到期后及重开数据库后重试仍幂等，新恢复不允许过去时间', () => {
  const h = setup('expired-retry');
  let now = NOW;
  let store = new FollowupStore(h.path, h.protocol, () => now);
  try {
    const item = store.create(h.input());
    store.pause(item.id, { expectedVersion: 1 });
    const request = { expectedVersion: 2, nextCheckAt: CHECK_AT };
    const resumed = store.resume(item.id, request);
    now = CHECK_MS + 1;
    assert.deepEqual(store.resume(item.id, request), resumed);
    store.close();
    store = new FollowupStore(h.path, h.protocol, () => now);
    assert.deepEqual(store.resume(item.id, request), resumed);
    assert.throws(() => store.resume(item.id, { ...request, nextCheckAt: '2030-02-30T00:00:00Z' }), /日期不存在/);
    store.pause(item.id, { expectedVersion: resumed.version });
    assert.throws(() => store.resume(item.id, { expectedVersion: resumed.version + 1, nextCheckAt: CHECK_AT }), /未来/);
    assert.equal(store.get(item.id)!.state, 'paused');
  } finally { store.close(); h.store.close(); h.protocol.close(); rmSync(h.dir, { recursive: true, force: true }); }
});

function setup(tag: string) {
  const dir = mkdtempSync(join(tmpdir(), `followup-${tag}-`));
  const path = join(dir, 'state.db');
  const protocol = new DeliveryProtocol(path);
  const goal = protocol.createGoal({ title: '页面', instruction: '实现首页并发回结果', acceptance: [{ text: '页面存在' }], maxReworks: 0 });
  const store = new FollowupStore(path, protocol, () => NOW);
  const input = () => ({
    goalId: goal.id, summary: '等评审确认', waitCondition: '评审回复后检查',
    scope: '只处理素材整理，不发布', timezone: 'Asia/Shanghai', nextCheckAt: CHECK_AT,
  });
  return { dir, path, protocol, goal, store, input };
}

test('跟进事项持久化：字段完整，重启后 ID/条件/版本/时间保留', () => {
  const h = setup('persist');
  try {
    const item = h.store.create({ ...h.input(), notify: 'quiet' });
    assert.equal(item.state, 'waiting');
    assert.equal(item.version, 1);
    assert.equal(item.goalId, h.goal.id);
    assert.equal(item.nextCheckMs, CHECK_MS);
    assert.equal(item.timezone, 'Asia/Shanghai');
    assert.equal(item.notify, 'quiet');
    assert.equal(item.createdAt, NOW);
    assert.deepEqual(item.lastEvidence, { at: NOW, action: 'created' });
    // 重启：重开数据库连接，ID、条件、版本与时间保留
    h.store.close();
    h.protocol.close();
    const protocol2 = new DeliveryProtocol(h.path);
    const store2 = new FollowupStore(h.path, protocol2, () => NOW + 1000);
    try {
      const reopened = store2.get(item.id)!;
      assert.equal(reopened.state, 'waiting');
      assert.equal(reopened.version, 1);
      assert.equal(reopened.waitCondition, item.waitCondition);
      assert.equal(reopened.nextCheckMs, CHECK_MS);
      assert.equal(reopened.createdAt, NOW);
      // 同一数据库中旧交付记录仍可读取
      assert.equal(protocol2.getGoal(h.goal.id).title, '页面');
    } finally { store2.close(); protocol2.close(); }
  } finally { rmSync(h.dir, { recursive: true, force: true }); }
});

test('创建校验：空字段、未知目标、时区、时间与通知偏好', () => {
  const h = setup('guard');
  try {
    assert.throws(() => h.store.create({ ...h.input(), summary: '  ' }), /事项说明不能为空/);
    assert.throws(() => h.store.create({ ...h.input(), waitCondition: '' }), /等待条件不能为空/);
    assert.throws(() => h.store.create({ ...h.input(), scope: '' }), /委托范围不能为空/);
    assert.throws(() => h.store.create({ ...h.input(), goalId: 'missing' }), /目标不存在/);
    assert.throws(() => h.store.create({ ...h.input(), timezone: 'Mars/Olympus' }));
    assert.throws(() => h.store.create({ ...h.input(), nextCheckAt: '2030-01-01T08:02:00' }), /ISO/);
    assert.throws(() => h.store.create({ ...h.input(), nextCheckAt: '2029-01-01T00:00:00Z' }), /未来/);
    assert.throws(() => h.store.create({ ...h.input(), notify: 'loud' as never }), /通知偏好无效/);
    assert.equal(h.store.list().length, 0);
  } finally { h.store.close(); h.protocol.close(); rmSync(h.dir, { recursive: true, force: true }); }
});

test('同一项目多个事项独立暂停与结束；默认列表不含已结束', () => {
  const h = setup('multi');
  try {
    const a = h.store.create({ ...h.input(), summary: '等评审确认' });
    const b = h.store.create({ ...h.input(), summary: '等素材齐备', nextCheckAt: undefined });
    const paused = h.store.pause(a.id, { expectedVersion: 1 });
    assert.equal(paused.state, 'paused');
    const closed = h.store.closeItem(b.id, { reason: 'result', expectedVersion: 1, evidence: '素材已到齐，事项完成' });
    assert.equal(closed.state, 'closed');
    assert.equal(closed.lastEvidence?.text, '素材已到齐，事项完成');
    assert.equal(closed.lastEvidence?.by, 'result');
    const active = h.store.list({ goalId: h.goal.id });
    assert.deepEqual(active.map(i => i.id), [a.id]);
    assert.equal(h.store.list({ goalId: h.goal.id, includeClosed: true }).length, 2);
    // 重放幂等：同一请求（含同一版本）重复调用返回现状，不重复记账
    assert.equal(h.store.pause(a.id, { expectedVersion: 1 }).version, paused.version);
    assert.equal(h.store.closeItem(b.id, { reason: 'result', expectedVersion: 1 }).version, closed.version);
    assert.throws(() => h.store.pause(b.id, { expectedVersion: 2 }), /已结束/);
    assert.throws(() => h.store.amend(b.id, '再来一条'), /已结束/);
  } finally { h.store.close(); h.protocol.close(); rmSync(h.dir, { recursive: true, force: true }); }
});

test('到期清单只含到点的等待事项；暂停/结束/处理中不产生新执行', () => {
  const h = setup('due');
  try {
    const a = h.store.create(h.input());
    const b = h.store.create({ ...h.input(), summary: '暂停的' });
    const c = h.store.create({ ...h.input(), summary: '结束的' });
    h.store.pause(b.id, { expectedVersion: 1 }); h.store.closeItem(c.id, { reason: 'result', expectedVersion: 1 });
    assert.deepEqual(h.store.due(CHECK_MS - 1).map(i => i.id), []);
    assert.deepEqual(h.store.due(CHECK_MS).map(i => i.id), [a.id]);
    // 处理中的事项不因到点再次进入执行
    h.store.markReady(a.id); h.store.startProcessing(a.id, '开始整理素材');
    assert.equal(h.store.due(CHECK_MS + 3_600_000).length, 0);
    // 回到等待：本次检查时间视为已消费，未提供新时间不再到点
    const waiting = h.store.returnToWaiting(a.id);
    assert.equal(waiting.nextCheckMs, null);
    assert.equal(h.store.due(CHECK_MS + 7_200_000).length, 0);
    // 恢复：仅暂停可恢复；恢复时明确下一检查时间
    const resumed = h.store.resume(b.id, { expectedVersion: 2, nextCheckAt: '2030-01-01T10:00:00+08:00' });
    assert.equal(resumed.state, 'waiting');
    assert.deepEqual(h.store.due(Date.parse('2030-01-01T10:00:00+08:00')).map(i => i.id), [b.id]);
    assert.equal(h.store.resume(b.id, { expectedVersion: 2 }).version, resumed.version);
    assert.throws(() => h.store.resume(c.id, { expectedVersion: 2 }), /仅暂停/);
  } finally { h.store.close(); h.protocol.close(); rmSync(h.dir, { recursive: true, force: true }); }
});

test('补充要求可读且递增版本；迟到的旧版本结果不能结束新版事项', () => {
  const h = setup('version');
  try {
    const item = h.store.create(h.input());
    const amended = h.store.amend(item.id, '验收前先跑一遍移动端用例');
    assert.equal(amended.version, 2);
    assert.deepEqual(amended.notes.map(n => n.text), ['验收前先跑一遍移动端用例']);
    // 后续处理可在查询中读到补充要求
    assert.deepEqual(h.store.list({ goalId: h.goal.id })[0].notes.map(n => n.text), ['验收前先跑一遍移动端用例']);
    assert.throws(() => h.store.closeItem(item.id, { reason: 'result', expectedVersion: 1 }), /已过时/);
    const closed = h.store.closeItem(item.id, { reason: 'result', expectedVersion: 2, evidence: '按 v2 要求检查通过' });
    assert.equal(closed.state, 'closed');
    assert.equal(closed.version, 3);
    assert.equal(closed.lastEvidence?.text, '按 v2 要求检查通过');
    assert.equal(h.store.closeItem(item.id, { reason: 'result', expectedVersion: 2 }).version, 3);
  } finally { h.store.close(); h.protocol.close(); rmSync(h.dir, { recursive: true, force: true }); }
});

test('旧结果无版本或旧版本均不能结束最新版事项；人工关闭为独立显式操作（双连接）', () => {
  const h = setup('close-guard');
  const second = new FollowupStore(h.path, h.protocol, () => NOW);
  try {
    const item = h.store.create(h.input());                 // A 连接读取：v1
    second.amend(item.id, '补充：先跑移动端用例');            // B 连接修改 → v2
    // A 的旧结果无版本：拒绝
    assert.throws(() => second.closeItem(item.id, { reason: 'result' }), /必须携带/);
    // A 的旧结果携带旧版本：拒绝，事项保持现状
    assert.throws(() => second.closeItem(item.id, { reason: 'result', expectedVersion: 1 }), /已过时/);
    assert.equal(second.get(item.id)!.state, 'waiting');
    assert.equal(second.get(item.id)!.version, 2);
    // 用户明确要求关闭：显式人工关闭，证据记为 by=human
    const human = h.store.closeItem(item.id, { reason: 'human', evidence: '用户明确要求关闭' });
    assert.equal(human.state, 'closed');
    assert.equal(human.lastEvidence?.by, 'human');
    assert.equal(human.lastEvidence?.text, '用户明确要求关闭');
  } finally { second.close(); h.store.close(); h.protocol.close(); rmSync(h.dir, { recursive: true, force: true }); }
});

test('恢复请求重放：旧恢复不能撤销新暂停；相同请求幂等；不同参数不被吞掉；重启后仍有效', () => {
  const h = setup('replay');
  const other = new FollowupStore(h.path, h.protocol, () => NOW);
  try {
    const item = h.store.create(h.input());                                                        // v1 waiting
    h.store.pause(item.id, { expectedVersion: 1 });                                                // v2 paused
    h.store.resume(item.id, { expectedVersion: 2, nextCheckAt: '2030-01-01T10:00:00+08:00' });     // v3 waiting 10:00
    other.pause(item.id, { expectedVersion: 3 });                                                  // v4 paused（另一连接的更新暂停）
    // 重放第一次恢复（旧请求）：拒绝，不得撤销 v4 的暂停
    assert.throws(() => h.store.resume(item.id, { expectedVersion: 2, nextCheckAt: '2030-01-01T10:00:00+08:00' }), /已过时/);
    assert.equal(h.store.get(item.id)!.state, 'paused');
    assert.equal(h.store.get(item.id)!.version, 4);
    // 同一请求重试幂等（自身生效之后）
    h.store.resume(item.id, { expectedVersion: 4, nextCheckAt: '2030-01-01T11:00:00+08:00' });     // v5 waiting 11:00
    const replay = h.store.resume(item.id, { expectedVersion: 4, nextCheckAt: '2030-01-01T11:00:00+08:00' });
    assert.equal(replay.version, 5);
    assert.equal(replay.nextCheckMs, Date.parse('2030-01-01T11:00:00+08:00'));
    // 重放携带不同检查时间：明确报错，不能成功却静默忽略新参数
    assert.throws(() => h.store.resume(item.id, { expectedVersion: 4, nextCheckAt: '2030-01-01T12:00:00+08:00' }), /已处理|重新提交/);
    assert.equal(h.store.get(item.id)!.nextCheckMs, Date.parse('2030-01-01T11:00:00+08:00'));
    // 重启后约束仍有效
    h.store.close(); h.protocol.close();
    const protocol2 = new DeliveryProtocol(h.path);
    const store2 = new FollowupStore(h.path, protocol2, () => NOW);
    try {
      assert.equal(store2.resume(item.id, { expectedVersion: 4, nextCheckAt: '2030-01-01T11:00:00+08:00' }).version, 5);
      assert.throws(() => store2.resume(item.id, { expectedVersion: 2, nextCheckAt: '2030-01-01T10:00:00+08:00' }), /已过时/);
    } finally { store2.close(); protocol2.close(); }
  } finally {
    try { other.close(); } catch { /* 已关闭 */ }
    try { h.store.close(); } catch { /* 已在重启模拟中关闭 */ }
    try { h.protocol.close(); } catch { /* 已关闭 */ }
    rmSync(h.dir, { recursive: true, force: true });
  }
});

test('非法日历日期被拒绝（含闰年与越界分量），正常带偏移时间通过', () => {
  const h = setup('dates');
  try {
    assert.throws(() => h.store.create({ ...h.input(), nextCheckAt: '2030-02-30T08:00:00+08:00' }), /日期不存在/);
    assert.throws(() => h.store.create({ ...h.input(), nextCheckAt: '2030-02-29T08:00:00+08:00' }), /日期不存在/);   // 2030 非闰年
    assert.throws(() => h.store.create({ ...h.input(), nextCheckAt: '2030-04-31T08:00:00+08:00' }), /日期不存在/);
    assert.throws(() => h.store.create({ ...h.input(), nextCheckAt: '2030-06-15T24:00:00+08:00' }), /时间分量无效/);
    assert.throws(() => h.store.create({ ...h.input(), nextCheckAt: '2030-06-15T08:00:00+25:00' }), /时区偏移无效/);
    const leap = h.store.create({ ...h.input(), nextCheckAt: '2032-02-29T08:00:00+08:00' });   // 2032 闰年
    assert.equal(leap.nextCheckMs, Date.parse('2032-02-29T08:00:00+08:00'));
    // 恢复路径同样拒绝非法日期，且不得改动事项
    h.store.pause(leap.id, { expectedVersion: 1 });
    assert.throws(() => h.store.resume(leap.id, { expectedVersion: 2, nextCheckAt: '2030-02-30T08:00:00+08:00' }), /日期不存在/);
    assert.equal(h.store.get(leap.id)!.state, 'paused');
    assert.equal(h.store.get(leap.id)!.version, 2);
  } finally { h.store.close(); h.protocol.close(); rmSync(h.dir, { recursive: true, force: true }); }
});

test('状态转换表：ready/processing 严格转换且重复请求幂等', () => {
  const h = setup('flow');
  try {
    const item = h.store.create(h.input());
    assert.throws(() => h.store.startProcessing(item.id), /仅可处理/);
    const ready = h.store.markReady(item.id);
    assert.equal(ready.state, 'ready');
    assert.equal(h.store.markReady(item.id).version, ready.version);
    assert.throws(() => h.store.returnToWaiting(item.id), /仅处理中/);
    const processing = h.store.startProcessing(item.id, '执行中');
    assert.equal(processing.state, 'processing');
    assert.equal(processing.lastEvidence?.text, '执行中');
    assert.equal(h.store.startProcessing(item.id).version, processing.version);
    const back = h.store.returnToWaiting(item.id, { nextCheckAt: '2030-01-01T09:00:00+08:00' });
    assert.equal(back.state, 'waiting');
    assert.equal(back.nextCheckMs, Date.parse('2030-01-01T09:00:00+08:00'));
    assert.equal(h.store.returnToWaiting(item.id).version, back.version);
    const closed = h.store.closeItem(item.id, { reason: 'result', expectedVersion: 4, evidence: '完成' });
    assert.equal(closed.state, 'closed');
    assert.throws(() => h.store.markReady(item.id), /仅等待中/);
  } finally { h.store.close(); h.protocol.close(); rmSync(h.dir, { recursive: true, force: true }); }
});

test('数据库升级兼容：先有交付记录与安排后接入跟进表，旧记录仍可读取', () => {
  const dir = mkdtempSync(join(tmpdir(), 'followup-compat-'));
  const path = join(dir, 'state.db');
  const protocol = new DeliveryProtocol(path);
  try {
    const goal = protocol.createGoal({ title: '旧目标', instruction: '历史任务', acceptance: [{ text: '页面存在' }], maxReworks: 0 });
    const schedule = protocol.scheduleGoal({
      title: '旧安排', instruction: '稍后执行', acceptance: [{ text: '报告存在' }],
      dueAt: '2030-01-02T08:00:00+08:00', timezone: 'Asia/Shanghai', workspace: dir,
      latePolicy: 'skip', notification: 'failure_only',
    }, NOW);
    const store = new FollowupStore(path, protocol, () => NOW);
    const item = store.create({ goalId: goal.id, summary: '等旧安排产出', waitCondition: '安排执行后检查', scope: '仅检查报告', timezone: 'Asia/Shanghai' });
    assert.equal(protocol.getGoal(goal.id).title, '旧目标');
    assert.equal(protocol.scheduleForGoal(schedule.goal_id)?.state, 'pending');
    assert.equal(store.get(item.id)?.state, 'waiting');
    store.close();
    const p2 = new DeliveryProtocol(path);
    assert.equal(p2.getGoal(goal.id).title, '旧目标');
    p2.close();
  } finally { protocol.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('工具层：创建/查询/补充/暂停/恢复/结束按自然语言入口驱动，查询带目标证据', async () => {
  const h = setup('tools');
  try {
    const tools = new Map<string, any>();
    registerFollowupTools({ registerTool(t: any) { tools.set(t.name, t); } } as unknown as ExtensionAPI, h.store);
    for (const name of ['followup_create', 'followup_list', 'followup_amend', 'followup_pause', 'followup_resume', 'followup_close']) {
      assert.ok(tools.get(name), `${name} 已注册`);
    }
    const created = JSON.parse((await tools.get('followup_create').execute('c', {
      goal_id: h.goal.id, summary: '等评审', wait_condition: '评审回复', scope: '只整理素材',
      timezone: 'Asia/Shanghai', next_check_at: CHECK_AT,
    })).content[0].text);
    assert.equal(created.state_label, '等待');
    assert.equal(created.next_check_utc, new Date(CHECK_MS).toISOString());
    // 查询“这个项目还在等什么”：返回持久化事项与当前任务证据
    const listed = JSON.parse((await tools.get('followup_list').execute('l', { goal_id: h.goal.id })).content[0].text);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].goal.title, '页面');
    assert.equal(listed[0].goal.status, 'planning');
    const amended = JSON.parse((await tools.get('followup_amend').execute('a', { id: created.id, note: '补充：先跑移动端' })).content[0].text);
    assert.equal(amended.version, 2);
    const paused = JSON.parse((await tools.get('followup_pause').execute('p', { id: created.id, expected_version: 2 })).content[0].text);
    assert.equal(paused.state_label, '暂停');
    const resumed = JSON.parse((await tools.get('followup_resume').execute('r', { id: created.id, expected_version: 3, next_check_at: '2030-01-01T11:00:00+08:00' })).content[0].text);
    assert.equal(resumed.state_label, '等待');
    // 旧结果无版本经工具路径同样被拒绝；携带旧版本也被拒绝
    await assert.rejects(async () => tools.get('followup_close').execute('late', { id: created.id, closed_by: 'result', evidence: '旧结果' }), /必须携带/);
    assert.throws(() => h.store.closeItem(created.id, { reason: 'result', expectedVersion: 1 }), /已过时/);
    const closed = JSON.parse((await tools.get('followup_close').execute('x', { id: created.id, closed_by: 'result', expected_version: resumed.version, evidence: '评审通过' })).content[0].text);
    assert.equal(closed.state_label, '已结束');
    const after = JSON.parse((await tools.get('followup_list').execute('l2', { goal_id: h.goal.id, include_closed: true })).content[0].text);
    assert.equal(after.length, 1);
    assert.equal(after[0].state_label, '已结束');
  } finally { h.store.close(); h.protocol.close(); rmSync(h.dir, { recursive: true, force: true }); }
});
