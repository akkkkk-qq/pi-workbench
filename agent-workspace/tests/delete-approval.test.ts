import assert from "node:assert/strict";
import test from "node:test";
import { DeleteApprovalStore } from "../src/delete-approval.ts";
import {
  CALLBACK_DATA_MAX_BYTES,
  createDeleteApprovalTelegram,
  renderDeleteApprovalCard,
  type DeleteApprovalCardHandle,
  type DeleteApprovalCardView,
  type DeleteApprovalDestination,
  type DeleteApprovalSendResult,
  type DeleteApprovalTransport,
} from "../src/delete-approval-telegram.ts";

/**
 * Offline harness: a manual clock, a manual deadline, a fake transport, and a
 * fake callback context. No Telegram, no bridge, no file deletion.
 */
function harness(options: { transport?: Partial<DeleteApprovalTransport>; timeoutMs?: number } = {}) {
  const logs: string[] = [];
  let now = 1_000_000;
  const armed = new Map<string, () => void>();
  let armedCount = 0;
  let idCounter = 0;
  const store = new DeleteApprovalStore({
    timeoutMs: options.timeoutMs ?? 60_000,
    now: () => now,
    newRequestId: () => `req${++idCounter}`,
    instanceId: "instance-1",
    generation: "gen-1",
    onLog: (message) => {
      logs.push(message);
    },
    armTimeout: (callback) => {
      const key = `timer-${++armedCount}`;
      armed.set(key, callback);
      return () => armed.delete(key);
    },
  });

  const sent: Array<{ view: DeleteApprovalCardView; destination: DeleteApprovalDestination }> = [];
  const edits: Array<{ handle: DeleteApprovalCardHandle; view: DeleteApprovalCardView }> = [];
  let sendResult: DeleteApprovalSendResult = {
    ok: true,
    handle: { chatId: 555, threadId: 7, messageIds: [42], generation: "gen-1" },
  };
  let editResult: Awaited<ReturnType<DeleteApprovalTransport["edit"]>> = { ok: true };

  const transport: DeleteApprovalTransport = {
    async send(view, destination) {
      sent.push({ view, destination });
      return options.transport?.send ? options.transport.send(view, destination) : sendResult;
    },
    async edit(handle, view) {
      edits.push({ handle, view });
      return options.transport?.edit ? options.transport.edit(handle, view) : editResult;
    },
  };

  const approval = createDeleteApprovalTelegram({
    store,
    transport,
    callbackData: (action, payload) => `section:3:${action}:${payload}`,
    onLog: (message) => {
      logs.push(message);
    },
  });

  return {
    store,
    approval,
    logs,
    sent,
    edits,
    setSendResult: (result: DeleteApprovalSendResult) => {
      sendResult = result;
    },
    setEditResult: (result: typeof editResult) => {
      editResult = result;
    },
    advance: (ms: number) => {
      now += ms;
    },
    /** Fires every armed deadline, as the real timer would. */
    fireDeadlines: () => {
      for (const [key, callback] of [...armed]) {
        armed.delete(key);
        callback();
      }
    },
    pendingDeadlines: () => armed.size,
    telegramTurn: (activityId = "act-1", chatId = 555, threadId: number | undefined = 7) => {
      approval.observeActivity(
        { type: "agent-start", activityId, source: "telegram", target: { chatId, ...(threadId === undefined ? {} : { threadId }) } },
        { kind: "target", target: { chatId, ...(threadId === undefined ? {} : { threadId }) } },
      );
    },
    endTurn: (activityId = "act-1") => {
      approval.observeActivity({ type: "agent-settled", activityId });
    },
    /** Minimal section callback context, with the toast captured. */
    callbackContext: (action: string, payload: string, chatId = 555, messageId = 42) => {
      const toasts: string[] = [];
      return {
        toasts,
        context: {
          action,
          payload,
          chatId,
          messageId,
          answerCallback: async (text?: string) => {
            toasts.push(text ?? "");
          },
        },
      };
    },
  };
}

const ask = (overrides: Record<string, unknown> = {}) => ({
  command: "rm -rf ./build ./dist",
  paths: ["./build", "./dist"],
  cwd: "D:/Game/work-pi/demo",
  toolCallId: "call-1",
  sessionId: "session-1",
  requester: "Pi @ Herdr pane-1",
  ...overrides,
});

test("a phone approval releases the delete exactly once", async () => {
  const h = harness();
  h.telegramTurn();
  const decision = h.approval.request(ask());
  assert.equal(h.sent.length, 1, "the card is sent to the Telegram chat of the turn");

  const first = h.callbackContext("a", "req1");
  assert.equal(await h.approval.handleCallback(first.context), "handled");
  assert.deepEqual(await decision, { handled: true, approved: true, state: "approved" });

  // A repeated press is answered, but cannot release anything a second time.
  const repeat = h.callbackContext("a", "req1");
  assert.equal(await h.approval.handleCallback(repeat.context), "handled");
  assert.match(repeat.toasts[0] ?? "", /已经处理过/);
  assert.equal(h.store.get("req1")?.state, "approved");
  assert.equal(h.store.pending().length, 0);
});

test("a rejection never releases the delete", async () => {
  const h = harness();
  h.telegramTurn();
  const decision = h.approval.request(ask());
  const reject = h.callbackContext("r", "req1");
  await h.approval.handleCallback(reject.context);
  const outcome = await decision;
  assert.equal(outcome.handled, true, "Telegram owned the request");
  assert.equal(outcome.approved, false);
  assert.equal(outcome.state, "rejected");
  assert.match(reject.toasts[0] ?? "", /已拒绝/);
});

test("a local turn keeps the local confirmation and is never routed to Telegram", async () => {
  const h = harness();
  h.approval.observeActivity({ type: "agent-start", activityId: "act-local", source: "local" }, { kind: "instance" });
  assert.deepEqual(await h.approval.request(ask()), { handled: false, approved: false });
  assert.equal(h.sent.length, 0, "nothing was sent for a local turn");
});

test("an unknown origin is not guessed", async () => {
  for (const source of ["autonomous", "unknown", undefined]) {
    const h = harness();
    h.approval.observeActivity({ type: "agent-start", activityId: "act-x", ...(source === undefined ? {} : { source }) }, { kind: "active-turn" });
    assert.deepEqual(await h.approval.request(ask()), { handled: false, approved: false }, `source=${source}`);
    assert.equal(h.sent.length, 0);
  }
  // A Telegram turn without a target is just as unusable as no turn at all.
  const h = harness();
  h.approval.observeActivity({ type: "agent-start", activityId: "act-y", source: "telegram" }, { kind: "active-turn" });
  assert.deepEqual(await h.approval.request(ask()), { handled: false, approved: false });
});

test("a later local turn clears the earlier Telegram turn", async () => {
  const h = harness();
  h.telegramTurn("act-1");
  h.approval.observeActivity({ type: "agent-start", activityId: "act-2", source: "local" }, { kind: "instance" });
  assert.equal(h.approval.currentOrigin(), undefined);
  assert.deepEqual(await h.approval.request(ask()), { handled: false, approved: false });
});

test("answers from another chat, another topic, or an old button are refused", async () => {
  const h = harness();
  h.telegramTurn("act-1", 555, 7);
  const decision = h.approval.request(ask());

  const otherChat = h.callbackContext("a", "req1", 999);
  await h.approval.handleCallback(otherChat.context);
  assert.equal(h.store.get("req1")?.state, "pending", "a foreign chat cannot settle it");
  assert.match(otherChat.toasts[0] ?? "", /归属/);

  // Topic is checked when the bridge exposed it for the card message.
  h.approval.observeUpdate({
    callback_query: { message: { message_id: 42, message_thread_id: 99, chat: { id: 555 } } },
  });
  const otherTopic = h.callbackContext("a", "req1", 555);
  await h.approval.handleCallback(otherTopic.context);
  assert.equal(h.store.get("req1")?.state, "pending", "a foreign topic cannot settle it");
  assert.match(otherTopic.toasts[0] ?? "", /归属/);

  // A button from an unknown request (earlier process generation) is refused.
  const stale = h.callbackContext("a", "req-from-a-previous-run");
  await h.approval.handleCallback(stale.context);
  assert.match(stale.toasts[0] ?? "", /已失效/);

  assert.equal(h.store.get("req1")?.state, "pending", "every refusal left it pending");
  // The card's own topic, as the next update reports it, is accepted: only an
  // answer from the owning chat and topic settles the request.
  h.approval.observeUpdate({
    callback_query: { message: { message_id: 42, message_thread_id: 7, chat: { id: 555 } } },
  });
  await h.approval.handleCallback(h.callbackContext("r", "req1").context);
  assert.equal((await decision).approved, false);
  assert.equal(h.store.get("req1")?.state, "rejected");
});

test("generation and instance mismatches are refused", () => {
  const h = harness();
  h.telegramTurn();
  h.approval.request(ask());
  assert.equal(h.store.answer({ requestId: "req1", answer: "approve", chatId: 555, generation: "gen-0" }).reason, "generation-mismatch");
  assert.equal(h.store.answer({ requestId: "req1", answer: "approve", chatId: 555, instanceId: "other" }).reason, "instance-mismatch");
  assert.equal(h.store.get("req1")?.state, "pending");
});

test("duplicate presses and a concurrent cancel settle consistently", async () => {
  const h = harness();
  h.telegramTurn();
  h.approval.request(ask());
  const both = [
    h.store.answer({ requestId: "req1", answer: "approve", chatId: 555 }),
    h.store.answer({ requestId: "req1", answer: "approve", chatId: 555 }),
  ];
  assert.equal(both.filter((result) => result.settled).length, 1, "exactly one answer wins");

  // Cancel racing an approve: whoever speaks first decides, never both.
  const h2 = harness();
  h2.telegramTurn();
  const decision = h2.approval.request(ask());
  const cancel = h2.store.cancel("req1");
  const approve = h2.store.answer({ requestId: "req1", answer: "approve", chatId: 555 });
  assert.equal(cancel.settled, true);
  assert.equal(approve.settled, false);
  const outcome = await decision;
  assert.equal(outcome.approved, false, "a cancelled request cannot be approved afterwards");
  assert.equal(outcome.state, "cancelled");
});

test("the callback path does not depend on the model queue", async () => {
  const h = harness();
  h.telegramTurn();
  const decision = h.approval.request(ask());
  let resolved = false;
  void decision.then(() => {
    resolved = true;
  });
  const ctx = h.callbackContext("a", "req1");
  await h.approval.handleCallback(ctx.context);
  // The awaiting caller is released by the callback itself: no prompt, no turn.
  assert.equal(resolved, true);
  assert.deepEqual(await decision, { handled: true, approved: true, state: "approved" });
});

test("a changed command or path set cannot reuse an earlier approval", async () => {
  const h = harness();
  h.telegramTurn();
  const first = h.approval.request(ask());
  await h.approval.handleCallback(h.callbackContext("a", "req1").context);
  assert.equal((await first).approved, true);

  h.telegramTurn("act-2");
  const second = h.approval.request(ask({ command: "rm -rf ./src", paths: ["./src"], toolCallId: "call-2" }));
  assert.equal(h.store.get("req2")?.state, "pending", "a new command is a new request");
  assert.notEqual(h.store.get("req1")?.fingerprint, h.store.get("req2")?.fingerprint);
  // The old button cannot answer the new request.
  const oldButton = h.callbackContext("a", "req1");
  await h.approval.handleCallback(oldButton.context);
  assert.equal(h.store.get("req2")?.state, "pending", "the reused button settled nothing");
  await h.approval.handleCallback(h.callbackContext("r", "req2").context);
  assert.equal((await second).approved, false);
});

test("a failed or unknown send stays unapproved and hands over to the terminal", async () => {
  const h = harness();
  h.telegramTurn();
  h.setSendResult({ ok: false, reason: "commit-unknown", message: "no receipt" });
  const decision = await h.approval.request(ask());
  assert.deepEqual(decision, { handled: false, approved: false });
  assert.equal(h.store.get("req1")?.state, "cancelled", "the request is invalidated before falling back");
  // Any card that did land is inert.
  const press = h.callbackContext("a", "req1");
  await h.approval.handleCallback(press.context);
  assert.notEqual(h.store.get("req1")?.state, "approved");
});

test("a throwing send is treated like a failure", async () => {
  const h = harness({
    transport: {
      async send() {
        throw new Error("transport exploded");
      },
    },
  });
  h.telegramTurn();
  assert.deepEqual(await h.approval.request(ask()), { handled: false, approved: false });
  assert.equal(h.store.get("req1")?.state, "cancelled");
});

test("a failed card update never changes the decided state", async () => {
  const h = harness();
  h.telegramTurn();
  const decision = h.approval.request(ask());
  h.setEditResult({ ok: false, reason: "stale-handle", message: "generation moved on" });
  await h.approval.handleCallback(h.callbackContext("r", "req1").context);
  const outcome = await decision;
  assert.equal(outcome.state, "rejected");
  assert.equal(outcome.approved, false);
  assert.equal(h.edits.length, 1, "the update was attempted");
  assert.ok(h.logs.some((line) => line.includes("card update failed")), "and the failure was logged, not thrown");
});

test("timeout, shutdown, and abort all end the wait without approving", async () => {
  const timeout = harness({ timeoutMs: 30_000 });
  timeout.telegramTurn();
  const timedOut = await (async () => {
    const decision = timeout.approval.request(ask());
    timeout.advance(30_000);
    timeout.fireDeadlines();
    return decision;
  })();
  assert.deepEqual(timedOut, { handled: true, approved: false, state: "expired" });
  const late = timeout.callbackContext("a", "req1");
  await timeout.approval.handleCallback(late.context);
  assert.notEqual(timeout.store.get("req1")?.state, "approved", "a late press cannot resurrect it");

  const shutdown = harness();
  shutdown.telegramTurn();
  const pending = shutdown.approval.request(ask());
  shutdown.store.close();
  const closed = await pending;
  assert.equal(closed.approved, false);
  assert.equal(closed.state, "cancelled");
  assert.equal(shutdown.pendingDeadlines(), 0, "no deadline is left armed");
  const afterClose = shutdown.callbackContext("a", "req1");
  await shutdown.approval.handleCallback(afterClose.context);
  assert.equal(shutdown.store.get("req1")?.state, "cancelled");

  const aborted = harness();
  aborted.telegramTurn();
  const controller = new AbortController();
  const decision = aborted.approval.request(ask({ signal: controller.signal }));
  controller.abort();
  const outcome = await decision;
  assert.equal(outcome.approved, false);
  assert.equal(outcome.state, "cancelled");
});

test("a request raised after shutdown is refused", () => {
  const h = harness();
  h.telegramTurn();
  h.store.close();
  const ticket = h.store.create({
    command: "rm -rf x",
    paths: ["x"],
    cwd: ".",
    toolCallId: "t",
    sessionId: "s",
    requester: "r",
    origin: { chatId: 555 },
  });
  assert.equal(ticket, undefined);
});

test("a broken log sink cannot block cleanup or hide the state", async () => {
  const store = new DeleteApprovalStore({
    timeoutMs: 1_000,
    instanceId: "i",
    generation: "g",
    onLog: () => {
      throw new Error("log sink is down");
    },
    armTimeout: (callback) => {
      callback();
      return () => {};
    },
  });
  assert.doesNotThrow(() => store.close());
  const ticket = store.create({
    command: "rm -rf y",
    paths: ["y"],
    cwd: ".",
    toolCallId: "t",
    sessionId: "s",
    requester: "r",
    origin: { chatId: 1 },
  });
  assert.equal(ticket, undefined);
});

test("special characters are escaped and long content routes to the terminal", async () => {
  const h = harness();
  h.telegramTurn();
  const decision = h.approval.request(
    ask({ command: "rm -rf '<img>&'", paths: ['<script>alert("x")</script>'] }),
  );
  const text = h.sent[0]?.view.text ?? "";
  assert.ok(text.includes("&lt;script&gt;"), "markup is escaped in the card");
  assert.ok(!text.includes("<script>"), "no raw markup reaches Telegram");
  await h.approval.handleCallback(h.callbackContext("a", "req1").context);
  assert.equal((await decision).approved, true);

  const long = harness();
  long.telegramTurn();
  const manyPaths = Array.from({ length: 120 }, (_, index) => `./very/deep/directory/number-${index}/file.txt`);
  assert.deepEqual(await long.approval.request(ask({ paths: manyPaths })), { handled: false, approved: false });
  assert.equal(long.sent.length, 0, "an over-long request is never sent truncated");
  assert.equal(long.store.get("req1")?.state, "cancelled");
});

test("card content carries the command, the paths, the origin and the callback budget", async () => {
  const h = harness();
  h.telegramTurn();
  const decision = h.approval.request(ask());
  const view = h.sent[0]!.view;
  assert.match(view.text, /rm -rf \.\/build \.\/dist/);
  assert.match(view.text, /\.\/build/);
  assert.match(view.text, /Pi @ Herdr pane-1/);
  assert.match(view.text, /D:\/Game\/work-pi\/demo/);
  const buttons = view.replyMarkup.inline_keyboard.flat();
  assert.deepEqual(buttons.map((button) => button.text), ["拒绝", "批准本次删除"]);
  for (const button of buttons) {
    assert.ok(
      new TextEncoder().encode(button.callback_data).byteLength <= CALLBACK_DATA_MAX_BYTES,
      "callback data stays inside Telegram's budget",
    );
    assert.ok(!button.callback_data.includes("rm -rf"), "callback data carries no command");
  }
  // The card is delivered with the scope the bridge gave for this turn.
  assert.deepEqual(h.sent[0]!.destination.scope, { kind: "target", target: { chatId: 555, threadId: 7 } });
  await h.approval.handleCallback(h.callbackContext("r", "req1").context);
  await decision;
  const finalView = h.edits[0]?.view;
  assert.equal(finalView?.replyMarkup.inline_keyboard.length, 0, "buttons are removed after the decision");
});

test("the section view is informational and offers no second entry point", async () => {
  const h = harness();
  h.telegramTurn();
  const decision = h.approval.request(ask());
  const { renderDeleteApprovalSection } = await import("../src/delete-approval-bridge.ts");
  const view = renderDeleteApprovalSection(
    h.store.pending().map((request) => ({ requester: request.requester, requestId: request.requestId, command: request.command })),
  );
  assert.match(view.text, /req1/);
  assert.match(view.text, /一个回答入口/);
  assert.equal(view.replyMarkup, undefined, "no buttons in the section view");
  await h.approval.handleCallback(h.callbackContext("r", "req1").context);
  await decision;
});

test("the card renderer refuses content it cannot show in full", () => {
  const h = harness();
  const ticket = h.store.create({
    command: "rm -rf " + "x".repeat(200),
    paths: ["./a"],
    cwd: ".",
    toolCallId: "t",
    sessionId: "s",
    requester: "r",
    origin: { chatId: 1 },
  })!;
  assert.equal(renderDeleteApprovalCard(ticket.request, { state: "pending" }, 64), undefined);
  assert.ok(renderDeleteApprovalCard(ticket.request, { state: "pending" }, 10_000));
});
