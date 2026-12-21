import assert from "node:assert/strict";
import test from "node:test";
import { RelayInbox } from "../src/relay-inbox.ts";
import { RelayPoller, finishRelayEvent, registerRelayAction, type RelayHost } from "../src/relay.ts";
import { RelayOwnerUnavailable } from "../src/internal-control.ts";

/** Offline harness: in-memory inbox, a manual clock, a fake session. No Pi, no Telegram, no model. */
function harness(options: { idle?: boolean; pending?: boolean; sendInternal?: (content: object, capability: unknown) => void; intervalMs?: number } = {}) {
  let now = 1_000_000;
  const inbox = new RelayInbox(":memory:", { now: () => now, newToken: (() => { let n = 0; return () => `token-${++n}`; })(), leaseMs: 60_000, maxAttempts: 2 });
  const injected: Array<{ eventId: string; content: string; triggerTurn: boolean; details: unknown }> = [];
  const appended: unknown[] = [];
  const state = { idle: options.idle ?? true, pending: options.pending ?? false, sessionId: "session-1" };
  const host: RelayHost = { isIdle: () => state.idle, hasPendingMessages: () => state.pending, sessionId: () => state.sessionId };
  const poller = new RelayPoller({
    inbox,
    generation: "gen-1",
    sendMessage: (message, opts) => { injected.push({ eventId: String((message.details as { eventId: string }).eventId), content: String(message.content), triggerTurn: opts.triggerTurn, details: message.details }); },
    sendInternal: options.sendInternal,
    appendEntry: (type, data) => { appended.push({ type, data }); },
    isStillValid: () => true,
    render: (event) => `事件 ${event.id}`,
    quietMs: 0,
    intervalMs: options.intervalMs,
    now: () => now,
  });
  return {
    inbox, poller, host, injected, appended, state,
    advance: (ms: number) => { now += ms; },
    attach: () => poller.attach(host),
  };
}

test('a finished internal event cannot block admission of the next background run', async () => {
  const h=harness();
  try {
    const first=h.inbox.enqueue({kind:'result',subject:'goal-review:test',runId:'run-1',revision:'v1'});
    h.attach();await h.poller.tick();
    const firstToken='token-1';
    assert.equal(h.poller.acceptPending(first,firstToken,h.state.sessionId),true);
    const owner=h.poller.activeOwner(first);
    h.inbox.complete(first,{kind:'terminal',evidence:'immutable review receipt',summary:'first review finished'},owner);
    const second=h.inbox.enqueue({kind:'result',subject:'goal-review:test',runId:'run-2',revision:'v2'});
    await h.poller.tick();
    const secondToken='token-2';
    assert.equal(h.poller.acceptPending(second,secondToken,h.state.sessionId),true);
    assert.equal(h.inbox.get(second)!.state,'consumed');
    assert.throws(()=>h.poller.activeOwner(first));
  } finally {h.poller.detach();h.inbox.close();}
});

test("a background result wakes the main Pi, and consumption needs the turn to actually start", async () => {
  const h = harness();
  const id = h.inbox.enqueue({ kind: "result", subject: "goal-1", runId: "run-1", revision: "v1" });
  h.attach();
  await h.poller.tick();
  assert.equal(h.injected.length, 1, "the poller injected exactly one turn");
  assert.equal(h.injected[0]!.triggerTurn, true, "it used the runtime's triggerTurn primitive");
  assert.equal(h.injected[0]!.eventId, id);
  // Injection is a request, not a delivery: `sendMessage` returns void, so the event is still
  // only enqueued until the runtime reports the turn started.
  assert.equal(h.appended.length, 1, "the injection attempt is recorded");
  assert.equal(h.inbox.get(id)?.state, "enqueued");
  h.poller.onMessageStart({role: 'custom', customType: 'workbench-relay-event', details: h.injected[0]!.details});
  assert.equal(h.inbox.get(id)?.state, "consumed", "an observed turn start is the consumption proof");
  h.poller.detach();
});

test("a turn that starts inline inside the injection is still recorded as consumed", async () => {
  const inbox = new RelayInbox(":memory:");
  const id = inbox.enqueue({ kind: "result", subject: "goal-1" });
  let poller!: RelayPoller;
  // `sendMessage({triggerTurn})` starts the turn before it returns, so `agent_start` arrives while
  // the injection is still on the stack. The consumption marker must already be registered.
  poller = new RelayPoller({
    inbox, generation: "gen-1", quietMs: 0,
    sendMessage: message => { poller.onAgentStart(); poller.onMessageStart({role: 'custom', ...message}); },
    appendEntry: () => {}, isStillValid: () => true, render: () => "x",
  });
  poller.attach({ isIdle: () => true, hasPendingMessages: () => false, sessionId: () => "s" });
  await poller.tick();
  assert.equal(inbox.get(id)?.state, "consumed", "an inline start is not missed");
  poller.detach();
});

test("an injected-but-never-started turn is retried, not mistaken for consumed", async () => {
  let now = 7_000_000;
  const inbox = new RelayInbox(":memory:", { now: () => now, leaseMs: 1_000, maxAttempts: 3 });
  const id = inbox.enqueue({ kind: "result", subject: "goal-1" });
  const poller = new RelayPoller({
    inbox, generation: "gen-1", quietMs: 0, now: () => now,
    sendMessage: () => { /* the session is busy: Pi drops the injected turn */ },
    appendEntry: () => {}, isStillValid: () => true, render: () => "x",
  });
  poller.attach({ isIdle: () => true, hasPendingMessages: () => false, sessionId: () => "s" });
  await poller.tick();
  assert.equal(inbox.get(id)?.state, "enqueued", "not consumed without an observed turn");
  // No agent_start arrives. The lease expires and the event becomes claimable again.
  now += 5_000;
  assert.equal(inbox.recoverExpired().retried, 1);
  assert.equal(inbox.get(id)?.state, "pending");
  poller.detach();
});

test("an event is not injected while the user is active or has queued input", async () => {
  const busy = harness({ idle: false });
  busy.inbox.enqueue({ kind: "result", subject: "goal-1" });
  busy.attach();
  await busy.poller.tick();
  assert.equal(busy.injected.length, 0, "no turn while the session is streaming");
  assert.equal(busy.inbox.listPending(5).length, 1, "the event is still waiting, not dropped");
  busy.poller.detach();

  const queued = harness({ pending: true });
  queued.inbox.enqueue({ kind: "result", subject: "goal-1" });
  queued.attach();
  await queued.poller.tick();
  assert.equal(queued.injected.length, 0, "a queued user message wins over a relay injection");
  assert.equal(queued.inbox.listPending(5).length, 1);
  queued.poller.detach();
});

test("a user message arriving right before the tick defers the relay", async () => {
  const h = harness();
  h.inbox.enqueue({ kind: "result", subject: "goal-1" });
  const quiet = new RelayPoller({
    inbox: h.inbox, generation: "gen-1", quietMs: 1_500, now: () => Date.now(),
    sendMessage: () => { throw new Error("must not inject"); },
    appendEntry: () => {}, isStillValid: () => true, render: () => "x",
  });
  quiet.attach(h.host);
  quiet.noteUserInput();
  await quiet.tick();
  assert.equal(h.inbox.listPending(5).length, 1, "the relay held off during the quiet window");
  quiet.detach();
});

test("a crash between claim and injection leaves the event recoverable, bounded, then parked", async () => {
  let now = 5_000_000;
  const inbox = new RelayInbox(":memory:", { now: () => now, leaseMs: 1_000, maxAttempts: 2 });
  const id = inbox.enqueue({ kind: "result", subject: "goal-1" });
  const owner = { generation: "gen-1", sessionId: "s", pid: 1 };
  assert.ok(inbox.claim(id, owner), "first claim");
  // The owner died holding the lease. A clock never proves the turn did not happen, so the event
  // is retried a bounded number of times and then parked for a human — never handled, never lost.
  now += 5_000;
  assert.deepEqual(inbox.recoverExpired(), { retried: 1, parked: 0, recovered: 0 });
  assert.equal(inbox.get(id)?.state, "pending");
  now += 60_000;
  assert.ok(inbox.claim(id, owner));
  now += 5_000;
  assert.deepEqual(inbox.recoverExpired(), { retried: 0, parked: 1, recovered: 0 });
  assert.equal(inbox.get(id)?.state, "needs_attention", "uncertainty ends at a human, not a silent retry loop");
});

test("所有权未就绪的提交前拒绝退避重试，不当作注入未知停放", async () => {
  // 热重载后桥接重新获取领导权锁约需 2 秒；此间扩展可能已经唤醒历史目标。
  let ownerReady = false;
  const h = harness({
    intervalMs: 60_000,
    sendInternal: () => { if (!ownerReady) throw new RelayOwnerUnavailable(); },
  });
  try {
    const id = h.inbox.enqueue({ kind: "result", subject: "goal-closeout:goal-1", runId: "run-1", revision: "v1" });
    h.attach();
    await h.poller.tick();
    assert.equal(h.inbox.get(id)?.state, "pending", "拒绝发生在提交之前，事件可以安全重试");
    assert.equal(h.inbox.get(id)?.attempts, 1);
    assert.equal(h.injected.length, 0);

    await h.poller.tick();
    assert.equal(h.inbox.get(id)?.attempts, 1, "退避未到期前不会重新领取");

    ownerReady = true;
    h.advance(5_000);
    await h.poller.tick();
    assert.equal(h.inbox.get(id)?.attempts, 2, "通道恢复后重新领取");
    assert.equal(h.inbox.get(id)?.state, "enqueued", "照常注入并等待真实消费确认");
    assert.equal(
      h.appended.filter((entry) => (entry as { type: string }).type === "workbench-relay-injection-intent").length,
      2,
      "每次尝试各自留下注入意图，重试不会被当成已消费",
    );
  } finally { h.poller.detach(); h.inbox.close(); }
});

test("通道一直未就绪时有限退避后停放人工处理，不无限空转", async () => {
  const h = harness({ intervalMs: 60_000, sendInternal: () => { throw new RelayOwnerUnavailable(); } });
  try {
    const id = h.inbox.enqueue({ kind: "result", subject: "goal-closeout:goal-1", runId: "run-1", revision: "v1" });
    h.attach();
    await h.poller.tick();
    h.advance(5_000);
    await h.poller.tick();
    assert.equal(h.inbox.get(id)?.state, "needs_attention", "重试次数用尽后交给人工");
    h.advance(5_000);
    await h.poller.tick();
    assert.equal(h.inbox.get(id)?.attempts, 2, "停放后不再领取");
  } finally { h.poller.detach(); h.inbox.close(); }
});

test("提交后抛出的异常仍然记为注入未知，不自动重试", async () => {
  const h = harness({ intervalMs: 60_000, sendInternal: () => { throw new Error("进入发送路径后失败"); } });
  try {
    const id = h.inbox.enqueue({ kind: "result", subject: "goal-1", runId: "run-1", revision: "v1" });
    h.attach();
    await h.poller.tick();
    assert.equal(h.inbox.get(id)?.state, "needs_attention", "可能已入队时不能自动重试");
  } finally { h.poller.detach(); h.inbox.close(); }
});

test("a consumed event the model never disposes of is parked, not looped", () => {
  let now = 10_000_000;
  const inbox = new RelayInbox(":memory:", { now: () => now, handlingMs: 60_000 });
  const id = inbox.enqueue({ kind: "result", subject: "goal-1" });
  const owner = { generation: "gen-1", sessionId: "s", pid: 1 };
  const claim = inbox.claim(id, owner)!;
  inbox.consume(id, claim.token, { appended: true });
  assert.equal(inbox.get(id)?.state, "consumed");
  assert.equal(inbox.recoverExpired().parked, 0, "still inside the handling window");
  now += 120_000;
  assert.equal(inbox.recoverExpired().parked, 1);
  assert.equal(inbox.get(id)?.state, "needs_attention");
  assert.equal(inbox.listPending(5).length, 0, "it is never injected a second time");
});

test("正式收尾事件在没有处置时按恢复语义重注入一次，之后才交人工", () => {
  let now = 30_000_000;
  const inbox = new RelayInbox(":memory:", { now: () => now, leaseMs: 1_000, handlingMs: 60_000, retryBackoffMs: 0 });
  const owner = { generation: "gen-1", sessionId: "s", pid: 1 };
  const id = inbox.enqueue({ kind: "result", subject: "goal-closeout:goal-1", runId: "run-1", revision: "v1" });
  const first = inbox.claim(id, owner)!;
  inbox.consume(id, first.token, { appended: true });
  now += 120_000;
  assert.deepEqual(inbox.recoverExpired(), { retried: 0, parked: 0, recovered: 1 });
  assert.equal(inbox.get(id)?.state, "pending");
  assert.equal(inbox.get(id)?.recoveryCount, 1, "重注入必须让渲染知道这是第二次进入会话");
  assert.equal(inbox.listPending(5).length, 1);

  const second = inbox.claim(id, owner)!;
  inbox.consume(id, second.token, { appended: true });
  now += 120_000;
  assert.deepEqual(inbox.recoverExpired(), { retried: 0, parked: 1, recovered: 0 });
  assert.equal(inbox.get(id)?.state, "needs_attention");
  assert.equal(inbox.get(id)?.recoveryCount, 1, "只敲一次门，仍无处置就交人工");
  assert.equal(inbox.listPending(5).length, 0);
});

test("显式重新唤醒正式验收事件同样记为一次恢复", () => {
  let now = 50_000_000;
  const inbox = new RelayInbox(":memory:", { now: () => now, leaseMs: 1_000, handlingMs: 60_000, retryBackoffMs: 0 });
  const owner = { generation: "gen-1", sessionId: "s", pid: 1 };
  const id = inbox.enqueue({ kind: "result", subject: "goal-review:goal-1", runId: "run-1", revision: "v1" });
  const claim = inbox.claim(id, owner)!;
  inbox.consume(id, claim.token, { appended: true });
  now += 120_000;
  inbox.recoverGoalReview(id);
  assert.equal(inbox.get(id)?.state, "pending");
  assert.equal(inbox.get(id)?.recoveryCount, 1);
});

test("a follow-up action advances to completed, and only the live generation may do it", () => {
  const inbox = new RelayInbox(":memory:");
  const id = inbox.enqueue({ kind: "result", subject: "goal-1" });
  const owner = { generation: "gen-1", sessionId: "s", pid: 1 };
  const claim = inbox.claim(id, owner)!;
  inbox.consume(id, claim.token, {message: true});
  Object.assign(owner, {token: claim.token});
  const action = inbox.registerAction({ eventId: id, kind: "deliver", owner, currentGeneration: "gen-1" });
  assert.equal(action.state, "registered", "registration alone is not progress");

  // A replaced lease holder must not be able to claim the completion.
  assert.throws(
    () => inbox.completeAction({ actionId: action.actionId, evidence: "投递完成", owner, currentGeneration: "gen-2" }),
    /租约已被替换/,
  );
  assert.throws(() => inbox.completeAction({ actionId: action.actionId, evidence: "   ", owner, currentGeneration: "gen-1" }), /证据/);

  const completed = inbox.completeAction({ actionId: action.actionId, evidence: "已投递并拿到回执", owner, currentGeneration: "gen-1" });
  assert.equal(completed.state, "completed");
  assert.equal(completed.evidence, "已投递并拿到回执");
  // Completing twice is idempotent rather than an error.
  assert.equal(inbox.completeAction({ actionId: action.actionId, evidence: "again", owner, currentGeneration: "gen-1" }).state, "completed");
});

test("a replaced lease holder cannot register a follow-up action", () => {
  const inbox = new RelayInbox(":memory:");
  const id = inbox.enqueue({ kind: "result", subject: "goal-1" });
  const owner = { generation: "gen-1", sessionId: "s", pid: 1 };
  const claim = inbox.claim(id, owner)!;
  inbox.consume(id, claim.token, {message: true});
  Object.assign(owner, {token: claim.token});
  // The event now belongs to gen-2; gen-1's lease is stale and must not create new work.
  assert.throws(
    () => inbox.registerAction({ eventId: id, kind: "delegate", owner, currentGeneration: "gen-2" }),
    /租约已被替换|不属于当前领取者/,
  );
});

test("a re-generated plan reuses the registered action instead of duplicating it", () => {
  const inbox = new RelayInbox(":memory:");
  const id = inbox.enqueue({ kind: "result", subject: "goal-1" });
  const owner = { generation: "gen-1", sessionId: "s", pid: 1 };
  const claim = inbox.claim(id, owner)!;
  inbox.consume(id, claim.token, {message: true});
  Object.assign(owner, {token: claim.token});
  const first = inbox.registerAction({ eventId: id, kind: "delegate", owner, currentGeneration: "gen-1" });
  // Recovery after a crash asks the same question and must get the same answer.
  const recovered = inbox.findAction(id, "delegate");
  assert.equal(recovered?.actionId, first.actionId);
  const again = inbox.registerAction({ eventId: id, kind: "delegate", owner, currentGeneration: "gen-1" });
  assert.equal(again.actionId, first.actionId, "no second delegation for the same event");
});

test("a cancelled or replaced subject cannot advance on its queued event", () => {
  const inbox = new RelayInbox(":memory:");
  const stale = inbox.enqueue({ kind: "result", subject: "goal-1", runId: "run-1" });
  const live = inbox.enqueue({ kind: "result", subject: "goal-2", runId: "run-2" });
  const expired = inbox.expireStale((event) => event.runId !== "run-1");
  assert.equal(expired, 1);
  assert.equal(inbox.get(stale)?.state, "expired");
  assert.equal(inbox.get(live)?.state, "pending");
});

test("an event is never ended by acknowledgement alone", () => {
  const inbox = new RelayInbox(":memory:");
  const id = inbox.enqueue({ kind: "result", subject: "goal-1" });
  inbox.claim(id, { generation: "gen-1", sessionId: "s", pid: 1 });
  assert.throws(() => inbox.complete(id, { kind: "terminal", evidence: "   ", summary: "收到" }), /证据/);
  assert.throws(() => inbox.complete(id, { kind: "action", evidence: "done", summary: "x" }), /actionId/);
  assert.equal(inbox.get(id)?.state, "enqueued", "an invalid disposition changed nothing");

  const claim = inbox.claim(id, {generation: 'other', sessionId: 's', pid: 1});
  assert.equal(claim, undefined);
  inbox.expire(id, 'test reset');
  const id2 = inbox.enqueue({kind: 'result', subject: 'goal-2'});
  const owner = {generation: 'g', sessionId: 's', pid: 1, token: ''};
  owner.token = inbox.claim(id2, owner)!.token;
  inbox.consume(id2, owner.token, {message: true});
  const ok = finishRelayEvent(inbox, { event_id: id2, disposition: "verified", evidence: "已核对产物哈希", summary: "通过" }, owner);
  assert.ok(!ok.isError);
  assert.equal(inbox.get(id2)?.state, "handled");
  // Completing twice is idempotent, not an error path that reopens the event.
  assert.equal(finishRelayEvent(inbox, { event_id: id2, disposition: "verified", evidence: "again", summary: "again" }).isError, undefined);
});

test("the relay surfaces a failed follow-up registration instead of pretending success", () => {
  const inbox = new RelayInbox(":memory:");
  const result = registerRelayAction(inbox, { generation: "g", sessionId: "s", pid: 1 }, "g", { event_id: "missing", kind: "delegate" });
  assert.equal(result.isError, true);
  assert.match(result.content[0]!.text, /失败/);
});

test("a subject that changes after the claim is expired before injection", async () => {
  const inbox = new RelayInbox(":memory:");
  const id = inbox.enqueue({ kind: "result", subject: "goal-1", runId: "run-1" });
  let live = true;
  const injected: string[] = [];
  const poller = new RelayPoller({
    inbox, generation: "gen-1", quietMs: 0,
    sendMessage: (m) => { injected.push(String(m.content)); },
    appendEntry: () => {},
    // Valid on the pre-claim sweep, invalid on the re-check that follows the claim.
    isStillValid: () => { const value = live; live = false; return value || inbox.get(id)?.state === "pending"; },
    render: (event) => event.id,
  });
  poller.attach({ isIdle: () => true, hasPendingMessages: () => false, sessionId: () => "s" });
  await poller.tick();
  assert.equal(injected.length, 0, "a cancelled subject was never injected");
  assert.equal(inbox.get(id)?.state, "expired");
  poller.detach();
});

test("ego 接回事件在没有处置时按恢复语义重注入一次", () => {
  let now = 70_000_000;
  const inbox = new RelayInbox(":memory:", { now: () => now, leaseMs: 1_000, handlingMs: 60_000, retryBackoffMs: 0 });
  const owner = { generation: "gen-1", sessionId: "s", pid: 1 };
  const id = inbox.enqueue({ kind: "result", subject: "ego-return:token-1", runId: "s", revision: "2026-11-26T00:00:00.000Z" });
  const claim = inbox.claim(id, owner)!;
  inbox.consume(id, claim.token, { appended: true });
  now += 120_000;
  assert.deepEqual(inbox.recoverExpired(), { retried: 0, parked: 0, recovered: 1 });
  assert.equal(inbox.get(id)?.state, "pending");
  assert.equal(inbox.get(id)?.recoveryCount, 1, "重注入必须让渲染知道这是再次接回");
});
