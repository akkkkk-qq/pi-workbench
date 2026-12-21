import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { DeliveryProtocol } from "../src/delivery-protocol.ts";
import { GoalEvents, type GoalEvent } from "../src/goal-events.ts";
import type { GoalOrchestrator } from "../src/goal-orchestrator.ts";
import { GoalMonitor } from "../src/goal-monitor.ts";

function goal(overrides: Record<string, unknown> = {}) {
  return {
    id: "g1", title: "Ship it", status: "running", activeRunId: "r1",
    updatedAt: "2026-09-19 00:00:00", reworkCount: 0, maxReworks: 2, ...overrides,
  };
}

/** A monitor whose protocol, orchestrator and outbox are all reachable but inert. */
function monitor(options: {
  notify?: (text: string) => Promise<unknown>;
  deliver?: (id: string) => Promise<unknown>;
  goals?: () => unknown[];
  convergence?: () => { input?: Record<string, unknown>; verdict: { action: string; issue?: string; reason: string } };
  discardStale?: () => void;
  events?: GoalEvents;
  recover?: (id: string) => Promise<unknown>;
  getGoal?: (id: string) => unknown;
  getActiveRun?: () => unknown;
  getActiveRunEvidence?: (id: string) => unknown;
  notifyTimeoutMs?: number;
  pendingRework?: boolean;
  mainReview?: boolean;
  dispatch?: () => Promise<unknown>;
  recovery?: () => Record<string, unknown>;
  recoveryAsync?: () => Promise<Record<string, unknown>>;
  recoveryRelay?: { wake: (id: string, assessment?: unknown) => boolean };
  isHerdr?: boolean;
  herdrGoals?: { reconcile: (id: string) => Promise<unknown> };
} = {}) {
  const protocol = {
    pendingGoals: options.goals ?? (() => []),
    queuedExecutions:()=>[],
    executionOwned: () => false,
    hasPendingRework: () => options.pendingRework ?? false,
    isMainReview: () => options.mainReview ?? false,
    isHerdrGoal: () => options.isHerdr ?? false,
    getGoal: options.getGoal ?? (() => goal()),
    getActiveRun: options.getActiveRun ?? (() => ({ status: "running", workspace: "D:/tmp" })),
    reviewDirectory: () => "review",
    recordRunIssue: () => {},
    getActiveRunEvidence: options.getActiveRunEvidence ?? (() => { throw new Error("当前运行还没有提交产物证据"); }),
  } as unknown as DeliveryProtocol;
  const suppliedConvergence: NonNullable<typeof options.convergence> = options.convergence ??
    (() => ({ verdict: { action: "dead", issue: "terminal", reason: "no run" } }));
  const orchestrator = {
    convergence: () => {
      const result = suppliedConvergence();
      return {
        input: {
          status: "running", hasRunnerReceipt: false, hasStoredRunEvidence: false, hasReviewReceipt: false,
          hasLaunchEvidence: true, hasReviewLaunchEvidence: false, executionOwned: false,
          cancellationProcessState: "unknown", missingReceiptPhases: ["coder"],
          terminationEligible: false, reworkCount: 0, maxReworks: 2,
          ...(result.input ?? {}),
        },
        verdict: { issue: "run_interrupted", ...result.verdict },
      };
    },
    stateRoot: "D:/tmp/state",
    recover: options.recover ?? (async () => {}),
    execute: async () => {},
    dispatch: options.dispatch ?? (async () => {}),
    ...(options.recovery ? { recovery: options.recovery } : {}),
    ...(options.recoveryAsync ? { recoveryAsync: options.recoveryAsync } : {}),
  } as unknown as GoalOrchestrator;
  const events = options.events ?? ({
    discardStale: options.discardStale ?? (() => {}),
    enqueue: () => "outbox-id",
    claim: () => ({ id: "outbox-id", runId: "r1", status: "running" }),
    claimAttention: () => ({ id: "outbox-id", runId: "r1", status: "running" }),
    finish: () => {},
    status: () => [],
  } as unknown as GoalEvents);
  const bounded: [number] | [] = options.notifyTimeoutMs === undefined ? [] : [options.notifyTimeoutMs];
  return new GoalMonitor(protocol, orchestrator, events,
    options.deliver ?? (async () => {}), options.notify ?? (async () => {}), ...bounded,
    undefined, undefined, undefined, options.herdrGoals as never, options.recoveryRelay as never);
}

test('主验收不自动派发业务返工',async()=>{
  let starts=0;
  const m=monitor({goals:()=>[goal({status:'rework'})],pendingRework:true,
    dispatch:async()=>{starts++;}});
  try {await m.tick();assert.equal(starts,0);}
  finally {await m.stop();}
});

/**
 * A goal stale enough for the age gate to be open. The timestamp is a constant, not
 * `Date.now() - 2h`: a goal's `updatedAt` is a stable column value, and a factory that
 * re-minted it per call would open a fresh notice identity on every pass in these tests.
 */
function staleGoal(overrides: Record<string, unknown> = {}) {
  return goal({ updatedAt: "2026-09-19T00:00:00.000Z", ...overrides });
}

/**
 * A real in-memory outbox whose first calls to one method fail the way a locked database does.
 * Only the fault is injected: every state transition the assertions read is genuine.
 */
class FlakyGoalEvents extends GoalEvents {
  #remaining = new Map<"enqueue" | "claim", number>();
  failNext(method: "enqueue" | "claim", times = 1): this {
    this.#remaining.set(method, times);
    return this;
  }
  #maybeFail(method: "enqueue" | "claim"): void {
    const left = this.#remaining.get(method) ?? 0;
    if (left <= 0) return;
    this.#remaining.set(method, left - 1);
    throw Object.assign(new Error("database is locked"), { code: "ERR_SQLITE_ERROR", errcode: 5 });
  }
  override enqueue(goalId: string, runId: string, status: string, kind: GoalEvent["kind"], revision = ""): string {
    this.#maybeFail("enqueue");
    return super.enqueue(goalId, runId, status, kind, revision);
  }
  override claim(id: string, now = Date.now()): GoalEvent | undefined {
    this.#maybeFail("claim");
    return super.claim(id, now);
  }
  override claimAttention(goalId: string, runId: string, status: string, issue: string,
    legacyTags: string[] = [], now = Date.now()): GoalEvent | undefined {
    this.#maybeFail("enqueue");
    // Model a lock after the insert but before the claim: the durable pending row must remain
    // available to the next tick, just as it does with the two-step legacy implementation.
    if ((this.#remaining.get("claim") ?? 0) > 0) {
      super.enqueue(goalId, runId, status, "attention", `v2:${status}:${issue}`);
      this.#maybeFail("claim");
    }
    return super.claimAttention(goalId, runId, status, issue, legacyTags, now);
  }
}

/** Outbox state as plain objects: the raw rows are null-prototype and never deepEqual. */
function outbox(events: GoalEvents, goalId = "g1"): Array<{ kind: string; state: string }> {
  return events.status(goalId).map(row => ({ kind: row.kind, state: row.state }));
}

test("a failing internal read cannot reject from tick() or stop()", async () => {
  const rejections: unknown[] = [];
  const onRejection = (reason: unknown) => { rejections.push(reason); };
  process.on("unhandledRejection", onRejection);
  const logged: string[] = [];
  const originalError = console.error;
  console.error = (message?: unknown) => { logged.push(String(message)); };
  try {
    const subject = monitor({ discardStale: () => { throw new Error("sqlite read exploded"); } });

    // Both settle without rejecting: stop() awaits the guarded promise tick() stored, not the
    // raw #run. Waiting on the raw run made stop() reject, so an unawaited stop() surfaced as
    // an unhandled rejection.
    await Promise.all([subject.tick(), subject.stop()]);
    // Give a stray rejection the turn it needs to surface before the listener is removed.
    await new Promise(resolve => setImmediate(resolve));

    assert.deepEqual(rejections, []);
    assert.ok(logged.some(line => line.includes("sqlite read exploded")), logged.join("\n"));
  } finally {
    process.off("unhandledRejection", onRejection);
    console.error = originalError;
  }
});

test("stop waits for the in-flight pass, so the pipeline closes after it", async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let entered = false;
  const subject = monitor({
    goals: () => [goal()],
    convergence: () => ({ verdict: { action: "needs_human", reason: "尚无退出收据" } }),
    notify: async () => { entered = true; await gate; return { messageIds: [1] }; },
  });

  await subject.start();
  while (!entered) await new Promise(resolve => setTimeout(resolve, 5));

  let stopped = false;
  const stopping = subject.stop().then(() => { stopped = true; });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(stopped, false, "stop must not resolve while a pass is still awaiting");

  release();
  await stopping;
  assert.equal(stopped, true);
});

test("repeated stops share one teardown and a stopped monitor never ticks again", async () => {
  let passes = 0;
  const subject = monitor({ discardStale: () => { passes += 1; } });

  await Promise.all([subject.stop(), subject.stop(), subject.stop()]);
  await subject.tick();
  subject.start();
  await new Promise(resolve => setTimeout(resolve, 20));

  assert.equal(passes, 0, "no pass may run after the monitor was stopped");
});

test("concurrent ticks share one pass over the goals", async () => {
  let passes = 0;
  const subject = monitor({ discardStale: () => { passes += 1; } });

  await Promise.all([subject.tick(), subject.tick(), subject.tick()]);

  assert.equal(passes, 1);
  await subject.stop();
});

test("a stale failure stays one notice when the wording drifts, but a new reason is not swallowed", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const events = new GoalEvents(":memory:");
  const notices: string[] = [];
  // Capture the timestamp once inside the mocked clock: advancing time must age the goal.
  const updatedAt = new Date(Date.now() - 2 * 3600_000).toISOString();
  const stale = () => goal({ status: "cancelling", updatedAt });
  let failure = new Error("SQLITE_BUSY: database is locked");
  const subject = monitor({
    events,
    goals: () => [stale()],
    getGoal: () => stale(),
    convergence: () => ({ verdict: { action: "continue", reason: "等待核实退出" } }),
    recover: async () => { throw failure; },
    notify: async (text) => { notices.push(text); return {}; },
  });
  try {
    await subject.tick();
    assert.equal(notices.length, 1, "the first stale failure must reach the human");
    // (a) identical wording inside the same bucket must not duplicate the notice.
    t.mock.timers.tick(31_000);
    await subject.tick();
    assert.equal(notices.length, 1, "identical wording must not resend every tick");
    // (b) wording that drifts every tick (SQLite variant, row id) must keep one identity.
    failure = new Error("SQLITE_BUSY: database table is locked (row 4711, attempt 99)");
    t.mock.timers.tick(31_000);
    await subject.tick();
    assert.equal(notices.length, 1, "volatile wording must not resend every tick");
    // A genuinely different reason maps to a different label and must still get through.
    failure = new Error("运行已变化，不能恢复过期 run");
    t.mock.timers.tick(31_000);
    await subject.tick();
    assert.equal(notices.length, 2, "a different reason must not be swallowed by the first notice");
  } finally {
    await subject.stop();
    events.close();
  }
});

test("a throwing goal is logged and escalated once, and the tick never rejects", async () => {
  const events = new GoalEvents(":memory:");
  const notices: string[] = [];
  const logged: string[] = [];
  const originalError = console.error;
  console.error = (message?: unknown) => { logged.push(String(message)); };
  const subject = monitor({
    events,
    // Listing the goal twice models the same goal being re-evaluated inside one tick.
    goals: () => [staleGoal(), staleGoal()],
    convergence: () => { throw new Error("Run r1 不存在"); },
    notify: async (text) => { notices.push(text); return {}; },
  });
  try {
    await subject.tick();
    await subject.tick();
    const goalLogs = logged.filter(line => line.includes("goal g1"));
    assert.equal(goalLogs.length, 1, goalLogs.join("\n"));
    assert.equal(notices.length, 1);
    assert.match(notices[0], /无法读取当前目标或运行记录/);
    assert.doesNotMatch(notices[0], /Run r1 不存在|classify_failed|\/recovergoal|\/closegoal/);
  } finally {
    console.error = originalError;
    await subject.stop();
    events.close();
  }
});

test("a failing escalation notice is contained and stays unknown, never pending", async () => {
  const events = new GoalEvents(":memory:");
  const originalError = console.error;
  console.error = () => {};
  let attempts = 0;
  const subject = monitor({
    events,
    goals: () => [staleGoal()],
    convergence: () => { throw new Error("Run r1 不存在"); },
    notify: async () => { attempts += 1; throw new Error("telegram is down"); },
  });
  try {
    await subject.tick();
    // A second pass must not turn the failed send back into a resendable notice.
    await subject.tick();
    assert.equal(attempts, 1);
    const row = events.status("g1")[0];
    assert.equal(row.kind, "attention");
    assert.equal(row.state, "unknown");
  } finally {
    console.error = originalError;
    await subject.stop();
    events.close();
  }
});

test("a persistent failure is one durable notice per state and cause, never a periodic resend", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const events = new GoalEvents(":memory:");
  const notices: string[] = [];
  // Capture the timestamp once inside the mocked clock so later ticks age the goal.
  const updatedAt = new Date(Date.now() - 2 * 3600_000).toISOString();
  const originalError = console.error;
  console.error = () => {};
  const subject = monitor({
    events,
    goals: () => [goal({ updatedAt })],
    convergence: () => { throw new Error("Run r1 不存在"); },
    notify: async (text) => { notices.push(text); return {}; },
  });
  try {
    await subject.tick();
    // Ten ticks (~5 minutes) of the same failure stay silent after the first notice.
    for (let i = 0; i < 10; i += 1) { t.mock.timers.tick(31_000); await subject.tick(); }
    assert.equal(notices.length, 1, "one state and cause must emit at most one notice");
    // Regression: crossing age bucket after age bucket must not re-arm the same failure. The
    // old identity (`status:bucket:tag`) grew with time and re-notified a stuck goal forever.
    t.mock.timers.tick(30 * 60_000);
    await subject.tick();
    t.mock.timers.tick(30 * 60_000);
    await subject.tick();
    assert.equal(notices.length, 1, "a stuck goal must not re-notify every 30 minutes");
  } finally {
    console.error = originalError;
    await subject.stop();
    events.close();
  }
});

test("stable notice identity survives monitor rebuild and database reopen across age buckets", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const root = mkdtempSync(join(tmpdir(), "goal-monitor-reopen-"));
  const path = join(root, "state.db");
  const notices: string[] = [];
  const updatedAt = new Date(Date.now() - 2 * 3600_000).toISOString();
  const make = (events: GoalEvents) => monitor({
    events, goals: () => [goal({ updatedAt })],
    convergence: () => { throw new Error("Run r1 不存在"); },
    notify: async text => { notices.push(text); return {}; },
  });
  const originalError = console.error;
  console.error = () => {};
  try {
    let events = new GoalEvents(path);
    let subject = make(events);
    await subject.tick();
    await subject.stop();
    events.close();

    t.mock.timers.tick(90 * 60_000);
    events = new GoalEvents(path);
    subject = make(events);
    await subject.tick();
    assert.equal(notices.length, 1, "restart and later buckets must reuse the durable notice");
    const row = events.db.prepare("SELECT id,state FROM goal_outbox WHERE kind='attention'").get() as { id: string; state: string };
    assert.equal(JSON.parse(row.id)[3], "v2:running:failure:classify_failed");
    assert.equal(row.state, "success");
    await subject.stop();
    events.close();
  } finally {
    console.error = originalError;
    rmSync(root, { recursive: true, force: true });
  }
});

test("new run, state, and substantive failure class each have a distinct stable notice", async () => {
  const events = new GoalEvents(":memory:");
  const notices: string[] = [];
  let current = staleGoal();
  let failure = new Error("Run r1 不存在");
  const originalError = console.error;
  console.error = () => {};
  const subject = monitor({
    events, goals: () => [current], getGoal: () => current,
    convergence: () => { throw failure; },
    notify: async text => { notices.push(text); return {}; },
  });
  try {
    await subject.tick();
    current = staleGoal({ status: "verifying" });
    await subject.tick();
    current = staleGoal({ status: "running", activeRunId: "r2" });
    await subject.tick();
    failure = new Error("运行已变化，不能恢复过期 run");
    await subject.tick();
    assert.equal(notices.length, 4);
  } finally { console.error = originalError; await subject.stop(); events.close(); }
});

test("legacy bucket success, unknown, and sending rows suppress a v2 resend", async () => {
  const cases = ["success", "unknown", "sending", "expired-sending"] as const;
  for (const state of cases) {
    const events = new GoalEvents(":memory:");
    const notices: string[] = [];
    const id = events.enqueue("g1", "r1", "cancelling", "attention", "cancelling:7:default");
    const old = events.claim(id, state === "expired-sending" ? 1 : Date.now())!;
    if (state === "success" || state === "unknown") events.finish(old, state, {});
    const cancelling = staleGoal({ status: "cancelling" });
    const subject = monitor({
      events, goals: () => [cancelling], getGoal: () => cancelling,
      convergence: () => ({
        input: { status: "cancelling", hasLaunchEvidence: true, cancellationProcessState: "stopped",
          missingReceiptPhases: ["coder"], terminationEligible: true },
        verdict: { action: "needs_human", issue: "cancellation_missing_receipts_terminable", reason: "退出收据缺失" },
      }),
      notify: async text => { notices.push(text); return {}; },
    });
    try {
      await subject.tick();
      assert.equal(notices.length, 0, `${state} must not create a replacement physical send`);
      const rows = events.db.prepare("SELECT state,id FROM goal_outbox WHERE kind='attention'").all() as Array<{state: string; id: string}>;
      assert.equal(rows.length, 1, `${state} must preserve the legacy audit row without a v2 row`);
      assert.equal(rows[0].state, state === "expired-sending" ? "unknown" : state);
    } finally { await subject.stop(); events.close(); }
  }
});

test("concurrent monitors share the atomic legacy-aware attention claim", async () => {
  const root = mkdtempSync(join(tmpdir(), "goal-monitor-concurrent-"));
  const path = join(root, "state.db");
  const a = new GoalEvents(path), b = new GoalEvents(path);
  const notices: string[] = [];
  const stuck = staleGoal({ status: "cancelling" });
  const options = (events: GoalEvents) => ({
    events, goals: () => [stuck], getGoal: () => stuck,
    convergence: () => ({
      input: { status: "cancelling", hasLaunchEvidence: true, cancellationProcessState: "stopped",
        missingReceiptPhases: ["coder"], terminationEligible: true },
      verdict: { action: "needs_human", issue: "cancellation_missing_receipts_terminable", reason: "退出收据缺失" },
    }),
    notify: async (text: string) => { notices.push(text); await new Promise(resolve => setTimeout(resolve, 10)); return {}; },
  });
  const first = monitor(options(a)), second = monitor(options(b));
  try {
    await Promise.all([first.tick(), second.tick()]);
    assert.equal(notices.length, 1);
    assert.equal((a.db.prepare("SELECT count(*) AS n FROM goal_outbox WHERE kind='attention'").get() as {n: number}).n, 1);
  } finally {
    await Promise.all([first.stop(), second.stop()]);
    a.close(); b.close(); rmSync(root, { recursive: true, force: true });
  }
});

test("a cancellation that can never be confirmed asks for a terminate decision, once", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const events = new GoalEvents(":memory:");
  const notices: string[] = [];
  const updatedAt = new Date(Date.now() - 2 * 3600_000).toISOString();
  const subject = monitor({
    events,
    goals: () => [goal({ status: "cancelling", updatedAt })],
    getGoal: () => goal({ status: "cancelling", updatedAt }),
    convergence: () => ({
      input: { status: "cancelling", hasLaunchEvidence: true, cancellationProcessState: "stopped",
        missingReceiptPhases: ["coder"], terminationEligible: true },
      verdict: { action: "needs_human", issue: "cancellation_missing_receipts_terminable",
        reason: "取消仍缺退出收据，但已按进程身份核实 worker 停止" },
    }),
    recover: async () => { throw new Error("停止中，尚未确认进程退出"); },
    notify: async (text) => { notices.push(text); return {}; },
  });
  try {
    await subject.tick();
    t.mock.timers.tick(30 * 60_000);
    await subject.tick();
    assert.equal(notices.length, 1, "the decision request is durable, not periodic");
    // The guidance must name the exit that can actually end this state. `/recovergoal` is the
    // operation that just failed; telling the operator to run it again is a dead end.
    assert.match(notices[0], /\/terminategoal g1/);
  } finally {
    await subject.stop();
    events.close();
  }
});

test("missing cancellation receipts never call recover, but a late complete set reaches cancelled", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const events = new GoalEvents(":memory:");
  const notices: string[] = [];
  let receiptsReady = false;
  let status = "cancelling";
  let recoverCalls = 0;
  let observations = 0;
  const updatedAt = new Date(Date.now() - 2 * 3600_000).toISOString();
  const current = () => goal({ status, updatedAt });
  const subject = monitor({
    events, goals: () => status === "cancelled" ? [] : [current()], getGoal: () => current(),
    convergence: () => {
      observations += 1;
      return receiptsReady ? {
        input: { status: "cancelling", hasLaunchEvidence: true, hasRunnerReceipt: true,
          cancellationProcessState: "stopped", missingReceiptPhases: [], terminationEligible: false },
        verdict: { action: "continue", issue: "cancellation_receipts_ready", reason: "退出收据已齐全" },
      } : {
        input: { status: "cancelling", hasLaunchEvidence: true, cancellationProcessState: "unknown",
          missingReceiptPhases: ["coder"], terminationEligible: false },
        verdict: { action: "needs_human", issue: "cancellation_identity_unknown", reason: "停止状态尚无法核实" },
      };
    },
    recover: async () => { recoverCalls += 1; status = "cancelled"; return current(); },
    notify: async text => { notices.push(text); return {}; },
  });
  try {
    await subject.tick();
    t.mock.timers.tick(60 * 60_000);
    await subject.tick();
    assert.equal(recoverCalls, 0, "missing receipts must not enter the known-throwing recovery path");
    assert.equal(observations, 2, "needs_human must not stop later evidence observation");
    assert.equal(notices.length, 1);
    assert.doesNotMatch(notices[0], /\/terminategoal/);

    receiptsReady = true;
    await subject.tick();
    assert.equal(recoverCalls, 1);
    assert.equal(status, "cancelled");
  } finally { await subject.stop(); events.close(); }
});

test("a lease expiring after cancellation classification cannot trigger recovery without receipts", async () => {
  let recoverCalls = 0;
  const cancelling = staleGoal({ status: "cancelling" });
  const subject = monitor({
    goals: () => [cancelling], getGoal: () => cancelling,
    // convergence() observed an owner and missing receipts, but the protocol's second lease
    // read in check() now returns false. Recovery must follow the evidence snapshot, not race
    // the expired lease into the known-throwing path.
    convergence: () => ({
      input: { status: "cancelling", executionOwned: true, hasLaunchEvidence: true,
        cancellationProcessState: "unknown", missingReceiptPhases: ["coder"] },
      verdict: { action: "continue", issue: "cancellation_waiting", reason: "等待 worker 写退出收据" },
    }),
    recover: async () => { recoverCalls += 1; throw new Error("停止中，尚未确认进程退出"); },
  });
  try {
    await subject.tick();
    assert.equal(recoverCalls, 0, "lease expiry alone must not bypass the missing-receipt classification");
  } finally { await subject.stop(); }
});

test("cancellation guidance never advertises termination for live, unknown, or partial evidence", async () => {
  const scenarios = [
    {
      issue: "cancellation_worker_alive", reason: "worker 仍在运行",
      input: { hasLaunchEvidence: true, hasRunnerReceipt: false,
        cancellationProcessState: "alive", missingReceiptPhases: ["coder"], terminationEligible: false },
      expected: /仍在运行/,
    },
    {
      issue: "cancellation_identity_unknown", reason: "身份尚无法核实",
      input: { hasLaunchEvidence: true, hasRunnerReceipt: false,
        cancellationProcessState: "unknown", missingReceiptPhases: ["coder"], terminationEligible: false },
      expected: /尚未核实/,
    },
    {
      issue: "cancellation_partial_receipts", reason: "已有提交证据，仍缺 Coder 退出收据",
      input: { hasLaunchEvidence: true, hasRunnerReceipt: false, hasStoredRunEvidence: true,
        cancellationProcessState: "stopped", missingReceiptPhases: ["coder"], terminationEligible: false },
      expected: /\/terminategoal 会拒绝/,
    },
  ] as const;
  for (const scenario of scenarios) {
    const events = new GoalEvents(":memory:");
    const notices: string[] = [];
    const cancelling = staleGoal({ status: "cancelling" });
    const subject = monitor({
      events, goals: () => [cancelling], getGoal: () => cancelling,
      convergence: () => ({ input: { status: "cancelling", executionOwned: false,
        reworkCount: 0, maxReworks: 2, ...scenario.input },
        verdict: { action: "needs_human", issue: scenario.issue, reason: scenario.reason } }),
      notify: async text => { notices.push(text); return {}; },
    });
    try {
      await subject.tick();
      assert.equal(notices.length, 1);
      assert.match(notices[0], scenario.expected);
      if (scenario.issue !== "cancellation_partial_receipts") assert.doesNotMatch(notices[0], /\/terminategoal/);
    } finally { await subject.stop(); events.close(); }
  }
});

test("complete cancellation receipts recommend recover when automatic recovery reports an error", async () => {
  const events = new GoalEvents(":memory:");
  const notices: string[] = [];
  const cancelling = staleGoal({ status: "cancelling" });
  const subject = monitor({
    events, goals: () => [cancelling], getGoal: () => cancelling,
    convergence: () => ({
      input: { status: "cancelling", hasLaunchEvidence: true, hasRunnerReceipt: true,
        hasReviewLaunchEvidence: true, hasReviewReceipt: true, executionOwned: false,
        cancellationProcessState: "stopped", missingReceiptPhases: [], terminationEligible: false,
        reworkCount: 0, maxReworks: 2 },
      verdict: { action: "continue", issue: "cancellation_receipts_ready", reason: "退出收据已齐全" },
    }),
    recover: async () => { throw new Error("Cancellation receipt mismatch"); },
    notify: async text => { notices.push(text); return {}; },
  });
  try {
    await subject.tick();
    assert.equal(notices.length, 1);
    assert.match(notices[0], /\/recovergoal g1/);
    assert.doesNotMatch(notices[0], /Cancellation receipt mismatch/);
  } finally { await subject.stop(); events.close(); }
});

test("a locked escalation enqueue is retried on the next tick and notifies exactly once", async () => {
  const events = new FlakyGoalEvents(":memory:").failNext("enqueue");
  const notices: string[] = [];
  const originalError = console.error;
  console.error = () => {};
  const subject = monitor({
    events,
    goals: () => [staleGoal()],
    convergence: () => { throw new Error("Run r1 不存在"); },
    notify: async (text) => { notices.push(text); return {}; },
  });
  try {
    await subject.tick();
    assert.equal(notices.length, 0, "a locked enqueue must not send anything");
    await subject.tick();
    assert.equal(notices.length, 1, "the retry must deliver the durable notice");
    await subject.tick();
    assert.equal(notices.length, 1, "a delivered notice must never be sent again");
    assert.deepEqual(outbox(events), [{ kind: "attention", state: "success" }]);
  } finally { console.error = originalError; await subject.stop(); events.close(); }
});

test("a locked escalation claim is retried on the next tick and notifies exactly once", async () => {
  const events = new FlakyGoalEvents(":memory:").failNext("claim");
  const notices: string[] = [];
  const originalError = console.error;
  console.error = () => {};
  const subject = monitor({
    events,
    goals: () => [staleGoal()],
    convergence: () => { throw new Error("Run r1 不存在"); },
    notify: async (text) => { notices.push(text); return {}; },
  });
  try {
    await subject.tick();
    assert.equal(notices.length, 0, "a locked claim must not send anything this tick");
    assert.deepEqual(outbox(events), [{ kind: "attention", state: "pending" }],
      "the durable row stays claimable for the next tick");
    await subject.tick();
    assert.equal(notices.length, 1);
    await subject.tick();
    assert.equal(notices.length, 1);
    assert.deepEqual(outbox(events), [{ kind: "attention", state: "success" }]);
  } finally { console.error = originalError; await subject.stop(); events.close(); }
});

test("retrying a locked escalation keeps both log lines throttled", async () => {
  const events = new FlakyGoalEvents(":memory:").failNext("enqueue", 3);
  const logged: string[] = [];
  const notices: string[] = [];
  const originalError = console.error;
  console.error = (message?: unknown) => { logged.push(String(message)); };
  const subject = monitor({
    events,
    goals: () => [staleGoal()],
    convergence: () => { throw new Error("Run r1 不存在"); },
    notify: async (text) => { notices.push(text); return {}; },
  });
  try {
    for (let i = 0; i < 3; i += 1) await subject.tick();
    assert.equal(logged.filter(line => line.includes("check failed")).length, 1, logged.join("\n"));
    assert.equal(logged.filter(line => line.includes("attention deferred")).length, 1, logged.join("\n"));
    assert.equal(notices.length, 0, "nothing may be sent while the outbox is locked");
    await subject.tick();
    assert.equal(notices.length, 1, "the fourth tick, past the lock, delivers it");
  } finally { console.error = originalError; await subject.stop(); events.close(); }
});

test("a notify that never settles ends the tick and is recorded as unknown", async () => {
  const events = new GoalEvents(":memory:");
  const originalError = console.error;
  console.error = () => {};
  const never = new Promise<never>(() => {});
  const subject = monitor({
    events,
    goals: () => [staleGoal()],
    convergence: () => { throw new Error("Run r1 不存在"); },
    notify: () => never,
    notifyTimeoutMs: 50,
  });
  try {
    const started = Date.now();
    await subject.tick();
    assert.ok(Date.now() - started < 5_000,
      "a hung send must not hold the shared tick promise, or every later tick would reuse it");
    assert.deepEqual(outbox(events), [{ kind: "attention", state: "unknown" }],
      "an undelivered notice is recorded as unknown, never as delivered");
    // A later tick still runs and still respects the terminal state: no resend is opened.
    await subject.tick();
    assert.deepEqual(outbox(events), [{ kind: "attention", state: "unknown" }]);
  } finally { console.error = originalError; await subject.stop(); events.close(); }
});

test("a hung notify on the convergence path is bounded too", async () => {
  const events = new GoalEvents(":memory:");
  const originalError = console.error;
  console.error = () => {};
  const never = new Promise<never>(() => {});
  const subject = monitor({
    events,
    goals: () => [staleGoal()],
    getGoal: () => staleGoal(),
    convergence: () => ({ verdict: { action: "needs_human", reason: "执行方报阻塞，需要你决定" } }),
    notify: () => never,
    notifyTimeoutMs: 50,
  });
  try {
    const started = Date.now();
    await subject.tick();
    assert.ok(Date.now() - started < 5_000, "needs_human notices are awaited inside the same tick");
    assert.deepEqual(outbox(events), [{ kind: "attention", state: "unknown" }]);
  } finally { console.error = originalError; await subject.stop(); events.close(); }
});

test("blocked 通知说明未通过的检查与返工路径，且不推荐 /recovergoal", async () => {
  const notices: string[] = [];
  const subject = monitor({
    goals: () => [goal({ status: "blocked" })],
    getGoal: () => goal({ status: "blocked" }),
    convergence: () => ({ verdict: { action: "needs_human", issue: "blocked", reason: "执行方报阻塞，需要你决定" } }),
    getActiveRunEvidence: () => ({
      summary: "复核完成",
      checks: [
        { name: "重试副作用", passed: true },
        { name: "尝试日志与收据一致", passed: false },
      ],
    }),
    notify: async text => { notices.push(text); return { messageIds: [7] }; },
  });
  try {
    await subject.tick();
    assert.equal(notices.length, 1);
    const text = notices[0]!;
    // The failing check is named, so the operator knows what to fix.
    assert.match(text, /未通过的检查：尝试日志与收据一致/);
    // recover() throws for blocked, so it must not be advertised as the next step.
    assert.doesNotMatch(text, /可使用 \/recovergoal/);
    assert.match(text, /blocked 不支持 \/recovergoal/);
    assert.match(text, /新开目标/);
  } finally { await subject.stop(); }
});

test("blocked 但没有可读证据时如实说明，而不是编造失败原因", async () => {
  const notices: string[] = [];
  const subject = monitor({
    goals: () => [goal({ status: "blocked" })],
    getGoal: () => goal({ status: "blocked" }),
    convergence: () => ({ verdict: { action: "needs_human", issue: "blocked", reason: "执行方报阻塞，需要你决定" } }),
    notify: async text => { notices.push(text); return { messageIds: [8] }; },
  });
  try {
    await subject.tick();
    assert.equal(notices.length, 1);
    assert.match(notices[0]!, /没有已提交的检查证据/);
    assert.doesNotMatch(notices[0]!, /可使用 \/recovergoal/);
  } finally { await subject.stop(); }
});

function recoveryAssessment(action: string, extra: Record<string, unknown> = {}) {
  return {
    version: 1, goalId: "g1", status: "needs_reconciliation", runId: "r1", runStatus: "running", agent: "pi-runner",
    origin: "initial", workspace: "D:/tmp", action, executable: action === "handoff-check", blockers: [],
    summary: "执行超时，退出收据有效", nextAction: "交可信主 Agent 核查", fingerprint: "fp1", exit: null,
    partialFiles: [], partialFilesSkipped: 0,
    support: { count: 0, max: 2, spentMs: 0, budgetMs: 900_000, cumulativeLimitMs: 1_800_000, remaining: 2 },
    requestTimeoutMs: 900_000, externalEffectSignals: [], ...extra,
  };
}

test("执行超时且停止已核实时交主 Agent 核查，不再承诺“有收据即可继续”", async () => {
  const notices: string[] = [];
  const wakes: string[] = [];
  const interrupted = staleGoal({ status: "needs_reconciliation" });
  const subject = monitor({
    goals: () => [interrupted], getGoal: () => interrupted,
    convergence: () => ({ verdict: { action: "needs_human", issue: "run_interrupted", reason: "状态不确定，需要人工核查" } }),
    recovery: () => recoveryAssessment("handoff-check"),
    recoveryRelay: { wake: (id: string) => { wakes.push(id); return true; } },
    notify: async text => { notices.push(text); return { messageIds: [9] }; },
  });
  try {
    await subject.tick();
    assert.deepEqual(wakes, ["g1"], "可核查中断必须交回可信主 Agent");
    assert.equal(notices.length, 1);
    assert.match(notices[0]!, /执行超时/);
    assert.match(notices[0]!, /交可信主 Agent 核查/);
    assert.doesNotMatch(notices[0]!, /可使用 \/recovergoal/);
  } finally { await subject.stop(); }
});

test("停止未证实时不唤醒主 Agent，并明确说明缺什么", async () => {
  const notices: string[] = [];
  const wakes: string[] = [];
  const interrupted = staleGoal({ status: "needs_reconciliation" });
  const subject = monitor({
    goals: () => [interrupted], getGoal: () => interrupted,
    convergence: () => ({ verdict: { action: "needs_human", issue: "run_interrupted", reason: "状态不确定，需要人工核查" } }),
    recovery: () => recoveryAssessment("await-stop-proof", {
      executable: false, blockers: ["worker 停止未证实：PID 4242 仍在运行"], summary: "超时退出收据有效，但旧执行停止尚未核实",
      nextAction: "保持不确定性，先核实旧执行停止；不能据此登记续作。",
    }),
    recoveryRelay: { wake: (id: string) => { wakes.push(id); return true; } },
    notify: async text => { notices.push(text); return { messageIds: [10] }; },
  });
  try {
    await subject.tick();
    assert.deepEqual(wakes, [], "停止未核实不能交给续作流程");
    assert.equal(notices.length, 1);
    assert.match(notices[0]!, /停止尚未核实/);
    assert.match(notices[0]!, /PID 4242/);
    assert.doesNotMatch(notices[0]!, /可使用 \/recovergoal/);
  } finally { await subject.stop(); }
});

test('明确升级求助独立于旧异常通知，立即发送且重启后不重复', async () => {
  const events = new GoalEvents(':memory:');
  const notices: string[] = [];
  let assessment = recoveryAssessment('await-stop-proof', { executable: false, blockers: ['停止未知'] });
  let interrupted = staleGoal({ status: 'needs_reconciliation' });
  const create = () => monitor({ events, goals: () => [interrupted], getGoal: () => interrupted,
    convergence: () => ({ verdict: { action: 'needs_human', issue: 'run_interrupted', reason: '状态未知' } }),
    recovery: () => assessment, recoveryRelay: { wake: () => true },
    notify: async text => { notices.push(text); return { messageIds: [notices.length] }; } });
  let subject = create();
  try {
    await subject.tick();
    assessment = recoveryAssessment('handoff-check');
    await subject.tick();
    assert.equal(notices.length, 2);
    interrupted = goal({ status: 'needs_reconciliation', updatedAt: new Date().toISOString() });
    assessment = recoveryAssessment('escalated', { summary: '需要用户决定', nextAction: '请确认课程标题', fingerprint: 'decision-fp' });
    await subject.tick();
    assert.equal(notices.length, 3, '用户求助不受旧异常去重和30分钟门槛影响');
    assert.match(notices[2], /确认课程标题/);
    await subject.stop(); subject = create();
    await subject.tick();
    assert.equal(notices.length, 3, '发送记录持久去重，不随监控重建重复');
  } finally { await subject.stop(); events.close(); }
});

test('升级求助发送回执未知时不盲重发', async () => {
  const events = new GoalEvents(':memory:');
  let calls = 0;
  const interrupted = goal({ status: 'needs_reconciliation', updatedAt: new Date().toISOString() });
  const subject = monitor({ events, goals: () => [interrupted], getGoal: () => interrupted,
    convergence: () => ({ verdict: { action: 'needs_human', issue: 'run_interrupted', reason: '状态未知' } }),
    recovery: () => recoveryAssessment('escalated', { fingerprint: 'decision-fp', nextAction: '请确认标题' }),
    notify: async () => { calls++; throw Error('ACK lost'); } });
  try {
    await subject.tick(); await subject.tick();
    assert.equal(calls, 1);
    assert.deepEqual(outbox(events), [{ kind: 'attention', state: 'unknown' }]);
  } finally { await subject.stop(); events.close(); }
});

test('后台核查等待异步探针时，输入回调仍可运行且不调用同步恢复入口',async()=>{
 let syncCalls=0,asyncCalls=0,timerRan=false;
 const m=monitor({goals:()=>[goal({status:'needs_reconciliation'})],
 getGoal:()=>goal({status:'needs_reconciliation'}),
 convergence:()=>({verdict:{action:'needs_human',reason:'timeout'}}),
 recovery:()=>{syncCalls++;return {};},recoveryAsync:async()=>{asyncCalls++;await new Promise(resolve=>setTimeout(resolve,40));assert.equal(timerRan,true);return {};}});
 const timer=setTimeout(()=>{timerRan=true;},5);
 try{await m.tick();assert.ok(asyncCalls>0);assert.equal(syncCalls,0);}finally{clearTimeout(timer);await m.stop();}
});
test('blocked 历史目标的监控与通知不启动中断进程探针',async()=>{
 let calls=0;const m=monitor({goals:()=>[goal({status:'blocked'})],getGoal:()=>goal({status:'blocked'}),
 convergence:()=>({verdict:{action:'needs_human',reason:'blocked'}}),recovery:()=>{calls++;return {};},recoveryAsync:async()=>{calls++;return {};}});
 try{await m.tick();assert.equal(calls,0);}finally{await m.stop();}
});

test('异步进程探针返回前取消目标，旧 tick 不唤醒恢复或通知',async()=>{
 let current=goal(),wakes=0,notices=0;
 const m=monitor({goals:()=>[current],getGoal:()=>current,
 convergence:()=>({verdict:{action:'needs_human',reason:'timeout'}}),
 recoveryAsync:async()=>{await new Promise(resolve=>setTimeout(resolve,10));current=goal({status:'cancelled'});return{action:'handoff-check',executable:true};},
 recoveryRelay:{wake:()=>{wakes++;return true;}},notify:async()=>{notices++;return {};}});
 try{await m.tick();assert.equal(wakes,0);assert.equal(notices,0);}finally{await m.stop();}
});

test('通知内部第二次评估期间取消，不发送旧状态通知',async()=>{
 let current=goal({status:'needs_reconciliation'}),calls=0,sends=0;
 const m=monitor({goals:()=>[current],getGoal:()=>current,
 convergence:()=>({verdict:{action:'needs_human',reason:'timeout'}}),
 recoveryAsync:async()=>{if(++calls===2)current=goal({status:'cancelled'});return{action:'await-stop-proof',executable:false};},
 notify:async()=>{sends++;return {};}});
 try{await m.tick();assert.equal(calls,2);assert.equal(sends,0);}finally{await m.stop();}
});

test("Herdr pane 停在审批界面时提醒一次，而不是保持 running 静默", async () => {
  const events = new GoalEvents(":memory:");
  const notices: string[] = [];
  const blocked = staleGoal({ status: "blocked", blockOrigin: "herdr", observationState: "blocked" });
  const subject = monitor({
    events,
    isHerdr: true,
    goals: () => [blocked],
    getGoal: () => blocked,
    herdrGoals: { reconcile: async () => blocked },
    notify: async text => { notices.push(text); return {}; },
  });
  try {
    await subject.tick();
    await subject.tick();
    assert.equal(notices.length, 1, notices.join("\n"));
    assert.match(notices[0]!, /等待输入或审批/);
    assert.match(notices[0]!, /blocked/);
  } finally { await subject.stop(); events.close(); }
});

test("观察持续无法分类超过 30 分钟才提醒，且不改变目标状态", async () => {
  const events = new GoalEvents(":memory:");
  const notices: string[] = [];
  const since = new Date(Date.now() - 31 * 60_000).toISOString();
  const uncertain = staleGoal({ observationState: "unknown", observationSince: since });
  const subject = monitor({
    events,
    isHerdr: true,
    goals: () => [uncertain],
    getGoal: () => uncertain,
    herdrGoals: { reconcile: async () => uncertain },
    notify: async text => { notices.push(text); return {}; },
  });
  try {
    await subject.tick();
    await subject.tick();
    assert.equal(notices.length, 1, notices.join("\n"));
    assert.match(notices[0]!, /持续无法分类/);
    assert.equal(uncertain.status, "running");
  } finally { await subject.stop(); events.close(); }
});

test("刚出现的未知观察不会立刻提醒", async () => {
  const events = new GoalEvents(":memory:");
  const notices: string[] = [];
  const fresh = staleGoal({ observationState: "unknown", observationSince: new Date().toISOString() });
  const subject = monitor({
    events,
    isHerdr: true,
    goals: () => [fresh],
    getGoal: () => fresh,
    herdrGoals: { reconcile: async () => fresh },
    notify: async text => { notices.push(text); return {}; },
  });
  try { await subject.tick(); assert.equal(notices.length, 0); }
  finally { await subject.stop(); events.close(); }
});
