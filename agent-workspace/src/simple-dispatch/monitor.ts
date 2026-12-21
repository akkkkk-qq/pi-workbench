/**
 * 极简派活的后台监控引擎：
 * 集中管理三层解耦监控（DB-only 租约心跳、单任务 herdr agent wait 事件监听环、低频兜底对账）、
 * 无头进程句柄生命周期、generation 竞态围栏、以及 waiting_review 的 Relay 自动唤醒与降级提醒。
 */
import { setTimeout as sleep } from "node:timers/promises";
import type { HeadlessRunHandle } from "../headless-runner.ts";
import { herdrAgentMeta, isAgentGone, isHerdrAbortError, type HerdrAgent } from "../herdr.ts";
import type { SimpleDispatchTask } from "../simple-dispatch-store.ts";
import { clipText, hashTail, tailLines, taskOrigin } from "./helpers.ts";
import { handleHeadlessExit, reconcileHeadlessTask } from "./lifecycle.ts";
import {
  simpleBlockedSubject,
  simpleReviewSubject,
  type SimpleDispatchContext,
  type TaskWatcher,
} from "./types.ts";

export class SimpleDispatchMonitor {
  readonly #ctx: SimpleDispatchContext;
  #started = false;
  #stopped = false;
  #reconcileTimer: NodeJS.Timeout | undefined;
  #leaseTimer: NodeJS.Timeout | undefined;
  #inflight: Promise<void> | undefined;
  #heartbeatInflight: Promise<void> | undefined;
  readonly #watchers = new Map<string, TaskWatcher>();
  readonly #headlessHandles = new Map<string, HeadlessRunHandle>();
  readonly #generations = new Map<string, number>();
  readonly #draining = new Set<Promise<void>>();
  #lastListErrAt = 0;
  readonly #lastWaitErrAt = new Map<string, number>();

  constructor(ctx: SimpleDispatchContext) {
    this.#ctx = ctx;
  }

  get activeWatcherCount(): number {
    return this.#watchers.size;
  }

  get isStopped(): boolean {
    return this.#stopped;
  }

  getHeadlessHandle(taskId: string): HeadlessRunHandle | undefined {
    return this.#headlessHandles.get(taskId);
  }

  deleteHeadlessHandle(taskId: string): void {
    this.#headlessHandles.delete(taskId);
  }

  #watchMode(): "wait" | "poll" {
    return this.#ctx.policy.watchMode ?? "wait";
  }

  canUseWatchers(): boolean {
    return this.#started
      && !this.#stopped
      && this.#watchMode() === "wait"
      && typeof this.#ctx.deps.herdr.waitAgent === "function";
  }

  #leaseRenewIntervalMs(): number {
    const configured = this.#ctx.deps.leaseRenewMs ?? this.#ctx.policy.leaseRenewMs;
    if (configured !== undefined) return Math.max(1_000, configured);
    return Math.min(20_000, Math.max(1_000, Math.floor(this.#ctx.leaseTtlMs / 3)));
  }

  #reconcileIntervalMs(): number {
    if (this.#watchMode() === "wait" && typeof this.#ctx.deps.herdr.waitAgent === "function") {
      return Math.max(1_000, this.#ctx.deps.reconcileMs ?? this.#ctx.policy.reconcileMs ?? 60_000);
    }
    return Math.max(1_000, this.#ctx.policy.pollMs);
  }

  #waitSliceTimeoutMs(): number {
    return Math.max(1_000, this.#ctx.deps.waitTimeoutMs ?? this.#ctx.policy.waitTimeoutMs ?? 60_000);
  }

  async #sleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (this.#ctx.deps.sleep) {
      await this.#ctx.deps.sleep(ms, signal);
      return;
    }
    await sleep(ms, undefined, { signal, ref: false });
  }

  headlessTimeoutMs(): number {
    return Math.max(5_000, this.#ctx.deps.headlessTimeoutMs ?? this.#ctx.policy.headlessTimeoutMs ?? 900_000);
  }

  launchHeadlessRun(task: SimpleDispatchTask, runId: string, prompt: string): void {
    const prev = this.#headlessHandles.get(task.id);
    if (prev) {
      prev.abort("启动新无头轮次");
      this.#headlessHandles.delete(task.id);
    }
    const handle = this.#ctx.headless.spawn({
      taskId: task.id,
      runId,
      workerKind: task.workerKind,
      cwd: task.cwd,
      prompt,
      stateRoot: this.#ctx.deps.stateRoot,
      timeoutMs: this.headlessTimeoutMs(),
      onExit: (receipt) => {
        const current = this.#headlessHandles.get(task.id);
        if (current === handle) this.#headlessHandles.delete(task.id);
        const taskDone = handleHeadlessExit(this.#ctx, task.id, runId, receipt)
          .catch((error) => { this.#ctx.log(`[simple-dispatch] headless exit handler failed for ${task.id}`, error); })
          .finally(() => { this.#draining.delete(taskDone); });
        this.#draining.add(taskDone);
      },
    });
    this.#headlessHandles.set(task.id, handle);
  }

  /**
   * 启动后台监控（三层解耦）：
   * 1) DB-only 租约心跳（<=20s，0 次 Herdr CLI 调用）：维持 60s SQLite 租约并推进 waiting_review 唤醒重试；
   * 2) 单任务事件 watcher（herdr agent wait）：毫秒级感知 working / blocked / idle / done / 窗格退出；
   * 3) 低频兜底对账（默认 60s）：重启首轮收口与 Herdr 瞬断期间的兜底恢复。
   */
  start(): void {
    if (this.#started) return;
    this.#started = true;
    this.#stopped = false;

    const leaseInterval = this.#leaseRenewIntervalMs();
    this.#leaseTimer = setInterval(() => void this.renewLeases(), leaseInterval);
    this.#leaseTimer.unref?.();

    const reconcileInterval = this.#reconcileIntervalMs();
    this.#reconcileTimer = setInterval(() => void this.tick(), reconcileInterval);
    this.#reconcileTimer.unref?.();

    void this.tick();
  }

  /** 同步停止所有定时器并中止全部活跃 watcher 与无头进程（供同步清理入口与测试使用）。 */
  stop(): void {
    this.#started = false;
    this.#stopped = true;
    if (this.#reconcileTimer) clearInterval(this.#reconcileTimer);
    if (this.#leaseTimer) clearInterval(this.#leaseTimer);
    this.#reconcileTimer = undefined;
    this.#leaseTimer = undefined;

    for (const [taskId, watcher] of this.#watchers.entries()) {
      this.#generations.set(taskId, (this.#generations.get(taskId) ?? 0) + 1);
      watcher.controller.abort();
    }
    this.#watchers.clear();
    for (const handle of this.#headlessHandles.values()) {
      handle.abort("协调器已停止");
    }
    this.#headlessHandles.clear();
  }

  /** 停止监控并在有界时间内排空在途异步任务，避免随后关闭 SQLite 出现 database is not open。 */
  async dispose(drainTimeoutMs = 2_000): Promise<void> {
    this.stop();
    const pending: Promise<void>[] = [];
    if (this.#inflight) pending.push(this.#inflight);
    if (this.#heartbeatInflight) pending.push(this.#heartbeatInflight);
    for (const done of this.#draining) pending.push(done);
    if (pending.length === 0) return;

    const all = Promise.allSettled(pending).then(() => {});
    if (drainTimeoutMs <= 0) {
      await all;
      return;
    }
    await Promise.race([
      all,
      sleep(drainTimeoutMs, undefined, { ref: false }).catch(() => {}),
    ]);
  }

  /** 执行一次 DB-only 租约心跳与 waiting_review 唤醒维护（不调用任何 Herdr CLI）。 */
  renewLeases(): Promise<void> {
    return (this.#heartbeatInflight ??= (async () => {
      try { await this.#runDbHeartbeat(); }
      catch (error) { this.#ctx.log("[simple-dispatch] lease heartbeat failed", error); }
      finally { this.#heartbeatInflight = undefined; }
    })());
  }

  tick(): Promise<void> {
    return (this.#inflight ??= (async () => {
      try { await this.#poll(); }
      catch (error) { this.#ctx.log("[simple-dispatch] watchdog tick failed", error); }
      finally { this.#inflight = undefined; }
    })());
  }

  /** 租约核对与续期：有效租约归属其他活跃实例时礼让不抢占；无租约或租约过期时自动接管。 */
  #acquireOrRenewLease(task: SimpleDispatchTask, now: number): boolean {
    const existingLease = this.#ctx.store.getLease(task.id);
    if (existingLease) {
      return this.#ctx.store.renewLease(task.id, this.#ctx.ownerId, this.#ctx.leaseTtlMs, now);
    }
    if (task.activeRunId) {
      return Boolean(this.#ctx.store.claimLease(task.id, task.activeRunId, this.#ctx.ownerId, this.#ctx.leaseTtlMs, now));
    }
    return true;
  }

  async #runDbHeartbeat(): Promise<SimpleDispatchTask[]> {
    if (this.#stopped) return [];
    const active = this.#ctx.store.listActive();
    const now = this.#ctx.now();
    const wakeRetryMs = this.#ctx.deps.wakeRetryMs ?? 90_000;
    const ownedWatchable: SimpleDispatchTask[] = [];
    const ownedIds = new Set<string>();

    for (const task of active) {
      if (this.#stopped) return [];
      if (!this.#acquireOrRenewLease(task, now)) {
        // 租约被其他存活实例持有：立即摘除本进程可能残留的 watcher，防止脑裂。
        this.cancelWatcher(task.id);
        continue;
      }

      if (task.status === "waiting_review") {
        this.cancelWatcher(task.id);
        await this.ensureReviewWoken(task, now, wakeRetryMs);
        continue;
      }

      if (task.executionMode === "headless") {
        // 无头任务不挂 Herdr watcher，也不计入 Herdr listAgents 轮询；仅在本进程无句柄时检查磁盘回执/PID 兜底。
        if (!this.#headlessHandles.has(task.id)) {
          await reconcileHeadlessTask(this.#ctx, task, now, wakeRetryMs);
        }
        continue;
      }

      ownedIds.add(task.id);
      ownedWatchable.push(task);
      if (this.canUseWatchers()) {
        this.ensureWatcher(task);
      }
    }

    // 清理已终态或不再归本实例持有的残留 watcher。
    for (const taskId of [...this.#watchers.keys()]) {
      if (!ownedIds.has(taskId)) {
        this.cancelWatcher(taskId);
      }
    }
    return ownedWatchable;
  }

  async #poll(): Promise<void> {
    if (this.#stopped) return;
    // 先做 DB-only 租约续期与 waiting_review 唤醒，避免 Herdr 不可达时饿死租约与重试。
    const watchable = await this.#runDbHeartbeat();
    if (this.#stopped || watchable.length === 0) return;

    let liveAgents: HerdrAgent[];
    try {
      liveAgents = await this.#ctx.deps.herdr.listAgents();
    } catch (error) {
      const now = this.#ctx.now();
      if (now - this.#lastListErrAt > 5 * 60_000) {
        this.#lastListErrAt = now;
        this.#ctx.log("[simple-dispatch] herdr agent list failed", error);
      }
      return;
    }
    if (this.#stopped) return;

    const byPane = new Map<string, HerdrAgent>();
    for (const agent of liveAgents) {
      if (agent.paneId) byPane.set(agent.paneId, agent);
    }

    const now = this.#ctx.now();
    const quickFinishMinMs = this.#ctx.deps.quickFinishMinMs ?? 12_000;
    const wakeRetryMs = this.#ctx.deps.wakeRetryMs ?? 90_000;

    for (const snapshotTask of watchable) {
      if (this.#stopped) return;
      // 防止 listAgents 期间任务已被 watcher 或 tell/finish 推进到新轮次或终态。
      const task = this.#ctx.store.get(snapshotTask.id);
      if (!task || (task.status !== "running" && task.status !== "blocked")) {
        this.cancelWatcher(snapshotTask.id);
        continue;
      }
      if (task.round !== snapshotTask.round || task.activeRunId !== snapshotTask.activeRunId) {
        continue;
      }
      if (!this.#acquireOrRenewLease(task, now)) {
        this.cancelWatcher(task.id);
        continue;
      }

      const live = byPane.get(task.paneId);
      if (!live) {
        await this.#handleAgentGone(task, now);
        continue;
      }

      const updated = await this.#handleAgentObservation(task, live, now, quickFinishMinMs, wakeRetryMs);
      if (this.#stopped) return;
      if (updated.status === "running" || updated.status === "blocked") {
        if (this.canUseWatchers()) this.ensureWatcher(updated);
      } else {
        this.cancelWatcher(updated.id);
      }
    }
  }

  async #handleAgentGone(task: SimpleDispatchTask, now: number): Promise<void> {
    if (this.#stopped) return;
    const latest = this.#ctx.store.get(task.id);
    if (!latest || (latest.status !== "running" && latest.status !== "blocked")) return;
    if (latest.round !== task.round || latest.activeRunId !== task.activeRunId) return;
    this.cancelWatcher(latest.id);
    this.#ctx.store.markFailed(latest.id, "Herdr 窗格已关闭或 Agent 已退出", now);
    await this.#ctx.notifySafe(latest, `⚠️ 任务 ${latest.id}（${latest.title}）的 Worker ${latest.workerName} 已退出，请核查结果（不算业务返工）。`);
  }

  async #handleAgentObservation(
    task: SimpleDispatchTask,
    live: HerdrAgent,
    now: number,
    quickFinishMinMs: number,
    wakeRetryMs: number,
  ): Promise<SimpleDispatchTask> {
    if (this.#stopped) return task;
    const meta = herdrAgentMeta(live);
    if (task.terminalId && meta.terminalId && task.terminalId !== meta.terminalId) {
      this.cancelWatcher(task.id);
      const failed = this.#ctx.store.markFailed(task.id, "原窗格终端会话已更换", now);
      await this.#ctx.notifySafe(task, `⚠️ 任务 ${task.id}（${task.title}）所在窗格终端已更换，请核查现场。`);
      return failed;
    }

    const state = live.state ?? "unknown";
    if (state === "working") {
      if (task.status !== "running" || !task.seenWorking || meta.stateChangeSeq !== task.lastStateSeq) {
        return this.#ctx.store.markWorking(task.id, meta.stateChangeSeq ?? null, now);
      }
      return task;
    }

    if (state === "blocked") {
      let snapshot = task.blockedSnapshot ?? "";
      try {
        snapshot = tailLines(await this.#ctx.deps.herdr.readAgent(task.paneId, 40), 14);
      } catch { /* 保留旧快照 */ }
      if (this.#stopped) return task;
      const latest = this.#ctx.store.get(task.id);
      if (!latest || (latest.status !== "running" && latest.status !== "blocked")) return latest ?? task;
      if (latest.round !== task.round || latest.activeRunId !== task.activeRunId) return latest;

      const needNotify = latest.blockedNotifiedRound < latest.round;
      const updated = this.#ctx.store.markBlocked(latest.id, snapshot || "等待确认", meta.stateChangeSeq ?? null, needNotify, now);
      if (needNotify) {
        const preview = snapshot ? `\n\n${clipText(snapshot, 600)}` : "";
        const hint = this.#ctx.deps.channelRouter
          ? this.#ctx.deps.channelRouter.formatBlockedHint(taskOrigin(updated), updated.id)
          : `可直接用 /reply ${updated.id} <回复> 或 /keys ${updated.id} enter`;
        let handledBlockedUi = false;
        if (this.#ctx.deps.onTaskBlocked) {
          try {
            handledBlockedUi = (await this.#ctx.deps.onTaskBlocked(updated, snapshot, hint)) === true;
          } catch (error) {
            this.#ctx.log(`[simple-dispatch] onTaskBlocked hook failed for ${updated.id}`, error);
          }
        }
        if (!handledBlockedUi && !this.#stopped) {
          await this.#ctx.notifySafe(
            updated,
            `⏸️ ${updated.workerName} 卡住等你确认（${updated.id} · ${updated.title}）${preview}\n\n${hint}`,
          );
        }
        if (!this.#stopped) {
          this.#ctx.enqueueRelay(updated, simpleBlockedSubject(updated.id), String(updated.round), `b${updated.round}`);
        }
      }
      return updated;
    }

    if (state === "idle" || state === "done") {
      const seqAdvanced = task.lastStateSeq !== null
        && meta.stateChangeSeq !== undefined
        && meta.stateChangeSeq > task.lastStateSeq;
      let finished = task.seenWorking || seqAdvanced;
      if (!finished && now - task.dispatchedAt >= quickFinishMinMs) {
        try {
          const screenHash = hashTail(await this.#ctx.deps.herdr.readAgent(task.paneId, 40));
          if (task.screenBaselineHash && screenHash !== task.screenBaselineHash) {
            finished = true;
          }
        } catch { /* ignore */ }
      }
      if (this.#stopped) return task;
      if (finished) {
        const latest = this.#ctx.store.get(task.id);
        if (!latest || (latest.status !== "running" && latest.status !== "blocked")) return latest ?? task;
        if (latest.round !== task.round || latest.activeRunId !== task.activeRunId) return latest;
        this.cancelWatcher(latest.id);
        const waiting = this.#ctx.store.markWaitingReview(latest.id, state, meta.stateChangeSeq ?? null, now);
        this.#ctx.computeAndSaveArtifacts(waiting, now);
        await this.ensureReviewWoken(waiting, now, wakeRetryMs);
        return waiting;
      }
    }

    return task;
  }

  cancelWatcher(taskId: string): void {
    this.#generations.set(taskId, (this.#generations.get(taskId) ?? 0) + 1);
    const existing = this.#watchers.get(taskId);
    if (!existing) return;
    this.#watchers.delete(taskId);
    existing.controller.abort();
  }

  ensureWatcher(task: SimpleDispatchTask): void {
    if (!this.canUseWatchers()) return;
    if (task.status !== "running" && task.status !== "blocked") {
      this.cancelWatcher(task.id);
      return;
    }
    const existing = this.#watchers.get(task.id);
    if (
      existing
      && !existing.controller.signal.aborted
      && existing.round === task.round
      && existing.runId === task.activeRunId
    ) {
      return;
    }
    if (existing) this.cancelWatcher(task.id);

    const generation = (this.#generations.get(task.id) ?? 0) + 1;
    this.#generations.set(task.id, generation);
    const controller = new AbortController();
    const watcher: TaskWatcher = {
      taskId: task.id,
      runId: task.activeRunId,
      round: task.round,
      generation,
      controller,
      done: Promise.resolve(),
    };
    this.#watchers.set(task.id, watcher);
    const done = this.#runTaskWatcher(watcher).finally(() => {
      this.#draining.delete(done);
      if (this.#watchers.get(task.id) === watcher) {
        this.#watchers.delete(task.id);
      }
    });
    watcher.done = done;
    this.#draining.add(done);
  }

  /**
   * 单任务三阶段事件监听环（start -> finish <-> unblock），配合 generation + round 双重围栏：
   * - start（!seenWorking）：等 working/blocked，短切片防“刚发完仍是 idle”空转并捕获极快完成；
   * - finish（seenWorking）：等 idle/done/blocked，毫秒级进入 waiting_review 与产物核验；
   * - unblock（blocked）：等 working/idle/done，捕获用户在窗格内直接放行。
   */
  async #runTaskWatcher(watcher: TaskWatcher): Promise<void> {
    const isFenced = (): boolean =>
      this.#started
      && !this.#stopped
      && !watcher.controller.signal.aborted
      && this.#generations.get(watcher.taskId) === watcher.generation;

    const loadFencedTask = (): SimpleDispatchTask | undefined => {
      if (!isFenced()) return undefined;
      const task = this.#ctx.store.get(watcher.taskId);
      if (!task || (task.status !== "running" && task.status !== "blocked")) return undefined;
      if (task.round !== watcher.round || task.activeRunId !== watcher.runId) return undefined;
      const lease = this.#ctx.store.getLease(task.id);
      if (lease && lease.ownerId !== this.#ctx.ownerId && lease.expiresAt > this.#ctx.now()) {
        return undefined;
      }
      return task;
    };

    const quickFinishMinMs = this.#ctx.deps.quickFinishMinMs ?? 12_000;
    const wakeRetryMs = this.#ctx.deps.wakeRetryMs ?? 90_000;
    const waitTimeoutMs = this.#waitSliceTimeoutMs();
    const retryBaseMs = Math.max(10, this.#ctx.deps.waitRetryBaseMs ?? 2_000);
    const retryMaxMs = Math.max(retryBaseMs, this.#ctx.deps.waitRetryMaxMs ?? 30_000);
    let consecutiveErrors = 0;

    while (isFenced()) {
      const task = loadFencedTask();
      if (!task) break;

      let phase: "start" | "finish" | "unblock";
      let until: readonly string[];
      let timeoutMs: number;
      if (task.status === "blocked") {
        phase = "unblock";
        until = ["working", "idle", "done"];
        timeoutMs = waitTimeoutMs;
      } else if (!task.seenWorking) {
        phase = "start";
        until = ["working", "blocked"];
        const elapsed = Math.max(0, this.#ctx.now() - task.dispatchedAt);
        if (elapsed < quickFinishMinMs) {
          const remaining = Math.max(1, quickFinishMinMs - elapsed);
          timeoutMs = task.lastStateSeq !== null ? Math.min(3_000, remaining) : remaining;
        } else {
          timeoutMs = Math.min(waitTimeoutMs, 30_000);
        }
      } else {
        phase = "finish";
        until = ["idle", "done", "blocked"];
        timeoutMs = waitTimeoutMs;
      }

      try {
        const res = await this.#ctx.deps.herdr.waitAgent(task.paneId, {
          until,
          timeoutMs,
          signal: watcher.controller.signal,
        });
        consecutiveErrors = 0;

        const fresh = loadFencedTask();
        if (!fresh) break;

        if (res.matched) {
          const updated = await this.#handleAgentObservation(fresh, res.agent, this.#ctx.now(), quickFinishMinMs, wakeRetryMs);
          if (!isFenced()) break;
          if (updated.status !== "running" && updated.status !== "blocked") break;
          // 防止极端场景下（如 unblock 命中 idle 但未满足完成门控）立刻原地自旋。
          if (
            phase === "unblock"
            && updated.status === "blocked"
            && (res.agent.state === "idle" || res.agent.state === "done")
          ) {
            try { await this.#sleep(Math.min(1_000, retryBaseMs), watcher.controller.signal); }
            catch { break; }
          }
          continue;
        }

        // 正常 timeout 切片：在 start 阶段主动探测一次 getAgent，捕获极快完成（seq 递增或满 12s 屏幕变化）。
        if (phase === "start") {
          try {
            const live = await this.#ctx.deps.herdr.getAgent(fresh.paneId);
            const stillFresh = loadFencedTask();
            if (!stillFresh) break;
            const updated = await this.#handleAgentObservation(stillFresh, live, this.#ctx.now(), quickFinishMinMs, wakeRetryMs);
            if (!isFenced()) break;
            if (updated.status !== "running" && updated.status !== "blocked") break;
          } catch (probeError) {
            if (!isFenced() || isHerdrAbortError(probeError)) break;
            if (isAgentGone(probeError)) {
              const stillFresh = loadFencedTask();
              if (stillFresh) await this.#handleAgentGone(stillFresh, this.#ctx.now());
              break;
            }
          }
        }
      } catch (error) {
        if (!isFenced() || isHerdrAbortError(error) || watcher.controller.signal.aborted) {
          break;
        }
        if (isAgentGone(error)) {
          const fresh = loadFencedTask();
          if (fresh) await this.#handleAgentGone(fresh, this.#ctx.now());
          break;
        }

        consecutiveErrors += 1;
        const now = this.#ctx.now();
        const lastLogged = this.#lastWaitErrAt.get(watcher.taskId) ?? 0;
        if (now - lastLogged > 5 * 60_000) {
          this.#lastWaitErrAt.set(watcher.taskId, now);
          this.#ctx.log(`[simple-dispatch] herdr agent wait failed for ${watcher.taskId}`, error);
        }
        const delay = Math.min(retryMaxMs, retryBaseMs * (2 ** (consecutiveErrors - 1)));
        try {
          await this.#sleep(delay, watcher.controller.signal);
        } catch {
          break;
        }
      }
    }
  }

  async ensureReviewWoken(task: SimpleDispatchTask, now: number, wakeRetryMs: number): Promise<void> {
    if (!this.#ctx.deps.relayInbox) {
      if (!task.wakeFallbackNotified) {
        this.#ctx.store.markWakeFallbackNotified(task.id, now);
        await this.#ctx.notifySafe(task, `🔔 任务 ${task.id}（${task.title}）Worker 已停下，等待验收；回复「验收 ${task.id}」即可检查。`);
      }
      return;
    }

    const subject = simpleReviewSubject(task.id);
    if (task.wakeAttempts === 0) {
      this.#ctx.enqueueRelay(task, subject, String(task.round), `r${task.round}:a1`);
      this.#ctx.store.recordWakeAttempt(task.id, now);
      return;
    }

    if (task.lastWakeAt !== null && now - task.lastWakeAt < wakeRetryMs) return;
    const currentEventId = JSON.stringify(["result", subject, String(task.round), `r${task.round}:a${task.wakeAttempts}`]);
    const latest = this.#ctx.deps.relayInbox.get(currentEventId);
    const stillActiveInRelay = latest && ["pending", "enqueued", "consumed"].includes(latest.state);
    if (stillActiveInRelay) return;

    if (task.wakeAttempts < 3) {
      const nextAttempt = task.wakeAttempts + 1;
      this.#ctx.enqueueRelay(task, subject, String(task.round), `r${task.round}:a${nextAttempt}`);
      this.#ctx.store.recordWakeAttempt(task.id, now);
      return;
    }

    if (!task.wakeFallbackNotified) {
      this.#ctx.store.markWakeFallbackNotified(task.id, now);
      await this.#ctx.notifySafe(
        task,
        `🔔 任务 ${task.id}（${task.title}）Worker 已停下等待验收，自动唤醒暂未完成；回复「验收 ${task.id}」即可继续，不会卡死。`,
      );
    }
  }
}
