import { isAgentGone } from "./herdr.ts";
import { isSqliteContention, type WorkTask } from "./store.ts";
import type { TaskCoordinator } from "./tasks.ts";

export interface TaskNotificationSender {
  send(task: WorkTask, state: string): Promise<{ ok: boolean; error?: string }>;
}

export type WatchdogLog = (message: string) => void;

/**
 * A task whose agent is gone fails on every tick. Recording each identical failure
 * wrote a row every 10s forever (35k+ rows observed in one database), so an unchanged
 * error is recorded at most once per cooldown. A changed error is recorded immediately.
 */
const ERROR_COOLDOWN_MS = 300_000;

/**
 * Process-wide registry. The Pi extension host re-imports every module on /reload
 * (jiti, `moduleCache: false`), so a module-level singleton would not see an instance
 * created by an earlier generation — which is exactly how a leaked watchdog survives.
 * `globalThis` is the only scope shared by all generations in one process.
 */
const REGISTRY = Symbol.for("pi-agent-workspace.delivery-watchdog");

/**
 * Everything a later module generation is allowed to use on an earlier generation's
 * instance. Public members only: after a /reload the earlier instance belongs to a
 * different class identity, so reaching into a private member of it throws
 * `TypeError: Receiver must be an instance of class DeliveryWatchdog`.
 */
export interface WatchdogHandle {
  readonly id: number;
  readonly isRunning: boolean;
  /** Idempotent and never rejects, so a handover can safely await it. */
  stop(): Promise<void>;
}

interface WatchdogRegistry {
  seq: number;
  active?: WatchdogHandle;
  /** Serializes takeovers across generations, so two start() calls cannot interleave. */
  gate: Promise<void>;
}

function registry(): WatchdogRegistry {
  const scope = globalThis as unknown as { [REGISTRY]?: Partial<WatchdogRegistry> };
  const state = scope[REGISTRY] ?? {};
  // Heal a registry an older generation of this module left behind: it had neither field.
  state.seq ??= 0;
  state.gate ??= Promise.resolve();
  scope[REGISTRY] = state;
  return state as WatchdogRegistry;
}

/** Runs `operation` once every earlier takeover in this process has settled. */
function exclusive<T>(operation: () => Promise<T>): Promise<T> {
  const state = registry();
  const run = state.gate.then(operation);
  // The chain must not carry a rejection forward, or one failed takeover would poison
  // every takeover after it with the same error.
  state.gate = run.then(() => {}, () => {});
  return run;
}

function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class DeliveryWatchdog implements WatchdogHandle {
  readonly id: number;
  readonly log: WatchdogLog;
  #timer: NodeJS.Timeout | undefined;
  /** The guarded in-flight tick. Never rejects; `tick()` and `stop()` both await this one. */
  #inflight: Promise<void> | undefined;
  #starting: Promise<void> | undefined;
  #stopping: Promise<void> | undefined;
  #stopped = false;
  #repeats = new Map<number, { message: string; at: number; suppressed: number }>();
  /**
   * Tasks whose stale refresh result was already reported. A stale observation is a terminal
   * one (nothing re-runs a settled task), so one line per task per process is enough, and this
   * cannot become a per-tick log flood.
   */
  #staleReports = new Set<number>();

  constructor(
    readonly tasks: TaskCoordinator,
    readonly sender: TaskNotificationSender,
    readonly intervalMs = 10_000,
    log: WatchdogLog = (message) => process.stderr.write(`${message}\n`),
    /** `PI_AGENT_WORKSPACE_WATCHDOG_DEBUG=1` logs every tick, including idle ones. */
    readonly debug: boolean = /^(1|true|yes)$/i.test(process.env.PI_AGENT_WORKSPACE_WATCHDOG_DEBUG ?? ""),
  ) {
    // The sink is injected. A sink that throws must not turn into an unhandled rejection
    // from `tick()` or `stop()`, both of which promise never to reject.
    this.log = (message) => { try { log(message); } catch { /* the sink is not a failure path */ } };
    this.id = ++registry().seq;
  }

  get isRunning(): boolean {
    return !this.#stopped && this.#timer !== undefined;
  }

  /**
   * Takes ownership of the process-wide slot. One instance is one process-wide owner: the
   * returned promise settles once this instance is ticking, so a caller can await the
   * handover instead of assuming it happened. If an earlier generation is still ticking —
   * a reload whose owner was never disposed — it is stopped first, through the public
   * handle, because a private member of another generation's class is not callable here.
   * Repeated and concurrent calls share one takeover.
   */
  start(): Promise<void> {
    return (this.#starting ??= exclusive(async () => {
      const previous = registry().active;
      // The slot must end up owned by this generation or free — never left with a stale one.
      // So the previous owner is released even when this instance was already stopped while
      // the takeover was queued: bailing out first would leave the old timer ticking with
      // nothing left to reclaim it.
      if (previous && previous !== (this as WatchdogHandle)) {
        // Unconditional, and through the public idempotent stop(): an instance that is
        // already stopping still has an in-flight tick, and `isRunning` is false for it too.
        // Testing liveness here would start this instance over a send the previous owner has
        // not finished, and the same notification would go out twice. `stop()` is a no-op
        // promise for an instance that already finished, so this cannot become a wait.
        if (previous.isRunning) {
          this.log(`[watchdog] #${this.id} found watchdog #${previous.id} still ticking in this process (a reload left it behind); disposing it`);
        }
        await previous.stop();
      }
      // stop() may have been called while this takeover was queued behind another one.
      if (this.#stopped) return;
      registry().active = this;
      const timer = setInterval(() => void this.tick(), this.intervalMs);
      timer.unref();
      this.#timer = timer;
      this.log(`[watchdog] #${this.id} started (pid ${process.pid}, interval ${this.intervalMs}ms, active=${registry().active?.id ?? "none"})`);
      void this.tick();
    }));
  }

  /**
   * Idempotent, reliable stop; never rejects. Repeated calls await the same teardown
   * instead of racing it, so it is safe to call from several shutdown paths. It waits for
   * a takeover still in flight and for the in-flight tick: the shutdown path closes the
   * database right after this resolves, and a late tick writing to a closed connection is
   * a fresh uncaught error.
   */
  stop(): Promise<void> {
    return (this.#stopping ??= this.#teardown());
  }

  async #teardown(): Promise<void> {
    const wasRunning = this.#timer !== undefined;
    this.#stopped = true;
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = undefined;
    // The process-wide slot is held until the in-flight tick is completely done — including
    // the write that records a notification this instance already delivered. Releasing it
    // earlier would let a takeover see a free slot and start over that unfinished send.
    //
    // Waiting here is not part of the takeover queue: enqueuing this behind the gate would
    // deadlock against a takeover that is already waiting for this very stop() to finish.
    // It cannot reject for the same reason this method must not: a failure already surfaced
    // through the promise start() returned to its caller.
    await this.#starting?.catch(() => {});
    await this.#inflight;
    // Identity-checked: a later owner must never be cleared by this instance's teardown.
    if (registry().active === (this as WatchdogHandle)) registry().active = undefined;
    if (wasRunning) this.log(`[watchdog] #${this.id} disposed`);
  }

  /**
   * Never rejects. Concurrent calls return the same in-flight task, so a second caller
   * joins the running pass over the candidates instead of starting a duplicate one.
   */
  tick(): Promise<void> {
    if (this.#stopped) return Promise.resolve();
    return (this.#inflight ??= this.#guard(this.#run()));
  }

  /**
   * Stores the run as a promise that is already handled and already past `finally`, so
   * awaiting it — `stop()` does — can neither reject nor observe a tick that is still
   * clearing up.
   */
  async #guard(run: Promise<void>): Promise<void> {
    try {
      await run;
    } catch (error) {
      // An error here must not reach the process as an uncaught exception.
      this.log(`[watchdog] #${this.id} tick failed: ${reason(error)}\n${error instanceof Error ? error.stack ?? "" : ""}`);
    } finally {
      this.#inflight = undefined;
    }
  }

  async #run(): Promise<void> {
    let candidates: WorkTask[];
    try {
      candidates = this.tasks.store.watchdogTasks();
    } catch (error) {
      // A locked database resolves itself; the next tick re-reads the same durable state.
      if (isSqliteContention(error)) {
        this.log(`[watchdog] #${this.id} tick skipped, database busy: ${reason(error)}`);
        return;
      }
      throw error;
    }
    let checked = 0;
    for (const candidate of candidates) {
      if (this.#stopped) return;
      checked += 1;
      try {
        await this.#check(candidate);
      } catch (error) {
        // One unreachable task must not stop the remaining candidates. Unknown errors keep
        // their stack in the log; only contention stays quiet, because it needs no action.
        if (isSqliteContention(error)) this.log(`[watchdog] #${this.id} task #${candidate.id} deferred, database busy: ${reason(error)}`);
        else this.log(`[watchdog] #${this.id} task #${candidate.id} check failed: ${reason(error)}\n${error instanceof Error ? error.stack ?? "" : ""}`);
      }
    }
    if (checked && this.debug) this.log(`[watchdog] #${this.id} tick ok (${checked} candidate${checked === 1 ? "" : "s"})`);
    else if (this.debug) this.log(`[watchdog] #${this.id} tick (no candidates)`);
  }

  async #check(candidate: WorkTask): Promise<void> {
    let task = candidate;
    if (task.status === "running" && task.target) {
      try {
        task = await this.tasks.refresh(task.id);
      } catch (error) {
        const message = reason(error);
        // Log the original failure before touching the database: if the write below is
        // what fails, the cause must still be visible instead of being replaced by it.
        const previous = this.#repeats.get(task.id);
        if (!previous || previous.message !== message || Date.now() - previous.at >= ERROR_COOLDOWN_MS) {
          this.log(`[watchdog] #${this.id} task #${task.id} refresh failed: ${message}`);
        }
        if (isAgentGone(error)) {
          this.#abandon(task, message);
          return;
        }
        this.#record("watchdog_error", `Task #${task.id} refresh failed`, { error: message }, task.id);
        return;
      }
    }

    const state = notificationState(task);
    if (!state || task.notificationState === state) return;
    // This instance may have been disposed while the refresh above was awaited — that is
    // precisely the handover path. The durable state is unchanged, so the instance that
    // owns the slot delivers it; nothing is lost by returning here.
    if (this.#stopped) return;
    let sent: { ok: boolean; error?: string };
    try {
      sent = await this.sender.send(task, state);
    } catch (error) {
      sent = { ok: false, error: reason(error) };
    }
    if (!sent.ok) {
      this.#record("notification_failed", `Task #${task.id} notification failed`, { state, error: sent.error }, task.id);
      return;
    }
    this.tasks.store.setTaskNotificationState(task.id, state);
    this.#record("notified", `Task #${task.id} ${state} notification delivered`, { state }, task.id);
  }

  /**
   * Settles a task whose agent no longer exists. The durable row outlives the Herdr session it
   * points at, so a `running` row can reference a pane that is gone for good — and every later
   * tick would fail identically, forever (one real database accumulated 36k such rows over
   * 7 days, 99% of everything in it). `failed` is the truthful state: nothing can complete this
   * work, and nothing restarts it.
   *
   * The refresh this result came from was started for one specific attempt: this task, still
   * `running`, bound to this target and pane. While it was awaiting Herdr, a cancel, another
   * observable completion, or a re-target by a second process may have won — and an
   * unconditional write here would silently overwrite that newer state. The store re-checks all
   * three columns inside a single UPDATE, so a racing writer cannot slip between check and
   * write; a stale result is dropped instead of applied.
   *
   * `notification_state` is left alone on purpose, so the normal path tells the operator once
   * and the task then stops being a candidate at all.
   */
  #abandon(task: WorkTask, message: string): void {
    let settled: boolean;
    try {
      settled = this.tasks.store.failRunningTask(task.id, { target: task.target, paneId: task.paneId }, message);
    } catch (error) {
      // The row keeps its current state and the next tick tries again: losing the task silently
      // would be worse than one more retry.
      this.log(`[watchdog] #${this.id} could not settle task #${task.id}, whose agent is gone: ${reason(error)}`);
      return;
    }
    if (!settled) {
      // The observation is stale: the task is no longer the running attempt this refresh was
      // started for. The newer state stands, and no `task_abandoned` is recorded for it.
      if (!this.#staleReports.has(task.id)) {
        this.#staleReports.add(task.id);
        this.log(`[watchdog] #${this.id} dropped a stale refresh result for task #${task.id}: it is no longer the same running attempt`);
      }
      return;
    }
    this.log(`[watchdog] #${this.id} task #${task.id} settled as failed: its agent no longer exists (${message})`);
    this.#record("task_abandoned", `Task #${task.id} abandoned: its agent no longer exists`, { error: message }, task.id);
  }

  /** Throttled, contention-tolerant event write. Never throws, so it cannot mask a cause. */
  #record(type: string, summary: string, details: unknown, taskId: number): void {
    const now = Date.now();
    const signature = String((details as { error?: unknown } | undefined)?.error ?? summary);
    const seen = this.#repeats.get(taskId);
    if (seen && seen.message === signature && now - seen.at < ERROR_COOLDOWN_MS) {
      seen.suppressed += 1;
      return;
    }
    this.#repeats.set(taskId, { message: signature, at: now, suppressed: 0 });
    const payload = seen && seen.suppressed ? { ...(details as object), suppressed: seen.suppressed } : details;
    try {
      this.tasks.store.recordEvent(type, summary, payload, taskId);
    } catch (error) {
      this.log(`[watchdog] #${this.id} could not record ${type} for task #${taskId}: ${reason(error)}`);
      return;
    }
    if (seen && seen.suppressed) this.log(`[watchdog] #${this.id} suppressed ${seen.suppressed} unchanged ${type} record(s) for task #${taskId}`);
  }
}

function notificationState(task: WorkTask): string | undefined {
  if (task.status !== "running") return task.status;
  return task.agentState === "blocked" ? "blocked" : undefined;
}
