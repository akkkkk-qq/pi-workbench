import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { RelayInbox, type RelayOwner } from "../src/relay-inbox.ts";
import { RELAY_MESSAGE_TYPE, RelayPoller, registerRelay, type RelayHost } from "../src/relay.ts";
import { CONTROL_MESSAGE_KEY, CONTROL_PORT_KEY, CORE_HANDSHAKE_KEY, RELAY_OWNER_KEY } from "../src/internal-control.ts";

interface TaskState {
  status: string;
  round: number;
}

const REVIEW_SUBJECT = "simple-review:t-1";

/**
 * 与 SimpleDispatcher.isRelayEventValid 同语义的存活判断：review 事件只在任务仍待验收且轮次匹配时有效。
 * 任务被 task_finish 处置后状态或轮次变化，事件随即失效并在队列中按 subject 过期。
 */
function reviewStillValid(task: TaskState, event: { subject: string; runId: string }): boolean {
  return event.subject === REVIEW_SUBJECT && task.status === "waiting_review" && String(task.round) === event.runId;
}

/** 后台 review 事件被注入并消费，随后处置工具改变任务状态（accept/rework/cancel）。 */
for (const scenario of [
  { action: "accept", mutate: (task: TaskState) => { task.status = "done"; }, reason: "主 Agent 已完成验收" },
  { action: "rework", mutate: (task: TaskState) => { task.status = "running"; task.round += 1; }, reason: "已派发返工" },
  { action: "cancel", mutate: (task: TaskState) => { task.status = "cancelled"; }, reason: "任务已取消" },
] as const) {
  test(`后台 review 回合内 task_finish(${scenario.action}) 改变任务状态后，toolResult/后续工具/最终回复不被 abort`, async () => {
    const globals = globalThis as any;
    const previousFlags = globals[CORE_HANDSHAKE_KEY];
    const previousOwner = globals[RELAY_OWNER_KEY];
    let leaf = "initial";
    let content: any;
    let aborts = 0;
    const task: TaskState = { status: "waiting_review", round: 1 };
    const inbox = new RelayInbox(":memory:");
    const eventId = inbox.enqueue({ kind: "result", subject: REVIEW_SUBJECT, runId: "1", revision: "r1:a1" });
    const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
    globals[CORE_HANDSHAKE_KEY] = { session: true, agent: true, loop: true, bridge: true };
    globals[RELAY_OWNER_KEY] = () => ({
      pid: process.pid, profile: "default", sessionId: "s", generation: "bridge", epoch: 1,
      leafId: leaf, target: { chatId: 1 }, idle: true,
    });
    const relay = registerRelay({
      pi: {
        on(name: string, fn: (event: unknown, ctx: unknown) => unknown) { handlers.set(name, [...(handlers.get(name) ?? []), fn]); },
        registerTool() {},
        sendMessage() {},
        sendUserMessage(value: any) { content = value; },
        appendEntry(type: string) { leaf = type; },
      } as any,
      inbox, generation: "g", quietMs: 0,
      isStillValid: (event) => reviewStillValid(task, event),
      allowTool: () => true,
      render: () => "review task",
    });
    const ctx = { sessionManager: { getSessionId: () => "s" }, ui: { setStatus() {} }, abort() { aborts++; } };
    const emit = (name: string, event: unknown) => (handlers.get(name) ?? []).flatMap((fn) => fn(event, ctx));
    try {
      relay.poller.attach({ isIdle: () => true, hasPendingMessages: () => false, sessionId: () => "s" });
      await relay.poller.tick();
      assert.ok(content, "内部 review 事件已提交给运行时");
      const capability = globals[CONTROL_PORT_KEY].take(content);
      assert.ok(capability);
      assert.equal(capability.check(), true, "入场准入通过并完成消费");
      assert.equal(inbox.get(eventId)?.state, "consumed");

      // 模拟 Pi 收到该内部 user 消息并开始回合。
      const userMessage: any = { role: "user" };
      Object.defineProperty(userMessage, CONTROL_MESSAGE_KEY, { value: capability });
      globals[CONTROL_PORT_KEY].observe({ type: "message_start", message: userMessage }, "s");
      emit("message_start", { message: userMessage });
      assert.equal(aborts, 0);
      assert.deepEqual(emit("tool_call", { toolName: "task_finish" }), [undefined], "处置前工具调用获准");

      // 处置工具执行成功：任务状态/轮次变化，事件按 subject 失效。原实现会在下一条 toolResult
      // message_start 触发 isStillValid=false → ctx.abort()，截断当前回合。
      scenario.mutate(task);
      inbox.expireBySubject(REVIEW_SUBJECT, scenario.reason);
      assert.equal(reviewStillValid(task, { subject: REVIEW_SUBJECT, runId: "1" }), false);

      emit("message_start", { message: { role: "toolResult" } });
      assert.equal(aborts, 0, "toolResult 的 message_start 不得 abort 已授权控制回合");
      assert.deepEqual(emit("tool_call", { toolName: "dispatch" }), [undefined], "后续工具调用继续获准");
      emit("message_start", { message: { role: "assistant" } });
      assert.equal(aborts, 0, "最终文字回复的 message_start 不得 abort");

      // 边界仍在：事件已失效后，要求推进事件的严格授权入口继续拒绝。
      assert.throws(() => relay.poller.activeOwner(eventId), /没有有效的任务事件授权/);
    } finally {
      relay.dispose();
      inbox.close();
      globals[CORE_HANDSHAKE_KEY] = previousFlags;
      globals[RELAY_OWNER_KEY] = previousOwner;
    }
  });
}

test("未消费、错误 token/会话或已过期的事件仍被拒绝，不能借消费凭据绕过", async () => {
  let now = 1_000_000;
  let session = "s";
  const task: TaskState = { status: "waiting_review", round: 1 };
  const inbox = new RelayInbox(":memory:", { now: () => now, newToken: (() => { let n = 0; return () => `token-${++n}`; })() });
  const injected: any[] = [];
  const poller = new RelayPoller({
    inbox, generation: "g", quietMs: 0, now: () => now, confirmWindowMs: 5_000,
    sendMessage: (message) => { injected.push(message); },
    appendEntry: () => {},
    isStillValid: (event) => reviewStillValid(task, event),
    allowTool: () => true,
    render: () => "review task",
  });
  const host: RelayHost = { isIdle: () => true, hasPendingMessages: () => false, sessionId: () => session };
  const eventId = inbox.enqueue({ kind: "result", subject: REVIEW_SUBJECT, runId: "1", revision: "r1:a1" });
  try {
    poller.attach(host);
    await poller.tick();
    assert.equal(injected.length, 1);
    const details = injected[0]!.details;

    // 伪造/复制的消息 details 不能匹配待消费记录。
    poller.onMessageStart({ role: "custom", customType: RELAY_MESSAGE_TYPE, details: { ...details } });
    assert.equal(inbox.get(eventId)?.state, "enqueued");
    assert.throws(() => poller.activeOwner(eventId));

    // 错误 token / 错误会话不能通过核心准入消费事件。
    assert.equal(poller.acceptPending(eventId, "wrong-token", "s"), false);
    assert.equal(poller.acceptPending(eventId, "token-1", "other-session"), false);
    assert.equal(inbox.get(eventId)?.state, "enqueued");

    // 事件在确认窗口内仍未消费，过期后确切消息也不能再消费。
    now += 6_000;
    poller.onMessageStart({ role: "custom", customType: RELAY_MESSAGE_TYPE, details });
    assert.notEqual(inbox.get(eventId)?.state, "consumed");
    assert.throws(() => poller.activeOwner(eventId));
    assert.throws(() => poller.validateControlTurn(), /未通过消费校验/);

    // 新一轮事件正常消费后，会话切换仍会撤销回合授权。
    const nextId = inbox.enqueue({ kind: "result", subject: REVIEW_SUBJECT, runId: "1", revision: "r1:a2" });
    await poller.tick();
    assert.equal(injected.length, 2);
    poller.onMessageStart({ role: "custom", customType: RELAY_MESSAGE_TYPE, details: injected[1]!.details });
    assert.equal(inbox.get(nextId)?.state, "consumed");
    assert.doesNotThrow(() => poller.validateControlTurn());
    session = "replacement";
    assert.throws(() => poller.validateControlTurn(), /没有有效的任务事件授权/);
  } finally {
    poller.detach();
    inbox.close();
  }
});

test("已消费回合的持久 token/owner 被改写后仍拒绝继续", async () => {
  const dir = mkdtempSync(join(tmpdir(), "relay-consumed-credential-"));
  const dbPath = join(dir, "relay.db");
  const inbox = new RelayInbox(dbPath);
  const task: TaskState = { status: "waiting_review", round: 1 };
  const injected: any[] = [];
  const poller = new RelayPoller({
    inbox, generation: "g", quietMs: 0,
    sendMessage: (message) => { injected.push(message); },
    appendEntry: () => {},
    isStillValid: (event) => reviewStillValid(task, event),
    allowTool: () => true,
    render: () => "review task",
  });
  try {
    poller.attach({ isIdle: () => true, hasPendingMessages: () => false, sessionId: () => "s" });
    await poller.tick();
    const eventId = inbox.enqueue({ kind: "result", subject: REVIEW_SUBJECT, runId: "1", revision: "r1:a1" });
    await poller.tick();
    const details = injected[0]!.details;
    assert.equal(details.eventId, eventId);
    poller.onMessageStart({ role: "custom", customType: RELAY_MESSAGE_TYPE, details });
    assert.equal(inbox.get(eventId)?.state, "consumed");
    assert.doesNotThrow(() => poller.validateControlTurn());

    // 持久行的领取凭据被替换（模拟另一端接管/篡改）：本回合不再持有有效消费凭据。
    const db = new DatabaseSync(dbPath);
    db.prepare("UPDATE relay_inbox SET token=? WHERE id=?").run("replaced-token", eventId);
    db.close();
    assert.throws(() => poller.validateControlTurn(), /没有有效的任务事件授权/);
    assert.throws(() => poller.activeOwner(eventId));
  } finally {
    poller.detach();
    inbox.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("过期或已被其他会话处理完的事件不会在 tick 中注入新回合", async () => {
  const inbox = new RelayInbox(":memory:");
  try {
    const other: RelayOwner = { generation: "other-gen", sessionId: "other-session", pid: 1 };
    const handledId = inbox.enqueue({ kind: "result", subject: "simple-review:t-handled", runId: "1", revision: "r" });
    const claim = inbox.claim(handledId, other)!;
    assert.ok(claim);
    assert.equal(inbox.consume(handledId, claim.token, { by: "other" }), true);
    assert.equal(inbox.complete(handledId, { kind: "terminal", evidence: "其他会话已处置", summary: "done" }, { ...other, token: claim.token }), true);
    const staleId = inbox.enqueue({ kind: "result", subject: "simple-review:t-stale", runId: "1", revision: "r" });

    let sends = 0;
    const poller = new RelayPoller({
      inbox, generation: "g", quietMs: 0,
      sendMessage: () => { sends++; },
      appendEntry: () => {},
      isStillValid: (event) => event.subject !== "simple-review:t-stale",
      allowTool: () => true,
      render: () => "review task",
    });
    poller.attach({ isIdle: () => true, hasPendingMessages: () => false, sessionId: () => "s" });
    await poller.tick();
    assert.equal(sends, 0, "已处理或已失效事件不能注入");
    assert.equal(inbox.get(handledId)?.state, "handled");
    assert.equal(inbox.get(staleId)?.state, "expired");
    poller.detach();
  } finally {
    inbox.close();
  }
});
