import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { HerdrError, type HerdrClient } from "../src/herdr.ts";
import { WorkStore, type TaskStatus, type WorkTask } from "../src/store.ts";
import { TaskCoordinator } from "../src/tasks.ts";
import { DeliveryWatchdog, type TaskNotificationSender } from "../src/watchdog.ts";

/**
 * A watchdog over a real store, so what one tick settles is exactly what the next tick sees.
 * The task is `running` and bound to pane `wE:p3`, the shape a Herdr restart leaves behind.
 */
function storeBackedWatchdog(refresh: () => Promise<WorkTask>, sender: TaskNotificationSender) {
  const store = new WorkStore(":memory:");
  const work = store.createTask("Run checks", "pi-path-check");
  store.setTaskStatus(work.id, "running");
  store.setTaskRuntime(work.id, "idle", "wE:p3");
  const watchdog = new DeliveryWatchdog({
    store: {
      watchdogTasks: () => store.watchdogTasks(),
      recordEvent: (type: string, summary: string, details: unknown, taskId?: number) =>
        store.recordEvent(type, summary, details, taskId),
      setTaskStatus: (id: number, status: TaskStatus, result?: string, error?: string) =>
        store.setTaskStatus(id, status, result, error),
      failRunningTask: (id: number, observed: { target: string | null; paneId: string | null }, error: string) =>
        store.failRunningTask(id, observed, error),
      setTaskNotificationState: (id: number, state: string) => { store.setTaskNotificationState(id, state); },
    },
    refresh,
  } as unknown as TaskCoordinator, sender, 60_000, () => {});
  return { store, work, watchdog };
}

/** A promise a test settles by hand, so a refresh can be held open across another write. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

/** Lets the in-flight tick reach the point where it awaits the refresh. */
async function settleMicrotasks(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await new Promise(resolve => setImmediate(resolve));
}

/** The exact failure node:sqlite reports when another process holds the write lock. */
function lockedError(): Error & { code: string; errcode: number } {
  return Object.assign(new Error("database is locked"), { code: "ERR_SQLITE_ERROR", errcode: 5 });
}

function task(overrides: Partial<WorkTask> = {}): WorkTask {
  return {
    id: 1, title: "Run checks", target: "wE:p3", status: "running", result: null, error: null,
    agentState: "idle", paneId: "wE:p3", notificationState: "working",
    createdAt: "2026-09-19 00:00:00", updatedAt: "2026-09-19 00:00:00", ...overrides,
  };
}

type WatchdogModule = typeof import("../src/watchdog.ts");

/**
 * A genuine second module generation, the way `/reload` produces one: the Pi extension host
 * re-imports every module with `moduleCache: false`, so two loads of the same source give two
 * distinct class identities. Instantiating one class twice — what the earlier tests did —
 * cannot cover this, which is how the cross-generation takeover stayed broken.
 */
async function loadWatchdogGeneration(generation: number): Promise<WatchdogModule> {
  const url = new URL(`../src/watchdog.ts?generation=${generation}`, import.meta.url).href;
  return (await import(url)) as WatchdogModule;
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("condition was not reached in time");
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

/** A coordinator whose database can be made to fail on demand. */
function fakeCoordinator(options: {
  candidates?: () => WorkTask[];
  refresh?: () => Promise<WorkTask>;
  record?: (type: string) => void;
} = {}) {
  return {
    store: {
      watchdogTasks: options.candidates ?? (() => []),
      recordEvent: (type: string) => { options.record?.(type); },
      setTaskNotificationState: () => { throw new Error("unexpected write"); },
    },
    refresh: options.refresh ?? (async () => task()),
  } as unknown as TaskCoordinator;
}

test("a locked database skips the tick instead of rejecting it", async () => {
  const logs: string[] = [];
  const watchdog = new DeliveryWatchdog(
    fakeCoordinator({ candidates: () => { throw lockedError(); } }),
    { async send() { return { ok: true }; } },
    10_000,
    message => logs.push(message),
  );

  await watchdog.tick();

  assert.ok(logs.some(line => line.includes("tick skipped, database busy")), logs.join("\n"));
});

test("a lock while recording the failure cannot escape the tick", async () => {
  // The reported crash: refresh fails, then the error handler's own write hits the lock.
  const logs: string[] = [];
  const watchdog = new DeliveryWatchdog(
    fakeCoordinator({
      candidates: () => [task()],
      refresh: async () => { throw new Error("agent target wE:p3 not found"); },
      record: () => { throw lockedError(); },
    }),
    { async send() { return { ok: true }; } },
    10_000,
    message => logs.push(message),
  );

  await watchdog.tick();

  assert.ok(logs.some(line => line.includes("agent target wE:p3 not found")),
    `the original cause must survive the failed write: ${logs.join("\n")}`);
  assert.ok(logs.some(line => line.includes("could not record watchdog_error")), logs.join("\n"));
});

test("an unknown failure on one task does not stop the remaining candidates", async () => {
  const seen: string[] = [];
  const first = task({ id: 1 });
  const second = task({ id: 2, status: "succeeded", notificationState: "working" });
  const logs: string[] = [];
  const watchdog = new DeliveryWatchdog(
    {
      store: {
        watchdogTasks: () => [first, second],
        recordEvent: () => {},
        setTaskNotificationState: (id: number) => { seen.push(`notified#${id}`); },
      },
      refresh: async () => { throw new Error("transport exploded"); },
    } as unknown as TaskCoordinator,
    { async send() { return { ok: true }; } },
    10_000,
    message => logs.push(message),
  );

  await watchdog.tick();

  assert.deepEqual(seen, ["notified#2"]);
  assert.ok(logs.some(line => line.includes("transport exploded")), logs.join("\n"));
});

test("identical repeated failures are recorded once, not every tick", async () => {
  const recorded: string[] = [];
  const logs: string[] = [];
  const watchdog = new DeliveryWatchdog(
    fakeCoordinator({
      candidates: () => [task()],
      refresh: async () => { throw new Error("agent target wE:p3 not found"); },
      record: type => { recorded.push(type); },
    }),
    { async send() { return { ok: true }; } },
    10_000,
    line => logs.push(line),
    false,
  );

  await watchdog.tick();
  await watchdog.tick();
  await watchdog.tick();

  assert.deepEqual(recorded, ["watchdog_error"]);
  assert.equal(logs.filter(line => line.includes("refresh failed")).length, 1);
  assert.equal(logs.filter(line => line.includes("tick ok")).length, 0);
});

test("starting a second watchdog disposes the one a reload left behind", async () => {
  const logs: string[] = [];
  const first = new DeliveryWatchdog(fakeCoordinator(), { async send() { return { ok: true }; } }, 60_000, m => logs.push(m));
  await first.start();
  const second = new DeliveryWatchdog(fakeCoordinator(), { async send() { return { ok: true }; } }, 60_000, m => logs.push(m));

  try {
    await second.start();

    assert.equal(first.isRunning, false);
    assert.equal(second.isRunning, true);
    assert.ok(logs.some(line => line.includes("still ticking in this process")), logs.join("\n"));
  } finally {
    await first.stop();
    await second.stop();
  }
});

test("stop waits for the in-flight tick so no write lands after the database closes", async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const watchdog = new DeliveryWatchdog(
    fakeCoordinator({ candidates: () => [task()], refresh: async () => { await gate; return task({ status: "succeeded" }); } }),
    { async send() { return { ok: true }; } },
    60_000,
    () => {},
  );
  await watchdog.start();
  const ticking = watchdog.tick();
  let stopped = false;
  const stopping = watchdog.stop().then(() => { stopped = true; });

  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(stopped, false, "stop must not resolve while a tick is still awaiting");

  release();
  await stopping;
  await ticking;

  assert.equal(stopped, true);
  assert.equal(watchdog.isRunning, false);
});

test("a reloaded module generation takes over the watchdog the previous one left ticking", async () => {
  const first = await loadWatchdogGeneration(1);
  const second = await loadWatchdogGeneration(2);
  assert.notEqual(first.DeliveryWatchdog, second.DeliveryWatchdog,
    "the two loads must be distinct classes, as after a real /reload");

  const logs: string[] = [];
  const old = new first.DeliveryWatchdog(fakeCoordinator(), { async send() { return { ok: true }; } }, 60_000, m => logs.push(m));
  await old.start();
  const fresh = new second.DeliveryWatchdog(fakeCoordinator(), { async send() { return { ok: true }; } }, 60_000, m => logs.push(m));

  try {
    // Before the fix this threw `TypeError: Receiver must be an instance of class
    // DeliveryWatchdog`: the new generation reached into the old instance's private dispose.
    await fresh.start();

    assert.equal(old.isRunning, false, "the previous generation must be stopped");
    assert.equal(fresh.isRunning, true);
    assert.ok(logs.some(line => line.includes("still ticking in this process")), logs.join("\n"));
  } finally {
    await old.stop();
    await fresh.stop();
  }
});

test("a takeover waits for the previous generation's in-flight tick and delivers the notice once", async () => {
  const first = await loadWatchdogGeneration(1);
  const second = await loadWatchdogGeneration(2);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let entered = false;
  let notified: string | null = "working";
  const sent: string[] = [];
  const blocked = () => task({ status: "running", agentState: "blocked", notificationState: notified });
  const coordinator = (refresh: () => Promise<WorkTask>) => ({
    store: {
      watchdogTasks: () => [blocked()],
      recordEvent: () => {},
      setTaskNotificationState: (_id: number, state: string) => { notified = state; },
    },
    refresh,
  }) as unknown as TaskCoordinator;
  const sender = { async send(_task: WorkTask, state: string) { sent.push(state); return { ok: true }; } };

  const old = new first.DeliveryWatchdog(coordinator(async () => { entered = true; await gate; return blocked(); }), sender, 60_000, () => {});
  await old.start();
  await waitFor(() => entered);

  const fresh = new second.DeliveryWatchdog(coordinator(async () => blocked()), sender, 60_000, () => {});
  const takeover = fresh.start();
  await new Promise(resolve => setTimeout(resolve, 30));

  assert.equal(fresh.isRunning, false, "the new instance must not start while the old tick still runs");
  assert.deepEqual(sent, [], "nothing may be delivered during the handover");

  release();
  await takeover;
  assert.equal(old.isRunning, false);
  assert.equal(fresh.isRunning, true);
  await waitFor(() => sent.length > 0);
  await new Promise(resolve => setTimeout(resolve, 20));

  assert.deepEqual(sent, ["blocked"], "the same notification must be delivered exactly once");
  assert.equal(notified, "blocked");

  await old.stop();
  await fresh.stop();
});

test("a stop during a takeover leaves the new instance stopped and silent", async () => {
  const first = await loadWatchdogGeneration(1);
  const second = await loadWatchdogGeneration(2);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let entered = false;
  // Attributed per instance, so a delivery from the instance stopped mid-takeover is visible
  // as its own failure rather than hiding behind a shared counter.
  const oldSent: string[] = [];
  const freshSent: string[] = [];
  const blocked = () => task({ status: "running", agentState: "blocked", notificationState: "working" });
  const coordinator = (refresh: () => Promise<WorkTask>) => ({
    store: { watchdogTasks: () => [blocked()], recordEvent: () => {}, setTaskNotificationState: () => {} },
    refresh,
  }) as unknown as TaskCoordinator;
  const sender = (into: string[]) => ({ async send(_task: WorkTask, state: string) { into.push(state); return { ok: true }; } });

  const old = new first.DeliveryWatchdog(coordinator(async () => { entered = true; await gate; return blocked(); }), sender(oldSent), 60_000, () => {});
  await old.start();
  await waitFor(() => entered);

  const fresh = new second.DeliveryWatchdog(coordinator(async () => blocked()), sender(freshSent), 60_000, () => {});
  const takeover = fresh.start();
  const stopping = fresh.stop();
  // Only release once the handover is genuinely under way, so this is a race between a stop
  // and a takeover, not between a stop and the previous instance's ordinary tick.
  await waitFor(() => old.isRunning === false);

  release();
  await Promise.all([takeover, stopping]);
  await new Promise(resolve => setTimeout(resolve, 20));

  assert.equal(fresh.isRunning, false, "a stop during the takeover must not leave a timer behind");
  assert.deepEqual(freshSent, [], "an instance stopped during its takeover must never deliver");
  assert.deepEqual(oldSent, [], "the instance being taken over was already stopped, so it must not deliver either");
});

test("a failing internal read cannot reject from tick() or stop()", async () => {
  const rejections: unknown[] = [];
  const onRejection = (reason: unknown) => { rejections.push(reason); };
  process.on("unhandledRejection", onRejection);
  const logs: string[] = [];
  try {
    const watchdog = new DeliveryWatchdog(
      fakeCoordinator({ candidates: () => { throw new Error("sqlite read exploded"); } }),
      { async send() { return { ok: true }; } },
      60_000,
      message => logs.push(message),
    );

    // Both settle without rejecting: stop() awaits the same guarded in-flight promise tick()
    // returned, not the raw run. Before the fix stop() rejected here, so an unawaited stop()
    // surfaced as an unhandled rejection.
    await Promise.all([watchdog.tick(), watchdog.stop()]);
    // Give a stray rejection the turn it needs to surface before the listener is removed.
    await new Promise(resolve => setImmediate(resolve));

    assert.deepEqual(rejections, []);
    assert.ok(logs.some(line => line.includes("sqlite read exploded")), logs.join("\n"));
  } finally {
    process.off("unhandledRejection", onRejection);
  }
});

test("repeated and concurrent starts share one takeover and deliver only once", async () => {
  const store = new WorkStore(":memory:");
  const work = store.createTask("Run checks", "w3:p1");
  store.setTaskStatus(work.id, "succeeded", "done");
  store.setTaskNotificationState(work.id, "working");
  let sends = 0;
  const watchdog = new DeliveryWatchdog(new TaskCoordinator(store, {} as HerdrClient), {
    async send() { sends += 1; return { ok: true }; },
  }, 60_000);

  await Promise.all([watchdog.start(), watchdog.start(), watchdog.start()]);

  assert.equal(watchdog.isRunning, true);
  await waitFor(() => sends === 1);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(sends, 1, "concurrent starts must not run a second pass");

  await Promise.all([watchdog.stop(), watchdog.stop(), watchdog.stop()]);
  assert.equal(watchdog.isRunning, false);

  // A stopped watchdog neither delivers again nor touches its database again.
  await watchdog.tick();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(sends, 1);
  assert.equal(store.getTask(work.id).notificationState, "succeeded");

  store.close();
});

test("a takeover waits for the previous owner's in-flight send, so the notice is delivered once", async () => {
  let releaseSend!: () => void;
  const sendGate = new Promise<void>(resolve => { releaseSend = resolve; });
  // Shared, in-memory stand-in for the durable notification state: the old instance writes it
  // when its send returns and the new instance reads it. A fixed stub would hide a second
  // delivery instead of proving there is none.
  let persisted = "working";
  const delivered: string[] = [];
  const coordinator = () => ({
    store: {
      watchdogTasks: () => [task({ id: 1, status: "succeeded", notificationState: persisted })],
      recordEvent: () => {},
      setTaskNotificationState: (_id: number, state: string) => { persisted = state; },
    },
    refresh: async () => task(),
  }) as unknown as TaskCoordinator;

  const old = new DeliveryWatchdog(coordinator(), {
    async send(_task, state) { delivered.push(`old:${state}`); await sendGate; return { ok: true }; },
  }, 60_000, () => {});
  const fresh = new DeliveryWatchdog(coordinator(), {
    async send(_task, state) { delivered.push(`fresh:${state}`); return { ok: true }; },
  }, 60_000, () => {});

  await old.start();
  await waitFor(() => delivered.length === 1);

  // Not awaited: the whole point is a stop() racing a start() over the same slot.
  const stopping = old.stop();
  let takeoverDone = false;
  const takeover = fresh.start().then(() => { takeoverDone = true; });
  await new Promise(resolve => setTimeout(resolve, 30));

  assert.equal(takeoverDone, false, "the takeover must still be waiting on the old send, not skipped over");
  assert.equal(fresh.isRunning, false, "the new instance must not start while the old send is still in flight");
  assert.deepEqual(delivered, ["old:succeeded"]);

  releaseSend();
  await Promise.all([stopping, takeover]);
  await new Promise(resolve => setTimeout(resolve, 30));

  assert.deepEqual(delivered, ["old:succeeded"], "the same notification must be delivered exactly once");
  assert.equal(persisted, "succeeded");

  await fresh.stop();
});

test("a task whose agent no longer exists is settled instead of being polled forever", async () => {
  const sent: string[] = [];
  const { store, work, watchdog } = storeBackedWatchdog(
    async () => { throw new HerdrError("agent_not_found", "agent target wE:p3 not found"); },
    { async send(_task, state) { sent.push(state); return { ok: true }; } },
  );
  try {
    await watchdog.tick();

    assert.equal(store.getTask(work.id).status, "failed", "the durable row must be settled, not left running");
    assert.match(store.getTask(work.id).error ?? "", /not found/);
    assert.equal(store.eventsForTask(work.id).filter(event => event.type === "task_abandoned").length, 1);

    // The operator hears about it once, and the task then stops being a candidate at all.
    await watchdog.tick();
    assert.deepEqual(sent, ["failed"]);
    await watchdog.tick();
    await watchdog.tick();

    assert.deepEqual(sent, ["failed"], "a settled task must not be notified again");
    assert.deepEqual(store.watchdogTasks(), [], "a settled task must stop being polled");
  } finally { store.close(); }
});

test("a cancel that lands while refresh is in flight is not overwritten by its stale agent_not_found", async () => {
  const gate = deferred<WorkTask>();
  const sent: string[] = [];
  const { store, work, watchdog } = storeBackedWatchdog(() => gate.promise,
    { async send(_task, state) { sent.push(state); return { ok: true }; } });
  try {
    const ticking = watchdog.tick();
    await settleMicrotasks();
    // The human cancels while the old refresh is still awaiting its Herdr answer.
    store.setTaskRuntime(work.id, "cancelled");
    store.setTaskStatus(work.id, "cancelled");
    store.setTaskNotificationState(work.id, "cancelled");
    gate.reject(new HerdrError("agent_not_found", "agent target wE:p3 not found"));
    await ticking;

    assert.equal(store.getTask(work.id).status, "cancelled",
      "a stale refresh result must not overwrite the newer terminal state");
    assert.equal(store.eventsForTask(work.id).filter(event => event.type === "task_abandoned").length, 0,
      "a dropped result must not record task_abandoned");
  } finally { store.close(); }
});

test("a success that lands while refresh is in flight is not overwritten by its stale agent_not_found", async () => {
  const gate = deferred<WorkTask>();
  const { store, work, watchdog } = storeBackedWatchdog(() => gate.promise, { async send() { return { ok: true }; } });
  try {
    const ticking = watchdog.tick();
    await settleMicrotasks();
    // Another flow proves completion while the old refresh is still awaiting its Herdr answer.
    store.setTaskStatus(work.id, "succeeded", "done");
    store.setTaskNotificationState(work.id, "succeeded");
    gate.reject(new HerdrError("agent_not_found", "agent target wE:p3 not found"));
    await ticking;

    assert.equal(store.getTask(work.id).status, "succeeded",
      "a stale refresh result must not turn a completed task into failed");
    assert.equal(store.getTask(work.id).result, "done");
    assert.equal(store.eventsForTask(work.id).filter(event => event.type === "task_abandoned").length, 0);
  } finally { store.close(); }
});

test("a refresh cannot settle the task another process re-targeted while it was awaiting", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-watchdog-retarget-"));
  const store = new WorkStore(join(dir, "tasks.db"));
  // The second connection stands in for the other Pi process sharing this agent directory.
  const other = new DatabaseSync(join(dir, "tasks.db"));
  const gate = deferred<WorkTask>();
  const sent: string[] = [];
  try {
    const work = store.createTask("Run checks", "pi-path-check");
    store.setTaskStatus(work.id, "running");
    store.setTaskRuntime(work.id, "idle", "wE:p3");
    const watchdog = new DeliveryWatchdog({
      store: {
        watchdogTasks: () => store.watchdogTasks(),
        recordEvent: (type: string, summary: string, details: unknown, taskId?: number) =>
          store.recordEvent(type, summary, details, taskId),
        setTaskStatus: (id: number, status: TaskStatus, result?: string, error?: string) =>
          store.setTaskStatus(id, status, result, error),
        failRunningTask: (id: number, observed: { target: string | null; paneId: string | null }, error: string) =>
          store.failRunningTask(id, observed, error),
        setTaskNotificationState: (id: number, state: string) => { store.setTaskNotificationState(id, state); },
      },
      refresh: () => gate.promise,
    } as unknown as TaskCoordinator,
    { async send(_task, state) { sent.push(state); return { ok: true }; } }, 60_000, () => {});

    const ticking = watchdog.tick();
    await settleMicrotasks();
    other.prepare("UPDATE tasks SET target = ?, pane_id = ? WHERE id = ?").run("wN:p9", "wN:p9", work.id);
    gate.reject(new HerdrError("agent_not_found", "agent target wE:p3 not found"));
    await ticking;

    assert.equal(store.getTask(work.id).status, "running",
      "the current attempt must survive an old refresh failing for the previous target");
    assert.equal(store.getTask(work.id).target, "wN:p9");
    assert.equal(store.eventsForTask(work.id).filter(event => event.type === "task_abandoned").length, 0);
  } finally {
    other.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a locked refresh stays running instead of being settled", async () => {
  const { store, work, watchdog } = storeBackedWatchdog(
    async () => { throw lockedError(); },
    { async send() { return { ok: true }; } },
  );
  try {
    await watchdog.tick();
    await watchdog.tick();

    assert.equal(store.getTask(work.id).status, "running",
      "contention is temporary, so it must never settle a task");
    assert.equal(store.eventsForTask(work.id).filter(event => event.type === "task_abandoned").length, 0);
  } finally { store.close(); }
});

test("an unrecognised refresh failure is still retried instead of settling the task", async () => {
  const { store, work, watchdog } = storeBackedWatchdog(
    async () => { throw new Error("herdr transport exploded"); },
    { async send() { return { ok: true }; } },
  );
  try {
    await watchdog.tick();
    await watchdog.tick();
    await watchdog.tick();

    assert.equal(store.getTask(work.id).status, "running",
      "only a permanent condition may settle a task; an unknown failure must stay observable");
  } finally { store.close(); }
});

test("concurrent stops wait for the in-flight tick, so the database closes only after it is done", async () => {
  const store = new WorkStore(":memory:");
  const work = store.createTask("Run checks", "w3:p1");
  store.setTaskStatus(work.id, "running");
  store.setTaskRuntime(work.id, "blocked", "w3:p1");
  store.setTaskNotificationState(work.id, "working");
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let reads = 0;
  const watchdog = new DeliveryWatchdog({
    store: {
      watchdogTasks: () => { reads += 1; return [store.getTask(work.id)]; },
      recordEvent: (type: string, summary: string, details: unknown, taskId?: number) => store.recordEvent(type, summary, details, taskId),
      setTaskNotificationState: (id: number, state: string) => { store.setTaskNotificationState(id, state); },
    },
    refresh: async () => { await gate; return store.getTask(work.id); },
  } as unknown as TaskCoordinator, { async send() { return { ok: true }; } }, 60_000, () => {});

  await watchdog.start();
  await waitFor(() => reads === 1);
  let stopped = 0;
  const stops = [watchdog.stop(), watchdog.stop(), watchdog.stop()].map(promise => promise.then(() => { stopped += 1; }));
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(stopped, 0, "no stop may resolve while the tick is still awaiting");

  release();
  await Promise.all(stops);

  const readsAtStop = reads;
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(reads, readsAtStop, "nothing may touch the database after stop() resolved");

  // Safe to close only because every stop above waited for the same in-flight pass.
  store.close();
});

test("idle after a human reply is not proof of task completion", async () => {
  const store = new WorkStore(":memory:");
  const task = store.createTask("Run checks", "w3:p1");
  store.setTaskStatus(task.id, "running");
  store.setTaskRuntime(task.id, "working", "w3:p1");
  store.setTaskNotificationState(task.id, "working");
  const sent: string[] = [];
  const herdr = {
    async getAgent() { return { state: "idle", paneId: "w3:p1", raw: {} }; },
    async readAgent() { return "All checks passed"; },
  } as unknown as HerdrClient;
  const watchdog = new DeliveryWatchdog(new TaskCoordinator(store, herdr), {
    async send(_task, state) { sent.push(state); return { ok: true }; },
  });

  await watchdog.tick();

  assert.deepEqual(sent, []);
  assert.equal(store.getTask(task.id).status, "running");
  assert.equal(store.getTask(task.id).agentState, "idle");
  store.close();
});

test("watchdog cannot complete a task while prompt submission is pending", async () => {
  const store = new WorkStore(":memory:");
  let settle!: (value: {state: string; output: string}) => void;
  const herdr = {
    delegate: () => new Promise<{state: string; output: string}>(resolve => { settle = resolve; }),
    async getAgent() { return { state: "idle", paneId: "wE:p3", raw: {} }; },
    async readAgent() { return "Old quota error, unrelated to the new task"; },
  } as unknown as HerdrClient;
  const coordinator = new TaskCoordinator(store, herdr);
  const pending = coordinator.delegate("pi-path-check", "Build blog", 60000);
  const sent: string[] = [];
  const watchdog = new DeliveryWatchdog(coordinator, {
    async send(_task, state) { sent.push(state); return { ok: true }; },
  });
  try {
    await watchdog.tick();
    assert.equal(store.getTask(1).status, "running");
    assert.deepEqual(sent, []);
    assert.equal(store.eventsForTask(1).filter(e => e.type === "completed").length, 0);
  } finally {
    settle({ state: "working", output: "Still building" });
    await pending;
    assert.equal(store.getTask(1).status, "running");
    store.close();
  }
});

test("retries a failed delivery without repeating a successful one", async () => {
  const store = new WorkStore(":memory:");
  const task = store.createTask("Run checks", "w3:p1");
  store.setTaskStatus(task.id, "succeeded", "done");
  store.setTaskNotificationState(task.id, "working");
  let attempts = 0;
  const watchdog = new DeliveryWatchdog(
    new TaskCoordinator(store, {} as HerdrClient),
    {
      async send() {
        attempts += 1;
        return attempts === 1 ? { ok: false, error: "offline" } : { ok: true };
      },
    },
  );

  await watchdog.tick();
  await watchdog.tick();
  await watchdog.tick();

  assert.equal(attempts, 2);
  assert.equal(store.getTask(task.id).notificationState, "succeeded");
  assert.equal(store.eventsForTask(task.id).filter((event) => event.type === "notification_failed").length, 1);
  assert.equal(store.eventsForTask(task.id).filter((event) => event.type === "notified").length, 1);
  store.close();
});

test("retries when the delivery sender throws", async () => {
  const store = new WorkStore(":memory:");
  const task = store.createTask("Run checks", "w3:p1");
  store.setTaskStatus(task.id, "succeeded", "done");
  store.setTaskNotificationState(task.id, "working");
  let attempts = 0;
  const watchdog = new DeliveryWatchdog(new TaskCoordinator(store, {} as HerdrClient), {
    async send() {
      attempts += 1;
      if (attempts === 1) throw new Error("transport unavailable");
      return { ok: true };
    },
  });

  await watchdog.tick();
  await watchdog.tick();

  assert.equal(attempts, 2);
  assert.equal(store.getTask(task.id).notificationState, "succeeded");
  store.close();
});
