import { test } from 'node:test';
import assert from 'node:assert/strict';
import { collectStatus, formatStatus, formatUserTime, MAX_PER_SECTION, type GoalView, type StatusSources } from '../src/status.ts';

const NOW = Date.parse('2026-09-19T05:50:00.000Z'); // 2026-09-19 13:50 +08:00

function goal(over: Partial<GoalView> = {}): GoalView {
  return { ...baseGoal(), ...over };
}
function baseGoal(): GoalView {
  return { id: 'g1', title: '自检脚本', status: 'verifying', activeRunId: '27f6ac13aaa',
    reworkCount: 0, maxReworks: 2, deliveryFileName: null,
    verification: null, delivery: null,
    createdAt: '2026-09-19 05:20:00', updatedAt: '2026-09-19 05:45:00' };
}

function sources(overrides: Partial<StatusSources> = {}): StatusSources {
  return {
    agents: async () => [{ name: 'pi', state: 'working', paneId: 'wM:p1' }, { name: 'pi', state: 'idle', paneId: 'wM:p2' }],
    goals: () => [goal()],
    tasks: () => [],
    schedules: () => [{ id: 's1', goalId: 'g1', dueMs: NOW + 3_600_000, state: 'pending', timezone: 'Asia/Shanghai' }],
    events: () => [],
    goalTitle: id => (id === 'g1' ? '自检脚本' : undefined),
    now: () => NOW,
    ...overrides,
  };
}

test('a busy workbench renders four compact sections and one agent line', async () => {
  const view = await collectStatus(sources());
  const text = formatStatus(view);
  assert.equal(view.agents.length, 2);
  assert.equal(view.active.length, 1);
  assert.match(text, /📊 任务总览 · 09\/19 13:50/);
  assert.match(text, /🤖 常驻 agent（运行观察；任务验收看下方目标）：pi\[working\]\(wM:p1\) · pi\[idle\]\(wM:p2\)/);
  assert.match(text, /🔵 正在做 · 1/);
  assert.match(text, /· 〔g1〕自检脚本 · 主 Agent 验收中 · run 27f6ac13 · 返工 0\/2/);
  assert.match(text, /⏰ 定时 · 1/);
  assert.match(text, /· 自检脚本 · 09\/19 14:50/);
  assert.match(text, /详情：\/goalstatus <目标ID前8位> · \/task <任务ID> · \/work/);
});

test('no section uses indented sub-lines: every row stands alone', async () => {
  const text = formatStatus(await collectStatus(sources({
    goals: () => [goal({ id: 'p1', title: '刚登记', status: 'planning', activeRunId: null }),
      goal({ id: 'b1', title: '卡住', status: 'blocked' })],
  })));
  assert.doesNotMatch(text, /↳/);
  assert.doesNotMatch(text, /^[ \t]+\S/m);
});

test('a registered but unstarted goal keeps its prefix id so the footer entry is usable', async () => {
  const text = formatStatus(await collectStatus(sources({
    goals: () => [goal({ id: 'de60edc2-5eb9-488d-a2de-0947ae520e27', title: '部署实验台', status: 'planning', activeRunId: null })],
  })));
  assert.match(text, /⏳ 待开始 · 1/);
  assert.match(text, /· 〔de60edc2〕部署实验台 · 登记 09\/19 13:20/);
});

test('states that need a human show the reason without a per-row command', async () => {
  const blocked = formatStatus(await collectStatus(sources({
    goals: () => [goal({ id: 'b1', title: '卡住的目标', status: 'blocked', reworkCount: 2,
      verification: { passed: false, evidence: '独立复核未通过：产物未变化\n第二行不该出现' } })],
  })));
  assert.match(blocked, /⚠️ 需处理 · 1/);
  assert.match(blocked, /· 〔b1〕卡住的目标 · 受阻（验收未通过且返工达上限）：独立复核未通过：产物未变化/);
  assert.doesNotMatch(blocked, /第二行不该出现/);
  assert.doesNotMatch(blocked, /\/terminategoal|\/recovergoal/);
});

test('a finished goal never claims delivery without a receipt, and never claims review it lacks', async () => {
  const delivered = formatStatus(await collectStatus(sources({
    goals: () => [goal({ id: 'aaaabbbb-1111-2222-3333-444455556666', title: '已投递目标', status: 'delivered',
      deliveryFileName: 'report.md', verification: { passed: true, evidence: 'ok' },
      delivery: { channel: 'telegram', messageId: '2242', fileName: 'report.md', fileSize: 596 } })],
  })));
  assert.match(delivered, /✅ 最近完成 · 1/);
  assert.match(delivered, /· 〔aaaabbbb〕已投递目标 · 验收通过 ✅ · 已送达 msgId 2242 · report\.md 596B · 时间未知/);

  const accepted = formatStatus(await collectStatus(sources({
    goals: () => [goal({ id: 'ccccdddd-1111-2222-3333-444455556666', title: '待投递', status: 'accepted',
      deliveryFileName: 'report.md', verification: { passed: true, evidence: 'ok' } })],
  })));
  assert.match(accepted, /· 〔ccccdddd〕待投递 · 验收通过 ✅ · 未送达 ⏳ · report\.md/);
  assert.doesNotMatch(accepted, /已送达 msgId/);
});

test('ordinary delegations are listed but never labelled as accepted work', async () => {
  const view = await collectStatus(sources({
    tasks: () => [
      { id: 33, title: '只读追问一次', status: 'succeeded', target: 'pi' },
      { id: 34, title: '正在跑的委派', status: 'running', target: 'reviewer' },
      { id: 35, title: '失败的委派', status: 'failed', target: 'pi' },
    ],
  }));
  const text = formatStatus(view);
  assert.equal(view.activeDelegations.length, 1);
  assert.equal(view.recentDelegations.length, 2);
  assert.match(text, /· 委派#34 正在跑的委派 · 执行中（未验收） · reviewer/);
  assert.match(text, /📨 最近委派（未验收）· 2/);
  assert.match(text, /· #33 只读追问一次 · 等待已返回 · 未验收/);
  assert.match(text, /· #35 失败的委派 · 执行失败（非验收结论）/);
  assert.doesNotMatch(text, /#33[^\n]*验收通过/);
});

test('long queues keep three rows per section and one overflow note', async () => {
  const many = Array.from({ length: MAX_PER_SECTION + 5 }, (_, i) =>
    goal({ id: `g${i}`, title: `目标${i}`, status: 'running', activeRunId: `r${i}` }));
  const text = formatStatus(await collectStatus(sources({ goals: () => many })));
  assert.equal(MAX_PER_SECTION, 3);
  assert.match(text, /🔵 正在做 · 8/);
  assert.match(text, /· …还有 5 项/);
  assert.equal((text.match(/· 〔g\d〕目标\d/g) ?? []).length, MAX_PER_SECTION);
  assert.equal((text.match(/…还有/g) ?? []).length, 1);
});

test('watchdog observations do not duplicate a goal already waiting on a human', async () => {
  const view = await collectStatus(sources({
    goals: () => [goal({ id: 'g1', title: '卡住', status: 'blocked', activeRunId: 'r1' })],
    events: () => [{ goalId: 'g1', runId: 'r1', type: 'run_attention_required', details: '同样的故障', createdAt: 'x' }],
  }));
  const text = formatStatus(view);
  assert.equal(view.attention.length, 1);
  assert.equal((text.match(/同样的故障/g) ?? []).length, 1);
  const other = formatStatus(await collectStatus(sources({
    goals: () => [goal()],
    events: () => [{ goalId: 'g1', runId: 'r1', type: 'run_attention_required', details: 'y'.repeat(200), createdAt: 'x' },
      { goalId: 'g1', runId: 'r1', type: 'run_submitted', details: 'noise', createdAt: 'x' }],
  })));
  assert.match(other, /⚠️ 需处理 · 0/);
  assert.doesNotMatch(other, /异常观察|y{10}/);
  assert.doesNotMatch(other, /noise/);
});

test('a JSON receipt in event details is not dumped raw at the user', async () => {
  const text = formatStatus(await collectStatus(sources({
    goals: () => [goal({ id: 'b1', title: '受阻目标', status: 'blocked', activeRunId: 'r1' })],
    events: () => [{ goalId: 'b1', runId: 'r1', type: 'blocked', createdAt: 'x',
      details: JSON.stringify({ taskId: 'b1', runId: 'r1', evidence: '独立验收未通过：产物未变化' }) }],
  })));
  assert.match(text, /受阻（验收未通过且返工达上限）：独立验收未通过：产物未变化/);
  assert.doesNotMatch(text, /taskId/);
});

test('an unreachable Herdr is reported, not silently shown as no agents', async () => {
  const text = formatStatus(await collectStatus(sources({ agents: async () => { throw Error('herdr not found'); } })));
  assert.match(text, /🤖 常驻 agent（运行观察；任务验收看下方目标）：⛔ 读取失败：herdr not found/);
  assert.doesNotMatch(text, /（未验收）：无/);
});

test('USER_TIMEZONE renders SQLite UTC rows as Beijing wall clock', () => {
  assert.equal(formatUserTime('2026-09-19 05:20:00'), '09/19 13:20');
  assert.equal(formatUserTime('2026-09-19T05:20:00.000Z'), '09/19 13:20');
  assert.equal(formatUserTime(NOW), '09/19 13:50');
  assert.equal(formatUserTime(undefined), '时间未知');
});

test('an overdue schedule says so instead of showing a past timestamp as pending', async () => {
  const text = formatStatus(await collectStatus(sources({
    schedules: () => [{ id: 's1', goalId: 'g1', dueMs: NOW - 60_000, state: 'pending', timezone: 'Asia/Shanghai' }],
  })));
  assert.match(text, /（已到期，等待触发）/);
});

test('canceled schedules and cancelled/abandoned goals stay out of the sections', async () => {
  const view = await collectStatus(sources({
    schedules: () => [
      { id: 's1', goalId: 'g1', dueMs: NOW, state: 'pending', timezone: 'Asia/Shanghai' },
      { id: 's2', goalId: 'g1', dueMs: NOW, state: 'cancelled', timezone: 'Asia/Shanghai' },
    ],
    goals: () => [goal({ id: 'x', title: '已取消', status: 'cancelled' }), goal({ id: 'y', title: '已放弃', status: 'abandoned' })],
  }));
  assert.equal(view.schedules.length, 1);
  assert.equal(view.todo.length + view.active.length + view.done.length + view.attention.length, 0);
  const text = formatStatus(view);
  assert.doesNotMatch(text, /已取消 ·/);
  assert.match(text, /（另有 2 个已取消\/已放弃目标，未列出）/);
});

test('最近完成 is ordered by when work finished, not when it was registered', async () => {
  const view = await collectStatus(sources({
    goals: () => [
      goal({ id: 'old', title: '很早登记、刚送达', status: 'delivered', createdAt: '2026-08-01 00:00:00',
        verification: { passed: true, at: '2026-09-19T05:45:00.000Z' },
        delivery: { channel: 'telegram', messageId: '9', fileName: 'a.md', deliveredAt: '2026-09-19T05:46:00.000Z' } }),
      goal({ id: 'new', title: '新登记、更早完成', status: 'delivered', createdAt: '2026-09-19 05:00:00',
        verification: { passed: true, at: '2026-09-18T00:00:00.000Z' },
        delivery: { channel: 'telegram', messageId: '8', fileName: 'b.md', deliveredAt: '2026-09-18T00:01:00.000Z' } }),
    ],
  }));
  assert.deepEqual(view.done.map(g => g.id), ['old', 'new']);
});

test('an empty workbench still renders every section header', async () => {
  const text = formatStatus(await collectStatus(sources({ goals: () => [], schedules: () => [], tasks: () => [] })));
  assert.match(text, /⏳ 待开始 · 0\n· 无/);
  assert.match(text, /🔵 正在做 · 0\n· 无/);
  assert.match(text, /⚠️ 需处理 · 0\n· 无/);
  assert.match(text, /✅ 最近完成 · 0\n· 无/);
  assert.doesNotMatch(text, /📨/);
  assert.doesNotMatch(text, /⏰/);
});

for (const state of ['dispatched', 'skipped', 'attention']) {
  test(`an overdue ${state} schedule is not waiting to trigger`, async () => {
    const text = formatStatus(await collectStatus(sources({
      schedules: () => [{ id: 's1', goalId: 'g1', dueMs: NOW - 60_000, state, timezone: 'Asia/Shanghai' }],
    })));
    assert.match(text, /自检脚本 · 09\/19 13:49/);
    assert.doesNotMatch(text, /等待触发/);
  });
}

test('a pending schedule exactly at its due time is waiting to trigger', async () => {
  const text = formatStatus(await collectStatus(sources({
    schedules: () => [{ id: 's1', goalId: 'g1', dueMs: NOW, state: 'pending', timezone: 'Asia/Shanghai' }],
  })));
  assert.match(text, /09\/19 13:50 （已到期，等待触发）/);
});

test('resolved goals and missing goals do not acquire new attention from old events', async () => {
  for (const status of ['delivered', 'accepted', 'cancelled', 'abandoned', 'planning', 'running', 'verifying']) {
    const view = await collectStatus(sources({
      goals: () => [goal({ status, activeRunId: 'r1' })],
      events: () => [
        { goalId: 'g1', runId: 'r1', type: 'run_attention_required', details: '已解决', createdAt: 'old' },
        { goalId: 'missing', runId: 'r1', type: 'run_attention_required', details: '目标已不存在', createdAt: 'old' },
      ],
    }));
    assert.equal(view.attention.length, 0, status);
  }
});

test('a current attention goal only explains itself using current-run events', async () => {
  const view = await collectStatus(sources({
    goals: () => [goal({ status: 'needs_reconciliation', activeRunId: 'current' })],
    events: () => [
      { goalId: 'g1', runId: 'old', type: 'needs_reconciliation', details: '旧运行的状态原因', createdAt: 'newest' },
      { goalId: 'g1', runId: 'old', type: 'run_attention_required', details: '旧运行异常', createdAt: 'newest' },
      { goalId: 'g1', runId: 'current', type: 'run_attention_required', details: JSON.stringify({message:'当前收据缺失'}), createdAt: 'older' },
      { goalId: 'g1', runId: 'current', type: 'run_attention_required', details: '重复观察', createdAt: 'oldest' },
    ],
  }));
  assert.equal(view.attention.length, 1);
  assert.equal(view.attention[0].reason, '当前收据缺失');
  const withoutCurrent = await collectStatus(sources({
    goals: () => [goal({ status: 'blocked', activeRunId: 'current' })],
    events: () => [{ goalId: 'g1', runId: 'old', type: 'blocked', details: '不能使用的旧原因', createdAt: 'old' }],
  }));
  assert.equal(withoutCurrent.attention[0].reason, '无具体原因记录（需核查）');
});
