import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { HerdrClient, HerdrError, type CommandRunner } from "../src/herdr.ts";
import { RelayInbox } from "../src/relay-inbox.ts";
import { DEFAULT_SIMPLE_DISPATCH_POLICY, readSimpleDispatchPolicy, type SimpleDispatchPolicy } from "../src/simple-dispatch-policy.ts";
import { SimpleDispatchStore } from "../src/simple-dispatch-store.ts";
import { SimpleDispatcher, simpleBlockedSubject, simpleReviewSubject } from "../src/simple-dispatch.ts";

interface FakeAgentRow {
  name: string;
  pane_id: string;
  agent: string;
  agent_status: string;
  cwd: string;
  terminal_id: string;
  state_change_seq: number;
  interactive_ready: boolean;
  screen: string;
}

interface PendingWait {
  readonly target: string;
  readonly until: string[];
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  aborted: boolean;
  emitState(state: string, opts?: { screen?: string; seqDelta?: number; terminalId?: string }): void;
  emitTimeout(): void;
  emitGone(): void;
  emitTransientError(message: string): void;
}

/**
 * 可编程 Herdr 模拟器：拦截 `agent wait`，允许测试精确控制每次 wait 的匹配、超时、消失、
 * 瞬时错误与 AbortSignal 取消，做到零真实等待、100% 确定性验证。
 */
function createProgrammableHerdr(initial: FakeAgentRow[]) {
  const agents = new Map<string, FakeAgentRow>();
  for (const a of initial) agents.set(a.pane_id, { ...a });

  const counts = { list: 0, wait: 0, get: 0, read: 0, prompt: 0, aborted: 0 };
  const pendingQueue: PendingWait[] = [];
  const waiters: Array<{ target?: string; resolve: (pw: PendingWait) => void }> = [];

  const find = (target: string): FakeAgentRow | undefined => {
    if (agents.has(target)) return agents.get(target);
    for (const a of agents.values()) if (a.name === target) return a;
    return undefined;
  };

  const nextWait = (target?: string): Promise<PendingWait> => {
    const idx = pendingQueue.findIndex((p) => !target || p.target === target);
    if (idx >= 0) return Promise.resolve(pendingQueue.splice(idx, 1)[0]!);
    return new Promise((resolve) => {
      waiters.push({ target, resolve });
    });
  };

  const enqueuePending = (pw: PendingWait): void => {
    const idx = waiters.findIndex((w) => !w.target || w.target === pw.target);
    if (idx >= 0) {
      const waiter = waiters.splice(idx, 1)[0]!;
      waiter.resolve(pw);
    } else {
      pendingQueue.push(pw);
    }
  };

  const runner: CommandRunner = {
    async run(_file, args, _timeoutMs, options) {
      const [group, sub] = args;
      if (group === "agent" && sub === "list") {
        counts.list += 1;
        return { stdout: JSON.stringify({ result: { agents: [...agents.values()] } }), stderr: "" };
      }
      if (group === "agent" && sub === "get") {
        counts.get += 1;
        const a = find(args[2]!);
        if (!a) throw new HerdrError("agent_not_found", `agent target ${args[2]} not found`);
        return { stdout: JSON.stringify({ result: { agent: a } }), stderr: "" };
      }
      if (group === "agent" && sub === "read") {
        counts.read += 1;
        const a = find(args[2]!);
        if (!a) throw new HerdrError("agent_not_found", `agent target ${args[2]} not found`);
        return { stdout: a.screen, stderr: "" };
      }
      if (group === "agent" && sub === "prompt") {
        counts.prompt += 1;
        const a = find(args[2]!);
        if (!a) throw new HerdrError("agent_not_found", `agent target ${args[2]} not found`);
        a.screen += `\n> ${args[3]}`;
        return { stdout: JSON.stringify({ result: { ok: true } }), stderr: "" };
      }
      if (group === "agent" && sub === "send-keys") {
        const a = find(args[2]!);
        if (!a) throw new HerdrError("agent_not_found", `agent target ${args[2]} not found`);
        if (args.includes("esc") && a.agent_status === "working") {
          a.agent_status = "idle";
          a.state_change_seq += 1;
        }
        return { stdout: JSON.stringify({ result: { ok: true } }), stderr: "" };
      }
      if (group === "pane" && sub === "send-text") {
        const a = find(args[2]!);
        if (!a) throw new HerdrError("agent_not_found", `pane ${args[2]} not found`);
        a.screen += `\n[text] ${args[3]}`;
        return { stdout: JSON.stringify({ result: { ok: true } }), stderr: "" };
      }
      if (group === "pane" && sub === "send-keys") {
        const a = find(args[2]!);
        if (a && a.agent_status === "blocked" && args.includes("enter")) {
          a.agent_status = "working";
          a.state_change_seq += 1;
        }
        return { stdout: JSON.stringify({ result: { ok: true } }), stderr: "" };
      }
      if (group === "pane" && sub === "close") {
        agents.delete(args[2]!);
        return { stdout: JSON.stringify({ result: { ok: true } }), stderr: "" };
      }
      if (group === "agent" && sub === "wait") {
        counts.wait += 1;
        const target = args[2]!;
        const until: string[] = [];
        let timeoutMs: number | undefined;
        for (let i = 3; i < args.length; i++) {
          if (args[i] === "--until" && args[i + 1]) until.push(args[++i]!);
          else if (args[i] === "--timeout" && args[i + 1]) timeoutMs = Number(args[++i]);
        }
        const signal = options?.signal;
        return await new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
          let settled = false;
          const finish = (fn: () => void) => {
            if (settled) return;
            settled = true;
            signal?.removeEventListener("abort", onAbort);
            fn();
          };
          const makeAbortErr = () => {
            const err = new Error("aborted");
            err.name = "AbortError";
            (err as NodeJS.ErrnoException).code = "ABORT_ERR";
            return err;
          };
          const pw: PendingWait = {
            target,
            until,
            timeoutMs,
            signal,
            aborted: false,
            emitState(state, opts) {
              finish(() => {
                const row = find(target);
                if (!row) {
                  reject(new HerdrError("agent_not_found", `agent target ${target} not found`));
                  return;
                }
                row.agent_status = state;
                if (opts?.screen !== undefined) row.screen = opts.screen;
                if (opts?.seqDelta !== undefined) row.state_change_seq += opts.seqDelta;
                else row.state_change_seq += 1;
                if (opts?.terminalId !== undefined) row.terminal_id = opts.terminalId;
                resolve({
                  stdout: JSON.stringify({ id: "cli:agent:wait", result: { type: "agent_info", agent: { ...row } } }),
                  stderr: "",
                });
              });
            },
            emitTimeout() {
              finish(() => reject(new HerdrError("timeout", "timed out waiting for agent status")));
            },
            emitGone() {
              finish(() => {
                agents.delete(target);
                reject(new HerdrError("agent_not_found", `agent target ${target} not found`));
              });
            },
            emitTransientError(message) {
              finish(() => reject(new HerdrError("pipe_error", message)));
            },
          };
          const onAbort = () => {
            pw.aborted = true;
            counts.aborted += 1;
            finish(() => reject(makeAbortErr()));
          };
          if (signal?.aborted) {
            onAbort();
            return;
          }
          signal?.addEventListener("abort", onAbort, { once: true });
          enqueuePending(pw);
        });
      }
      throw new Error(`Unexpected herdr call: ${args.join(" ")}`);
    },
  };

  return { client: new HerdrClient(runner), agents, counts, nextWait, find };
}

function makeSandbox(prefix: string) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const projectDir = join(root, "project");
  const agentDir = join(root, "agent");
  const stateRoot = join(root, "state");
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(stateRoot, { recursive: true });
  const store = new SimpleDispatchStore(join(stateRoot, "simple-dispatch.db"));
  const relayInbox = new RelayInbox(join(stateRoot, "relay-inbox.db"));
  return {
    root,
    projectDir,
    agentDir,
    stateRoot,
    store,
    relayInbox,
    cleanup() {
      try { store.close(); } catch { /* ignore */ }
      try { relayInbox.close(); } catch { /* ignore */ }
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function waitPolicy(overrides?: Partial<SimpleDispatchPolicy>): SimpleDispatchPolicy {
  return {
    ...DEFAULT_SIMPLE_DISPATCH_POLICY,
    enabled: true,
    watchMode: "wait",
    reconcileMs: 300_000,
    waitTimeoutMs: 60_000,
    ...overrides,
  };
}

async function waitForCondition(predicate: () => boolean, label: string, maxTurns = 80): Promise<void> {
  for (let i = 0; i < maxTurns; i++) {
    if (predicate()) return;
    await new Promise((r) => setImmediate(r));
  }
  assert.fail(`等待条件超时：${label}`);
}

test("readSimpleDispatchPolicy 解析 watchMode/reconcileMs/leaseRenewMs/waitTimeoutMs 并默认启用 wait", () => {
  const dir = mkdtempSync(join(tmpdir(), "sd-policy-"));
  const cfgPath = join(dir, "workbench.json");
  try {
    writeFileSync(cfgPath, JSON.stringify({ dispatch: { mode: "simple" } }), "utf8");
    const def = readSimpleDispatchPolicy(cfgPath);
    assert.equal(def.watchMode, "wait");
    assert.equal(def.reconcileMs, 60_000);
    assert.equal(def.waitTimeoutMs, 60_000);
    assert.equal(def.leaseRenewMs, undefined);

    writeFileSync(cfgPath, JSON.stringify({
      dispatch: { mode: "simple", watchMode: "poll", reconcileMs: 45_000, leaseRenewMs: 15_000, waitTimeoutMs: 30_000 },
    }), "utf8");
    const custom = readSimpleDispatchPolicy(cfgPath);
    assert.equal(custom.watchMode, "poll");
    assert.equal(custom.reconcileMs, 45_000);
    assert.equal(custom.leaseRenewMs, 15_000);
    assert.equal(custom.waitTimeoutMs, 30_000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("主路径：dispatch 后由 agent wait 事件驱动进入 waiting_review，不触发 listAgents 轮询", async () => {
  const box = makeSandbox("sd-wait-happy-");
  try {
    let clock = 1_700_000_000_000;
    const fake = createProgrammableHerdr([{
      name: "claude-1",
      pane_id: "w1:p10",
      agent: "claude",
      agent_status: "idle",
      cwd: box.projectDir,
      terminal_id: "term_10",
      state_change_seq: 5,
      interactive_ready: true,
      screen: "ready",
    }]);
    const dispatcher = new SimpleDispatcher({
      store: box.store,
      herdr: fake.client,
      policy: waitPolicy(),
      stateRoot: box.stateRoot,
      agentDir: box.agentDir,
      defaultCwd: () => box.projectDir,
      relayInbox: box.relayInbox,
      now: () => clock,
    });
    dispatcher.start();
    try {
      const dispatched = await dispatcher.dispatch({
        task: "在项目中写入 output.txt",
        kind: "coding",
        cwd: box.projectDir,
        deliver: "file",
        deliverFile: "output.txt",
      });
      const listAfterDispatch = fake.counts.list;

      // Phase start: 监听 working / blocked
      const w1 = await fake.nextWait("w1:p10");
      assert.deepEqual(w1.until, ["working", "blocked"]);
      clock += 500;
      w1.emitState("working");

      // Phase finish: 监听 idle / done / blocked
      const w2 = await fake.nextWait("w1:p10");
      assert.deepEqual(w2.until, ["idle", "done", "blocked"]);
      assert.equal(box.store.get(dispatched.task.id)?.seenWorking, true);

      writeFileSync(join(box.projectDir, "output.txt"), "hello path-a", "utf8");
      clock += 2_000;
      w2.emitState("idle");

      await waitForCondition(
        () => box.store.get(dispatched.task.id)?.status === "waiting_review",
        "任务应立即进入 waiting_review",
      );
      assert.equal(fake.counts.list, listAfterDispatch, "事件驱动路径不应触发额外 herdr agent list");
      assert.equal(dispatcher.activeWatcherCount, 0, "进入 waiting_review 后应自动退出 watcher");

      const run = box.store.activeRun(dispatched.task.id);
      assert.ok(run?.freshArtifactsJson?.includes("output.txt"), "应已计算新鲜产物清单");
      const pendingEvents = box.relayInbox.listPending();
      assert.ok(pendingEvents.some((e) => e.subject === simpleReviewSubject(dispatched.task.id)));
    } finally {
      await dispatcher.dispose();
    }
  } finally {
    box.cleanup();
  }
});

test("假空闲防误判与极快完成（seq 递增 / 满 12s 屏幕变化）", async () => {
  const box = makeSandbox("sd-wait-fast-");
  try {
    let clock = 1_700_000_000_000;
    const fake = createProgrammableHerdr([{
      name: "claude-1",
      pane_id: "w1:p11",
      agent: "claude",
      agent_status: "idle",
      cwd: box.projectDir,
      terminal_id: "term_11",
      state_change_seq: 10,
      interactive_ready: true,
      screen: "initial prompt",
    }]);
    const dispatcher = new SimpleDispatcher({
      store: box.store,
      herdr: fake.client,
      policy: waitPolicy(),
      stateRoot: box.stateRoot,
      agentDir: box.agentDir,
      defaultCwd: () => box.projectDir,
      relayInbox: box.relayInbox,
      quickFinishMinMs: 12_000,
      now: () => clock,
    });
    dispatcher.start();
    try {
      const dispatched = await dispatcher.dispatch({
        task: "快速任务",
        kind: "coding",
        cwd: box.projectDir,
      });

      // 1) 刚派发 1s 后 start 切片超时，窗格仍是 idle 且 seq 未变 -> 保持 running，不误判完成
      const w1 = await fake.nextWait("w1:p11");
      assert.deepEqual(w1.until, ["working", "blocked"]);
      clock += 1_000;
      w1.emitTimeout();

      const w2 = await fake.nextWait("w1:p11");
      assert.equal(box.store.get(dispatched.task.id)?.status, "running");

      // 2) 满 12s 且屏幕输出变化（即使 seq 未递增）-> 兜底识别为完成并进入 waiting_review
      clock += 12_000;
      fake.agents.get("w1:p11")!.screen = "initial prompt\nDone: all checks passed";
      w2.emitTimeout();

      await waitForCondition(
        () => box.store.get(dispatched.task.id)?.status === "waiting_review",
        "满 quickFinishMinMs 且屏幕变化后应进入 waiting_review",
      );
      assert.equal(dispatcher.activeWatcherCount, 0);
    } finally {
      await dispatcher.dispose();
    }
  } finally {
    box.cleanup();
  }
});

test("blocked -> worker_tell 解除阻塞 -> 重挂 watcher -> 正常完工", async () => {
  const box = makeSandbox("sd-wait-blocked-");
  try {
    let clock = 1_700_000_000_000;
    const notices: string[] = [];
    const fake = createProgrammableHerdr([{
      name: "claude-1",
      pane_id: "w1:p12",
      agent: "claude",
      agent_status: "idle",
      cwd: box.projectDir,
      terminal_id: "term_12",
      state_change_seq: 1,
      interactive_ready: true,
      screen: "ready",
    }]);
    const dispatcher = new SimpleDispatcher({
      store: box.store,
      herdr: fake.client,
      policy: waitPolicy(),
      stateRoot: box.stateRoot,
      agentDir: box.agentDir,
      defaultCwd: () => box.projectDir,
      relayInbox: box.relayInbox,
      notifyText: async (text) => { notices.push(text); },
      now: () => clock,
    });
    dispatcher.start();
    try {
      const dispatched = await dispatcher.dispatch({ task: "需要确认的改动", kind: "coding", cwd: box.projectDir });
      const wStart = await fake.nextWait("w1:p12");
      wStart.emitState("blocked", { screen: "Proceed with migration? [y/N]" });

      // 进入 blocked 后应发通知、入队 simple-blocked 并切入 unblock 监听
      const wUnblock = await fake.nextWait("w1:p12");
      assert.deepEqual(wUnblock.until, ["working", "idle", "done"]);
      assert.equal(box.store.get(dispatched.task.id)?.status, "blocked");
      assert.equal(notices.length, 1);
      assert.ok(box.relayInbox.listPending().some((e) => e.subject === simpleBlockedSubject(dispatched.task.id)));

      // worker_tell 回复 y -> 必须先中止 wUnblock 再挂新一轮 watcher
      clock += 1_000;
      await dispatcher.tell({ taskId: dispatched.task.id, message: "y" });
      assert.equal(wUnblock.aborted, true, "worker_tell 应先中止旧 blocked watcher");

      const wAfterTell = await fake.nextWait("w1:p12");
      wAfterTell.emitState("working");
      const wFinish = await fake.nextWait("w1:p12");
      wFinish.emitState("idle");

      await waitForCondition(
        () => box.store.get(dispatched.task.id)?.status === "waiting_review",
        "tell 恢复后完工应进入 waiting_review",
      );
    } finally {
      await dispatcher.dispose();
    }
  } finally {
    box.cleanup();
  }
});

test("轮次围栏：worker_tell / rework / cancel 中止旧 watcher 且忽略迟到事件", async () => {
  const box = makeSandbox("sd-wait-fence-");
  try {
    let clock = 1_700_000_000_000;
    const fake = createProgrammableHerdr([{
      name: "claude-1",
      pane_id: "w1:p13",
      agent: "claude",
      agent_status: "idle",
      cwd: box.projectDir,
      terminal_id: "term_13",
      state_change_seq: 1,
      interactive_ready: true,
      screen: "ready",
    }]);
    const dispatcher = new SimpleDispatcher({
      store: box.store,
      herdr: fake.client,
      policy: waitPolicy(),
      stateRoot: box.stateRoot,
      agentDir: box.agentDir,
      defaultCwd: () => box.projectDir,
      relayInbox: box.relayInbox,
      now: () => clock,
    });
    dispatcher.start();
    try {
      const dispatched = await dispatcher.dispatch({ task: "围栏测试", kind: "coding", cwd: box.projectDir });
      const wRound1 = await fake.nextWait("w1:p13");
      wRound1.emitState("working");
      const wFinish1 = await fake.nextWait("w1:p13");

      // 打断并改方向（interrupt=true）：旧 finish watcher 必须先被中止，不能把 esc 造成的短暂 idle 误判为 waiting_review
      clock += 1_000;
      await dispatcher.tell({ taskId: dispatched.task.id, message: "改成输出 JSON", interrupt: true });
      assert.equal(wFinish1.aborted, true);
      assert.equal(box.store.get(dispatched.task.id)?.status, "running");
      assert.equal(box.store.get(dispatched.task.id)?.round, 2);

      const wRound2 = await fake.nextWait("w1:p13");
      wRound2.emitState("working");
      const wFinish2 = await fake.nextWait("w1:p13");

      // 主动取消：立即中止 watcher 且终态为 cancelled
      clock += 1_000;
      await dispatcher.finish({ taskId: dispatched.task.id, action: "cancel", summary: "用户终止" });
      assert.equal(wFinish2.aborted, true);
      assert.equal(box.store.get(dispatched.task.id)?.status, "cancelled");
      assert.equal(dispatcher.activeWatcherCount, 0);
    } finally {
      await dispatcher.dispose();
    }
  } finally {
    box.cleanup();
  }
});

test("窗格消失 (agent_not_found) 与终端更换立即标 failed 且不占业务返工次数", async () => {
  const box = makeSandbox("sd-wait-gone-");
  try {
    let clock = 1_700_000_000_000;
    const notices: string[] = [];
    const fake = createProgrammableHerdr([
      {
        name: "claude-1",
        pane_id: "w1:p14",
        agent: "claude",
        agent_status: "idle",
        cwd: box.projectDir,
        terminal_id: "term_14",
        state_change_seq: 1,
        interactive_ready: true,
        screen: "ready",
      },
      {
        name: "claude-2",
        pane_id: "w1:p15",
        agent: "claude",
        agent_status: "idle",
        cwd: box.projectDir,
        terminal_id: "term_15",
        state_change_seq: 1,
        interactive_ready: true,
        screen: "ready",
      },
    ]);
    const dispatcher = new SimpleDispatcher({
      store: box.store,
      herdr: fake.client,
      policy: waitPolicy(),
      stateRoot: box.stateRoot,
      agentDir: box.agentDir,
      defaultCwd: () => box.projectDir,
      notifyText: async (text) => { notices.push(text); },
      now: () => clock,
    });
    dispatcher.start();
    try {
      const t1 = await dispatcher.dispatch({ task: "任务一", worker: "claude-1", cwd: box.projectDir });
      const w1 = await fake.nextWait("w1:p14");
      w1.emitGone();

      await waitForCondition(() => box.store.get(t1.task.id)?.status === "failed", "t1 应标 failed");
      assert.equal(box.store.get(t1.task.id)?.reworkCount, 0);
      assert.equal(box.store.getLease(t1.task.id), undefined, "failed 后应释放租约");

      const t2 = await dispatcher.dispatch({ task: "任务二", worker: "claude-2", cwd: box.projectDir });
      const w2 = await fake.nextWait("w1:p15");
      w2.emitState("working", { terminalId: "term_replaced" });

      await waitForCondition(() => box.store.get(t2.task.id)?.status === "failed", "t2 终端更换应标 failed");
      assert.equal(box.store.get(t2.task.id)?.reworkCount, 0);
      assert.equal(dispatcher.activeWatcherCount, 0);
      assert.equal(notices.length, 2);
    } finally {
      await dispatcher.dispose();
    }
  } finally {
    box.cleanup();
  }
});

test("DB-only 租约心跳在长等待超过 60s 期间持续保活（0 次 listAgents），租约易主后自动停止 watcher", async () => {
  const box = makeSandbox("sd-wait-lease-");
  try {
    let clock = 1_700_000_000_000;
    const fake = createProgrammableHerdr([{
      name: "claude-1",
      pane_id: "w1:p16",
      agent: "claude",
      agent_status: "idle",
      cwd: box.projectDir,
      terminal_id: "term_16",
      state_change_seq: 1,
      interactive_ready: true,
      screen: "ready",
    }]);
    const dispatcherA = new SimpleDispatcher({
      store: box.store,
      herdr: fake.client,
      policy: waitPolicy({ reconcileMs: 300_000 }),
      stateRoot: box.stateRoot,
      agentDir: box.agentDir,
      defaultCwd: () => box.projectDir,
      ownerId: "owner-A",
      leaseTtlMs: 30_000,
      leaseRenewMs: 300_000, // 测试里显式调 renewLeases 推进虚拟时钟
      now: () => clock,
    });
    const dispatcherB = new SimpleDispatcher({
      store: box.store,
      herdr: fake.client,
      policy: waitPolicy(),
      stateRoot: box.stateRoot,
      agentDir: box.agentDir,
      defaultCwd: () => box.projectDir,
      ownerId: "owner-B",
      leaseTtlMs: 30_000,
      now: () => clock,
    });

    dispatcherA.start();
    try {
      const dispatched = await dispatcherA.dispatch({ task: "长任务租约保活", kind: "coding", cwd: box.projectDir });
      const w1 = await fake.nextWait("w1:p16");
      const listAfterDispatch = fake.counts.list;

      // 推进 75s（超过 30s TTL 两倍以上），每 15s 触发一次 DB-only 心跳
      for (let i = 0; i < 5; i++) {
        clock += 15_000;
        await dispatcherA.renewLeases();
        const lease = box.store.getLease(dispatched.task.id);
        assert.equal(lease?.ownerId, "owner-A");
        assert.ok((lease?.expiresAt ?? 0) > clock);
      }
      assert.equal(fake.counts.list, listAfterDispatch, "DB-only 心跳绝不应调用 herdr agent list");

      // 竞争实例在租约有效期内无法抢占
      fake.agents.get("w1:p16")!.agent_status = "working";
      await dispatcherB.tick();
      assert.equal(box.store.getLease(dispatched.task.id)?.ownerId, "owner-A");
      assert.equal(box.store.get(dispatched.task.id)?.seenWorking, false);

      // 若 A 租约过期且被 B 接管，A 下次心跳必须自动摘除 watcher 防脑裂
      clock += 35_000;
      await dispatcherB.tick();
      assert.equal(box.store.getLease(dispatched.task.id)?.ownerId, "owner-B");

      await dispatcherA.renewLeases();
      assert.equal(w1.aborted, true, "失去租约后应立即中止旧 watcher");
      assert.equal(dispatcherA.activeWatcherCount, 0);
    } finally {
      await dispatcherA.dispose();
    }
  } finally {
    box.cleanup();
  }
});

test("瞬时错误指数退避不死循环，且 60s 兜底 tick 仍可正常收口并取消退避中的 watcher", async () => {
  const box = makeSandbox("sd-wait-backoff-");
  try {
    let clock = 1_700_000_000_000;
    const sleepCalls: number[] = [];
    let releaseSleep: (() => void) | undefined;
    const fake = createProgrammableHerdr([{
      name: "claude-1",
      pane_id: "w1:p17",
      agent: "claude",
      agent_status: "idle",
      cwd: box.projectDir,
      terminal_id: "term_17",
      state_change_seq: 1,
      interactive_ready: true,
      screen: "ready",
    }]);
    const dispatcher = new SimpleDispatcher({
      store: box.store,
      herdr: fake.client,
      policy: waitPolicy({ reconcileMs: 300_000 }),
      stateRoot: box.stateRoot,
      agentDir: box.agentDir,
      defaultCwd: () => box.projectDir,
      relayInbox: box.relayInbox,
      waitRetryBaseMs: 2_000,
      waitRetryMaxMs: 10_000,
      sleep: (ms, signal) => new Promise((resolve, reject) => {
        sleepCalls.push(ms);
        const onAbort = () => reject(Object.assign(new Error("aborted"), { name: "AbortError", code: "ABORT_ERR" }));
        if (signal?.aborted) { onAbort(); return; }
        signal?.addEventListener("abort", onAbort, { once: true });
        releaseSleep = () => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        };
      }),
      now: () => clock,
    });
    dispatcher.start();
    try {
      const dispatched = await dispatcher.dispatch({ task: "退避兜底测试", kind: "coding", cwd: box.projectDir });

      // 连续 3 次瞬时错误 -> 退避序列 2000 -> 4000 -> 8000
      const w1 = await fake.nextWait("w1:p17");
      w1.emitTransientError("pipe busy 1");
      await waitForCondition(() => sleepCalls.length === 1, "第 1 次退避应触发");
      assert.equal(sleepCalls[0], 2_000);
      releaseSleep!();

      const w2 = await fake.nextWait("w1:p17");
      w2.emitTransientError("pipe busy 2");
      await waitForCondition(() => sleepCalls.length === 2, "第 2 次退避应触发");
      assert.equal(sleepCalls[1], 4_000);
      releaseSleep!();

      const w3 = await fake.nextWait("w1:p17");
      w3.emitTransientError("pipe busy 3");
      await waitForCondition(() => sleepCalls.length === 3, "第 3 次退避应触发");
      assert.equal(sleepCalls[2], 8_000);
      assert.equal(box.store.get(dispatched.task.id)?.status, "running", "瞬时错误绝不能判任务失败");

      // 在 watcher 仍在第 3 次退避睡眠期间，兜底 tick() 通过 listAgents 发现任务已完工
      fake.agents.get("w1:p17")!.agent_status = "idle";
      fake.agents.get("w1:p17")!.state_change_seq = 5;
      clock += 3_000;
      await dispatcher.tick();

      assert.equal(box.store.get(dispatched.task.id)?.status, "waiting_review");
      assert.equal(dispatcher.activeWatcherCount, 0, "兜底收口后应取消退避中的 watcher");
    } finally {
      await dispatcher.dispose();
    }
  } finally {
    box.cleanup();
  }
});

test("重启恢复仅对 running/blocked 挂载 watcher（跳过 waiting_review），dispose 后关库零报错", async () => {
  const box = makeSandbox("sd-wait-restart-");
  try {
    const clock = 1_700_000_000_000;
    const fake = createProgrammableHerdr([
      {
        name: "w-run",
        pane_id: "w1:p18",
        agent: "claude",
        agent_status: "working",
        cwd: box.projectDir,
        terminal_id: "term_18",
        state_change_seq: 2,
        interactive_ready: true,
        screen: "working",
      },
      {
        name: "w-blk",
        pane_id: "w1:p19",
        agent: "claude",
        agent_status: "blocked",
        cwd: box.projectDir,
        terminal_id: "term_19",
        state_change_seq: 2,
        interactive_ready: true,
        screen: "confirm?",
      },
      {
        name: "w-rev",
        pane_id: "w1:p20",
        agent: "claude",
        agent_status: "idle",
        cwd: box.projectDir,
        terminal_id: "term_20",
        state_change_seq: 5,
        interactive_ready: true,
        screen: "done",
      },
    ]);

    // 先由旧实例预置 3 个任务（running / blocked / waiting_review）
    const seeder = new SimpleDispatcher({
      store: box.store,
      herdr: fake.client,
      policy: waitPolicy(),
      stateRoot: box.stateRoot,
      agentDir: box.agentDir,
      defaultCwd: () => box.projectDir,
      now: () => clock,
    });
    // 派发前临时置 idle 以通过 promptDirect，随后再恢复各自状态
    fake.agents.get("w1:p18")!.agent_status = "idle";
    fake.agents.get("w1:p19")!.agent_status = "idle";
    const tRun = await seeder.dispatch({ task: "运行中任务", worker: "w-run", cwd: box.projectDir });
    const tBlk = await seeder.dispatch({ task: "阻塞任务", worker: "w-blk", cwd: box.projectDir });
    const tRev = await seeder.dispatch({ task: "待验收任务", worker: "w-rev", cwd: box.projectDir });
    box.store.markWorking(tRun.task.id, 2, clock);
    box.store.markBlocked(tBlk.task.id, "confirm?", 2, true, clock);
    box.store.markWaitingReview(tRev.task.id, "idle", 5, clock);
    fake.agents.get("w1:p18")!.agent_status = "working";
    fake.agents.get("w1:p19")!.agent_status = "blocked";

    // 新实例在旧实例租约（60s）过期后重启接管：只为 running 与 blocked 挂 watcher，绝不为 waiting_review 挂 watcher
    const errors: string[] = [];
    const restarted = new SimpleDispatcher({
      store: box.store,
      herdr: fake.client,
      policy: waitPolicy(),
      stateRoot: box.stateRoot,
      agentDir: box.agentDir,
      defaultCwd: () => box.projectDir,
      relayInbox: box.relayInbox,
      onLog: (msg) => { errors.push(msg); },
      now: () => clock + 65_000,
    });
    restarted.start();

    const wRun = await fake.nextWait("w1:p18");
    const wBlk = await fake.nextWait("w1:p19");
    assert.deepEqual(wRun.until, ["idle", "done", "blocked"]);
    assert.deepEqual(wBlk.until, ["working", "idle", "done"]);
    assert.equal(restarted.activeWatcherCount, 2);

    // dispose 后立即关闭 SQLite，不应产生任何异常或 database is not open 日志
    await restarted.dispose();
    box.store.close();
    assert.equal(wRun.aborted, true);
    assert.equal(wBlk.aborted, true);
    assert.equal(restarted.activeWatcherCount, 0);
    assert.deepEqual(errors, []);
  } finally {
    box.cleanup();
  }
});
