import { test } from 'node:test';
import assert from 'node:assert/strict';
import { collectStatus, sendStatusOverview, type GoalView, type StatusSources } from '../src/status.ts';
import {
  createGoalActionTelegram, formatGoalResult, goalActionButtons, goalActionKeyboard,
  goalDetailButtons, goalOverviewView, manualStartBlock, parseGoalAction,
  type GoalActionCallbackContext, type GoalActionRun, type GoalEvidenceView,
} from '../src/goal-actions.ts';
import { GOAL_ACTIONS_SECTION_ID, registerGoalActions } from '../src/telegram-goal-actions.ts';

const gid = (prefix: string) => prefix.repeat(36);

function goal(over: Partial<GoalView> = {}): GoalView {
  return {
    id: gid('a'), title: '示例目标', status: 'planning', activeRunId: null,
    reworkCount: 0, maxReworks: 2, deliveryFileName: null,
    verification: null, delivery: null,
    createdAt: '2026-09-19 05:20:00', updatedAt: '2026-09-19 05:45:00',
    hasEvidence: false, scheduleState: null,
    ...over,
  };
}

function sources(goals: GoalView[]): StatusSources {
  return {
    agents: async () => [],
    goals: () => goals,
    tasks: () => [], schedules: () => [], events: () => [],
    goalTitle: id => goals.find(item => item.id === id)?.title,
  };
}

test('planning goals get a start button; scheduled and started goals do not', async () => {
  const open = goal({ id: gid('a'), title: '可开始' });
  const scheduled = goal({ id: gid('b'), title: '定时目标', scheduleState: 'pending' });
  const dispatched = goal({ id: gid('c'), title: '已触发定时', scheduleState: 'dispatched' });
  const running = goal({ id: gid('d'), title: '已在跑', status: 'running', activeRunId: gid('e'), hasEvidence: true });
  const view = await collectStatus(sources([open, scheduled, dispatched, running]));
  const { buttons, truncated } = goalActionButtons(view);
  assert.equal(truncated, false);
  assert.deepEqual(buttons.map(button => [button.kind, button.payload, button.label]), [
    ['start', 'aaaaaaaa', '🚀 开始执行 aaaaaaaa'],
    ['view', 'dddddddd:eeeeeeee', '📄 查看结果 dddddddd'],
  ]);
  assert.match(manualStartBlock(scheduled)!, /定时安排/);
  assert.match(manualStartBlock(dispatched)!, /定时安排/);
  assert.match(manualStartBlock(running)!, /已有运行记录/);
  assert.equal(manualStartBlock(open), undefined);
});

test('goals with evidence offer a result button across active, attention and done', async () => {
  const active = goal({ id: gid('1'), status: 'executed', activeRunId: gid('2'), hasEvidence: true });
  const blocked = goal({ id: gid('3'), status: 'blocked', activeRunId: gid('4'), hasEvidence: true,
    verification: { passed: false, evidence: '未通过：产物未变化' } });
  const accepted = goal({ id: gid('5'), status: 'accepted', activeRunId: gid('6'), hasEvidence: true,
    verification: { passed: true, evidence: 'ok' } });
  const done = goal({ id: gid('7'), status: 'delivered', activeRunId: gid('8'), hasEvidence: true,
    verification: { passed: true, evidence: 'ok' }, delivery: { channel: 'telegram', messageId: '42' } });
  const view = await collectStatus(sources([active, blocked, accepted, done]));
  const { buttons } = goalActionButtons(view);
  assert.deepEqual(buttons.map(button => [button.kind, button.goalId.slice(0, 8)]), [
    ['view', '11111111'],
    ['view', '33333333'],
    ['view', '55555555'],
    ['view', '77777777'],
  ]);
  assert.deepEqual(goalDetailButtons(done).map(button => button.kind), ['view']);
});

test('buttons pair with the rows the message shows, and a smaller budget still notes truncation', async () => {
  const goals = Array.from({ length: 10 }, (_, index) => goal({ id: `${String.fromCharCode(97 + index).repeat(36)}` }));
  const view = await collectStatus(sources(goals));
  const { buttons, truncated } = goalActionButtons(view);
  // Only the three displayed todo rows get a button; the seven behind "…还有 7 个" do not.
  assert.deepEqual(buttons.map(button => button.goalId.slice(0, 8)), ['aaaaaaaa', 'bbbbbbbb', 'cccccccc']);
  assert.equal(truncated, false);
  assert.doesNotMatch(goalOverviewView('总览', view, (action, payload) => `section:1:${action}:${payload}`)!.text, /按钮仅列前/);

  const narrow = goalActionButtons(view, 2);
  assert.equal(narrow.buttons.length, 2);
  assert.equal(narrow.truncated, true);
  const built = goalOverviewView('总览', view, (action, payload) => `section:1:${action}:${payload}`, 2);
  assert.match(built!.text, /按钮仅列前 2 项/);
  assert.equal(built!.replyMarkup!.inline_keyboard.length, 1);
});

test('a busy workbench keeps every displayed row actionable even with many evidenced goals', async () => {
  // Mirrors a real distribution: 4 todo + 5 blocked with evidence + 4 delivered — the button
  // budget must cover the shown rows instead of being consumed by candidates behind "…还有".
  const goals = [
    ...['a', 'b', 'c', 'd'].map((c, index) => goal({ id: gid(c), title: `待办${index}` })),
    ...['e', 'f', 'g', 'h', 'i'].map((c, index) => goal({ id: gid(c), title: `受阻${index}`, status: 'blocked',
      activeRunId: gid(c), hasEvidence: true, verification: { passed: false, evidence: '未通过' } })),
    ...['j', 'k', 'l', 'm'].map((c, index) => goal({ id: gid(c), title: `完成${index}`, status: 'delivered',
      activeRunId: gid(c), hasEvidence: true, verification: { passed: true, evidence: 'ok' },
      delivery: { channel: 'telegram', messageId: String(2200 + index) } })),
  ];
  const view = await collectStatus(sources(goals));
  const { buttons, truncated } = goalActionButtons(view);
  assert.deepEqual(buttons.map(button => [button.kind, button.goalId.slice(0, 8)]), [
    ['start', 'aaaaaaaa'], ['start', 'bbbbbbbb'], ['start', 'cccccccc'],
    ['view', 'eeeeeeee'], ['view', 'ffffffff'], ['view', 'gggggggg'],
    ['view', 'jjjjjjjj'], ['view', 'kkkkkkkk'], ['view', 'llllllll'],
  ]);
  assert.equal(truncated, false);
  const built = goalOverviewView('总览', view, (action, payload) => `section:1:${action}:${payload}`);
  assert.doesNotMatch(built!.text, /按钮仅列前/);
});

test('no buttons and an empty keyboard both degrade to plain text', async () => {
  const view = await collectStatus(sources([goal({ id: gid('z'), status: 'cancelled' })]));
  assert.deepEqual(goalActionButtons(view), { buttons: [], truncated: false });
  assert.equal(goalActionKeyboard([], (action, payload) => `section:1:${action}:${payload}`), undefined);
  assert.equal(goalOverviewView('总览', view, (action, payload) => `section:1:${action}:${payload}`), undefined);
});

test('callback data is rejected when it cannot fit in the Telegram budget', () => {
  const buttons = goalActionButtons({ at: 0, agents: [], goals: [], todo: [goal({ id: gid('a') })],
    active: [], activeDelegations: [], attention: [], done: [], recentDelegations: [], schedules: [],
    hidden: { cancelled: 0, abandoned: 0 } });
  assert.equal(goalActionKeyboard(buttons.buttons, () => 'x'.repeat(61)), undefined);
  const built = goalActionKeyboard(buttons.buttons, (action, payload) => `section:1:${action}:${payload}`);
  assert.deepEqual(built!.inline_keyboard[0][0].callback_data, 'section:1:start:aaaaaaaa');
});

test('action payloads round-trip and foreign actions stay untouched', () => {
  assert.deepEqual(parseGoalAction('start', 'abcdef12'), { kind: 'start', goalRef: 'abcdef12' });
  assert.deepEqual(parseGoalAction('view', 'abcdef12:99999999'), { kind: 'view', goalRef: 'abcdef12', runRef: '99999999' });
  assert.deepEqual(parseGoalAction('view', 'abcdef12:-'), { kind: 'view', goalRef: 'abcdef12', runRef: '-' });
  assert.equal(parseGoalAction('delete', 'abcdef12'), undefined);
  assert.equal(parseGoalAction('start', 'nope'), undefined);
  assert.equal(parseGoalAction('view', 'abcdef12:'), undefined);
});

test('the result text separates execution, acceptance and delivery facts', () => {
  const accepted = formatGoalResult(
    goal({ id: gid('f'), title: '报告目标', status: 'accepted', activeRunId: gid('e'), hasEvidence: true,
      deliveryFileName: 'report.md', verification: { passed: true, evidence: '逐条核对通过', at: '2026-09-19T05:45:00.000Z' } }),
    { id: gid('e'), status: 'completed', agent: 'pi-runner' },
    { artifacts: [{ path: 'D:/ws/report.md', size: 2048, sha256: 'abcdef0123456789' }],
      checks: [{ name: '内容完整', passed: true }, { name: '格式检查', passed: false }],
      summary: 'done' },
  );
  assert.match(accepted, /📄 目标结果 · 报告目标/);
  assert.match(accepted, /产物（1）：/);
  assert.match(accepted, /· report\.md · 2\.0 KB · sha256 abcdef012345…/);
  assert.match(accepted, /检查：1\/2 通过；未通过：格式检查/);
  assert.match(accepted, /验收：✅ 主 Agent 验收通过/);
  assert.match(accepted, /逐条核对通过/);
  assert.match(accepted, /投递：未送达 ⏳/);
  assert.doesNotMatch(accepted, /已送达 ✅/);

  const delivered = formatGoalResult(
    goal({ id: gid('f'), status: 'delivered', activeRunId: gid('e'), hasEvidence: true,
      verification: { passed: true, evidence: 'ok' },
      delivery: { channel: 'telegram', messageId: '2242', deliveredAt: '2026-09-19T06:00:00.000Z' } }),
    { id: gid('e'), status: 'completed' }, undefined,
  );
  assert.match(delivered, /投递：已送达 ✅ · telegram · msgId 2242/);

  const unproven = formatGoalResult(
    goal({ id: gid('f'), status: 'delivered', activeRunId: gid('e'), hasEvidence: true,
      verification: { passed: true, evidence: 'ok' }, delivery: { channel: 'telegram' } }),
    { id: gid('e') }, undefined,
  );
  assert.match(unproven, /缺少真实投递回执/);
  assert.doesNotMatch(unproven, /已送达 ✅/);

  const reworked = formatGoalResult(
    goal({ id: gid('f'), status: 'rework', activeRunId: gid('e'), hasEvidence: true,
      verification: { passed: false, evidence: '独立复核未通过：产物未变化' } }),
    { id: gid('e') }, { artifacts: [], checks: [] },
  );
  assert.match(reworked, /验收：❌ 未通过/);
  assert.match(reworked, /独立复核未通过/);
  assert.match(reworked, /产物：记录为空/);
});

test('a stale result button points at the current run instead of pretending', () => {
  const text = formatGoalResult(
    goal({ id: gid('f'), status: 'verifying', activeRunId: gid('9'), hasEvidence: true }),
    { id: gid('9') }, undefined, { runRef: '88888888' },
  );
  assert.match(text, /该按钮生成于运行 88888888；以下为当前运行 99999999 的状态/);
});

interface HarnessOptions {
  goal?: GoalView;
  run?: GoalActionRun;
  evidence?: GoalEvidenceView;
  schedule?: { state: string };
  settleMs?: number;
  startExecution?: (goalId: string, workspace: string) => Promise<unknown>;
  /** Runs inside startExecution before delegating, so a test can model state races. */
  beforeStart?: (state: { goal: GoalView }) => void;
}

function harness(options: HarnessOptions = {}) {
  const state = {
    goal: options.goal ?? goal({ id: gid('a') }),
    run: options.run,
    evidence: options.evidence,
    schedule: options.schedule,
  };
  const starts: Array<{ goalId: string; workspace: string }> = [];
  const answers: Array<string | undefined> = [];
  const edits: string[] = [];
  const opens: string[] = [];
  const logs: string[] = [];
  const adapter = createGoalActionTelegram({
    protocol: {
      getGoal: goalId => {
        if (!state.goal || state.goal.id !== goalId) throw Error(`目标 ${goalId} 不存在`);
        // Like the production adapter, the schedule lookup is merged in at read time.
        return { ...state.goal, scheduleState: state.schedule?.state ?? state.goal.scheduleState ?? null };
      },
      getActiveRun: () => {
        if (!state.run) throw Error('目标还没有活动运行');
        return state.run;
      },
      getActiveRunEvidence: () => {
        if (!state.evidence) throw Error('当前运行还没有提交产物证据');
        return state.evidence;
      },
      scheduleForGoal: () => state.schedule,
    },
    resolveGoalId: raw => {
      const current = state.goal;
      if (current && (current.id === raw || current.id.startsWith(raw))) return current.id;
      throw Error(`目标 ${raw} 不存在`);
    },
    startExecution: async (goalId, workspace) => {
      starts.push({ goalId, workspace });
      options.beforeStart?.(state);
      if (options.startExecution) return options.startExecution(goalId, workspace);
      state.goal = { ...state.goal, status: 'running', activeRunId: gid('f'), hasEvidence: false };
    },
    defaultWorkspace: goalId => `D:/ws/${goalId.slice(0, 8)}`,
    overview: async () => {
      const view = await collectStatus(sources(state.goal ? [state.goal] : []));
      return { text: '📊 任务总览', view };
    },
    callbackData: (action, payload) => `section:1:${action}:${payload}`,
    settleMs: options.settleMs ?? 5,
    onLog: message => { logs.push(message); },
  });
  const context = (action: string, payload: string): GoalActionCallbackContext => ({
    action, payload, chatId: 100, messageId: 7,
    answerCallback: async text => { answers.push(text); },
    edit: async view => { edits.push(view.text); },
    open: async view => { opens.push(view.text); },
  });
  return { adapter, state, starts, answers, edits, opens, logs, context };
}

test('开始执行 starts exactly one run in the default workspace and refreshes the view', async () => {
  const h = harness();
  const outcome = await h.adapter.handleCallback(h.context('start', 'aaaaaaaa'));
  assert.equal(outcome, 'handled');
  assert.equal(h.starts.length, 1);
  assert.equal(h.starts[0].workspace, `D:/ws/${'a'.repeat(8)}`);
  assert.equal(h.answers.length, 1);
  assert.match(h.answers[0]!, /正在启动执行/);
  assert.equal(h.edits.length, 1);
  assert.equal(h.opens.length, 1);
  assert.match(h.opens[0]!, /已开始执行（项目目录：D:\/ws\/aaaaaaaa）/);

  // A second click on the old message sees the running goal and never starts again.
  const second = await h.adapter.handleCallback(h.context('start', 'aaaaaaaa'));
  assert.equal(second, 'handled');
  assert.equal(h.starts.length, 1);
  assert.match(h.answers.at(-1)!, /已有运行记录|不能开始/);
  assert.equal(h.opens.length, 1);
});

test('concurrent double clicks during startup start only one execution', async () => {
  let release: () => void = () => {};
  const run = new Promise<void>(resolve => { release = resolve; });
  const h = harness({ settleMs: 30, startExecution: async () => run });
  const first = h.adapter.handleCallback(h.context('start', 'aaaaaaaa'));
  // The second click lands while the first is still inside its settle window.
  const second = await h.adapter.handleCallback(h.context('start', 'aaaaaaaa'));
  assert.equal(second, 'handled');
  assert.equal(h.starts.length, 1);
  assert.match(h.answers.at(-1)!, /启动已在处理中/);
  await first;
  assert.equal(h.starts.length, 1);
  release();
  await h.adapter.stop();
});

test('a stale start button refuses without touching the current run', async () => {
  const h = harness({ goal: goal({ id: gid('a'), status: 'running', activeRunId: gid('f') }) });
  const outcome = await h.adapter.handleCallback(h.context('start', 'aaaaaaaa'));
  assert.equal(outcome, 'handled');
  assert.equal(h.starts.length, 0);
  assert.match(h.answers[0]!, /已有运行记录/);
  assert.equal(h.edits.length, 1); // overview refreshed so the stale button is replaced
  assert.equal(h.opens.length, 0);
});

test('a planning goal with a schedule is refused at click time too', async () => {
  const h = harness({ schedule: { state: 'pending' } });
  await h.adapter.handleCallback(h.context('start', 'aaaaaaaa'));
  assert.equal(h.starts.length, 0);
  assert.match(h.answers[0]!, /定时安排/);
});

test('a failed start reports the reason and keeps the button for an honest retry', async () => {
  const h = harness({ startExecution: async () => { throw Error('模型额度不可用'); } });
  await h.adapter.handleCallback(h.context('start', 'aaaaaaaa'));
  assert.equal(h.starts.length, 1);
  assert.equal(h.opens.length, 1);
  assert.match(h.opens[0]!, /未能启动/);
  assert.match(h.opens[0]!, /模型额度不可用/);
  assert.equal(h.edits.length, 1);
});

test('a losing lease race reports the goal as taken over, never as our own start', async () => {
  const h = harness({
    beforeStart: state => { state.goal = { ...state.goal, status: 'running', activeRunId: gid('f') }; },
    startExecution: async () => { throw Error('不能开始：目标执行已被领取'); },
  });
  await h.adapter.handleCallback(h.context('start', 'aaaaaaaa'));
  assert.equal(h.opens.length, 1);
  assert.match(h.opens[0]!, /已由其他执行者启动/);
  assert.doesNotMatch(h.opens[0]!, /项目目录/);
  assert.equal(h.edits.length, 1);
});

test('查看结果 is read-only: artifacts, acceptance and delivery only, never a start or resend', async () => {
  const h = harness({
    goal: goal({ id: gid('a'), title: '部署实验台', status: 'delivered', activeRunId: gid('e'),
      hasEvidence: true, deliveryFileName: 'report.md',
      verification: { passed: true, evidence: '主 Agent 验收通过', at: '2026-09-19T05:45:00.000Z' },
      delivery: { channel: 'telegram', messageId: '2242', deliveredAt: '2026-09-19T06:00:00.000Z' } }),
    run: { id: gid('e'), status: 'completed', agent: 'pi-runner' },
    evidence: { artifacts: [{ path: 'D:/ws/report.md', size: 596, sha256: '0123456789abcdef' }], checks: [], summary: 'done' },
  });
  const outcome = await h.adapter.handleCallback(h.context('view', 'aaaaaaaa:eeeeeeee'));
  assert.equal(outcome, 'handled');
  assert.equal(h.starts.length, 0);
  assert.equal(h.opens.length, 0);
  assert.equal(h.answers.length, 1);
  assert.equal(h.edits.length, 1);
  assert.match(h.edits[0], /产物（1）：/);
  assert.match(h.edits[0], /report\.md/);
  assert.match(h.edits[0], /验收：✅ 主 Agent 验收通过/);
  assert.match(h.edits[0], /投递：已送达 ✅ · telegram · msgId 2242/);
  assert.doesNotMatch(h.edits[0], /重新发送|重发/);
});

test('an unknown action passes through; a broken goal reference answers and refreshes', async () => {
  const h = harness();
  assert.equal(await h.adapter.handleCallback(h.context('delete', 'whatever')), 'pass');
  assert.equal(h.answers.length + h.edits.length + h.opens.length + h.starts.length, 0);
  await h.adapter.handleCallback(h.context('start', 'ffffffff'));
  assert.match(h.answers[0]!, /无法定位目标/);
  assert.equal(h.starts.length, 0);
  assert.equal(h.edits.length, 1);
});

test('the back action answers the callback and re-renders the overview', async () => {
  const h = harness();
  assert.equal(await h.adapter.handleCallback(h.context('open', '')), 'handled');
  assert.equal(h.answers.length, 1);
  assert.equal(h.edits.length, 1);
  assert.match(h.edits[0], /任务总览/);
});

test('stop waits for started executions before state closes', async () => {
  let release: () => void = () => {};
  const run = new Promise<void>(resolve => { release = resolve; });
  const h = harness({ settleMs: 1, startExecution: async () => run });
  await h.adapter.handleCallback(h.context('start', 'aaaaaaaa'));
  assert.equal(h.adapter.inFlight(), 1);
  let stopped = false;
  const stopping = h.adapter.stop().then(() => { stopped = true; });
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(stopped, false);
  release();
  await stopping;
  assert.equal(stopped, true);
});

test('sendStatusOverview uses the interactive surface and falls back to plain text', async () => {
  const replies: string[] = [];
  const ctx = { async reply(text: string) { replies.push(text); return undefined; } };
  const options = { name: 'workbench', sources: () => sources([goal({ id: gid('a') })]), interactive: async () => true };
  await sendStatusOverview(ctx, options);
  assert.equal(replies.length, 0);

  const failed: string[] = [];
  await sendStatusOverview({ async reply(text: string) { failed.push(text); return undefined; } },
    { ...options, interactive: async () => false });
  assert.equal(failed.length, 1);
  assert.match(failed[0], /任务总览/);

  const thrown: string[] = [];
  await sendStatusOverview({ async reply(text: string) { thrown.push(text); return undefined; } },
    { ...options, interactive: async () => { throw Error('bridge down'); } });
  assert.equal(thrown.length, 1);

  const errors: string[] = [];
  const errorReplies: string[] = [];
  await sendStatusOverview({ async reply(text: string) { errorReplies.push(text); return undefined; } },
    { name: 'workbench', sources: () => { throw Error('db locked'); }, onError: message => errors.push(message) });
  assert.deepEqual(errors, ['db locked']);
  assert.match(errorReplies[0], /无法读取/);
});

test('bridge wiring registers one section, routes its callbacks and stops cleanly', async () => {
  const registryKey = '__piTelegramSectionRegistry__';
  const previous = (globalThis as Record<string, unknown>)[registryKey];
  interface FakeSection {
    id: string; label: string;
    render: (ctx: unknown) => Promise<{ text: string; replyMarkup?: { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> } }>;
    handleCallback: (ctx: unknown) => Promise<'handled' | 'pass'>;
  }
  const registered: FakeSection[] = [];
  (globalThis as Record<string, unknown>)[registryKey] = {
    register(section: FakeSection) {
      registered.push(section);
      return () => {
        const index = registered.indexOf(section);
        if (index >= 0) registered.splice(index, 1);
      };
    },
    getDiagnostics() {
      return registered.map((section, index) => ({ id: section.id, token: String(index), label: section.label, status: 'active' }));
    },
  };
  try {
    const initialState = goal({ id: gid('a') });
    const started: string[] = [];
    const delivery = {
      getGoal: (id: string) => {
        if (id !== initialState.id) throw Error(`目标 ${id} 不存在`);
        return { ...initialState, acceptance: [], instruction: '', verification: null, delivery: null, createdAt: '', updatedAt: '' };
      },
      getActiveRun: () => { throw Error('目标还没有活动运行'); },
      getActiveRunEvidence: () => { throw Error('当前运行还没有提交产物证据'); },
      scheduleForGoal: () => undefined,
      recentGoals: () => [],
    };
    const errors: string[] = [];
    const surface = await registerGoalActions({
      sources: () => sources([initialState]),
      delivery: delivery as never,
      startExecution: async (goalId, workspace) => { started.push(`${goalId.slice(0, 8)}@${workspace}`); },
      defaultWorkspace: goalId => `D:/ws/${goalId.slice(0, 8)}`,
      resolveGoalId: raw => {
        if (raw === initialState.id.slice(0, 8)) return initialState.id;
        throw Error(`目标 ${raw} 不存在`);
      },
      onError: message => errors.push(message),
      settleMs: 5,
    });
    assert.ok(surface, 'the surface must register when a section registry exists');
    assert.equal(registered.length, 1);
    assert.equal(registered[0].id, GOAL_ACTIONS_SECTION_ID);
    assert.deepEqual(errors, []);

    // The menu entry renders the overview with section-routed buttons.
    const renderCtx = {
      sectionId: GOAL_ACTIONS_SECTION_ID, chatId: 100, messageId: 7,
      answerCallback: async () => {}, edit: async () => {}, open: async () => {}, enqueuePrompt: async () => {},
      callbackData: (action: string, payload?: string) => `section:0:${action}:${payload ?? ''}`, deleteMessage: async () => {},
    };
    const view = await registered[0].render(renderCtx);
    assert.equal(registered[0].label, '📋 任务操作');
    assert.match(view.text, /任务总览/);
    const button = view.replyMarkup!.inline_keyboard[0][0];
    assert.equal(button.callback_data, 'section:0:start:aaaaaaaa');
    assert.match(button.text, /开始执行/);

    // A click routes through the section handler into the adapter, using the same run entry.
    const callbackCtx = { ...renderCtx, action: 'start', payload: 'aaaaaaaa' };
    assert.equal(await registered[0].handleCallback(callbackCtx), 'handled');
    assert.deepEqual(started, ['aaaaaaaa@D:/ws/aaaaaaaa']);

    await surface.stop();
    assert.equal(registered.length, 0);
  } finally {
    if (previous === undefined) delete (globalThis as Record<string, unknown>)[registryKey];
    else (globalThis as Record<string, unknown>)[registryKey] = previous;
  }
});
