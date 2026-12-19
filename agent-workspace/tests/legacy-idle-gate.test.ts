import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { evaluateLegacyBackgroundServices } from "../src/bootstrap/legacy-idle-gate.ts";
import { DelegationLedger } from "../src/delegation.ts";
import { DeliveryProtocol } from "../src/delivery-protocol.ts";
import { GoalMonitor } from "../src/goal-monitor.ts";
import agentWorkspace from "../src/index.ts";
import { DEFAULT_SIMPLE_DISPATCH_POLICY, type SimpleDispatchPolicy } from "../src/simple-dispatch-policy.ts";
import { WorkStore } from "../src/store.ts";

const SIMPLE_READONLY: SimpleDispatchPolicy = {
  ...DEFAULT_SIMPLE_DISPATCH_POLICY,
  enabled: true,
  legacyTools: "readonly",
};

const SIMPLE_ALL: SimpleDispatchPolicy = {
  ...DEFAULT_SIMPLE_DISPATCH_POLICY,
  enabled: true,
  legacyTools: "all",
};

const LEGACY_POLICY: SimpleDispatchPolicy = {
  ...DEFAULT_SIMPLE_DISPATCH_POLICY,
  enabled: false,
  legacyTools: "all",
};

function watchdogSlot(): { active?: { stop(): Promise<void> } } | undefined {
  return (globalThis as unknown as Record<symbol, { active?: { stop(): Promise<void> } } | undefined>)[
    Symbol.for("pi-agent-workspace.delivery-watchdog")
  ];
}

test("evaluateLegacyBackgroundServices: 非主实例与传统模式分别遵循全关闭/全启动语义", () => {
  const delivery = new DeliveryProtocol(":memory:");
  const store = new WorkStore(":memory:");
  const delegations = new DelegationLedger(":memory:");
  try {
    const interactive = evaluateLegacyBackgroundServices({
      background: false,
      policy: LEGACY_POLICY,
      delivery,
      store,
      delegations,
    });
    assert.equal(interactive.startGoalMonitor, false);
    assert.equal(interactive.startTaskWatchdog, false);
    assert.equal(interactive.startDelegationObserver, false);
    assert.equal(interactive.gated, false);

    const legacy = evaluateLegacyBackgroundServices({
      background: true,
      policy: LEGACY_POLICY,
      delivery,
      store,
      delegations,
    });
    assert.equal(legacy.startGoalMonitor, true);
    assert.equal(legacy.startTaskWatchdog, true);
    assert.equal(legacy.startDelegationObserver, true);
    assert.equal(legacy.gated, false);

    const simpleAll = evaluateLegacyBackgroundServices({
      background: true,
      policy: SIMPLE_ALL,
      delivery,
      store,
      delegations,
    });
    assert.equal(simpleAll.startGoalMonitor, true);
    assert.equal(simpleAll.startTaskWatchdog, true);
    assert.equal(simpleAll.startDelegationObserver, true);
    assert.equal(simpleAll.gated, false);
  } finally {
    delegations.close();
    store.close();
    delivery.close();
  }
});

test("evaluateLegacyBackgroundServices: simple(readonly) 无遗留活跃旧任务时全部休眠，有遗留项按项唤醒", () => {
  const delivery = new DeliveryProtocol(":memory:");
  const store = new WorkStore(":memory:");
  const delegations = new DelegationLedger(":memory:");
  try {
    // 空库：全部休眠
    const empty = evaluateLegacyBackgroundServices({
      background: true,
      policy: SIMPLE_READONLY,
      delivery,
      store,
      delegations,
    });
    assert.equal(empty.gated, true);
    assert.equal(empty.startGoalMonitor, false);
    assert.equal(empty.startTaskWatchdog, false);
    assert.equal(empty.startDelegationObserver, false);
    assert.match(empty.reason, /旧后台轮询休眠/);

    // 仅存在未启动的历史 planning 目标或已取消目标：仍保持休眠
    const planning = delivery.createGoal({
      title: "历史草稿",
      instruction: "暂不启动",
      acceptance: [{ text: "ok" }],
    });
    const cancelled = delivery.createGoal({
      title: "已取消旧目标",
      instruction: "无需监控",
      acceptance: [{ text: "ok" }],
    });
    delivery.requestCancellation(cancelled.id);
    const stillIdle = evaluateLegacyBackgroundServices({
      background: true,
      policy: SIMPLE_READONLY,
      delivery,
      store,
      delegations,
    });
    assert.equal(stillIdle.startGoalMonitor, false);
    assert.equal(stillIdle.startTaskWatchdog, false);
    assert.equal(stillIdle.startDelegationObserver, false);

    // 启动旧目标（进入 running）→ 仅唤醒 GoalMonitor
    delivery.startRun(planning.id, "coder-1", "D:/tmp/ws");
    const withGoal = evaluateLegacyBackgroundServices({
      background: true,
      policy: SIMPLE_READONLY,
      delivery,
      store,
      delegations,
    });
    assert.equal(withGoal.startGoalMonitor, true);
    assert.equal(withGoal.activeLegacyGoals, 1);
    assert.equal(withGoal.startTaskWatchdog, false);
    assert.equal(withGoal.startDelegationObserver, false);

    // 存在活跃旧 WorkStore 任务 → 唤醒 DeliveryWatchdog
    const task = store.createTask("遗留旧任务", "pane-1");
    store.setTaskStatus(task.id, "running");
    const withTask = evaluateLegacyBackgroundServices({
      background: true,
      policy: SIMPLE_READONLY,
      delivery,
      store,
      delegations,
    });
    assert.equal(withTask.startTaskWatchdog, true);
    assert.equal(withTask.activeLegacyTasks, 1);
    assert.equal(withTask.startDelegationObserver, false);

    // 存在未决异步委派 → 唤醒 delegationTimer
    delegations.begin({
      target: "codex-1",
      paneId: "pane:legacy-1",
      prompt: "do work",
      resultPath: "D:/tmp/result.json",
    });
    const withAll = evaluateLegacyBackgroundServices({
      background: true,
      policy: SIMPLE_READONLY,
      delivery,
      store,
      delegations,
    });
    assert.equal(withAll.startDelegationObserver, true);
    assert.equal(withAll.unresolvedDelegations, 1);
    assert.match(withAll.reason, /按需激活旧后台轮询/);
  } finally {
    delegations.close();
    store.close();
    delivery.close();
  }
});

test("agentWorkspace 在 simple 空库模式下休眠旧后台轮询，在 legacy 模式下照常启动", async () => {
  await watchdogSlot()?.active?.stop();
  const originalMonitorStart = GoalMonitor.prototype.start;
  let monitorStarts = 0;
  GoalMonitor.prototype.start = function () {
    monitorStarts += 1;
    return originalMonitorStart.call(this);
  };

  const runMode = async (mode: "simple" | "legacy") => {
    monitorStarts = 0;
    const handlers = new Map<string, () => unknown>();
    const stderr: string[] = [];
    const saved = new Map<string, string | undefined>();
    for (const [k, v] of Object.entries({
      PI_AGENT_WORKSPACE_ROLE: "main",
      PI_AGENT_WORKSPACE_DB: ":memory:",
      PI_AGENT_DELIVERY_DB: ":memory:",
      PI_AGENT_DISPATCH_MODE: mode,
    })) {
      saved.set(k, process.env[k]);
      process.env[k] = v;
    }
    const prevWrite = process.stderr.write;
    process.stderr.write = ((chunk: string | Uint8Array) => {
      stderr.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    const pi = {
      registerTool() {},
      on(event: string, handler: () => unknown) { handlers.set(event, handler); },
    } as unknown as ExtensionAPI;
    try {
      await agentWorkspace(pi);
      return {
        monitorStarts,
        watchdogActive: Boolean(watchdogSlot()?.active),
        stderr: stderr.join(""),
      };
    } finally {
      await handlers.get("session_shutdown")?.();
      process.stderr.write = prevWrite;
      for (const [k, v] of saved) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  };

  try {
    const simpleRes = await runMode("simple");
    assert.equal(simpleRes.monitorStarts, 0, "simple 空库不应启动 GoalMonitor");
    assert.equal(simpleRes.watchdogActive, false, "simple 空库不应启动 DeliveryWatchdog");
    assert.match(simpleRes.stderr, /旧后台轮询休眠/);

    const legacyRes = await runMode("legacy");
    assert.equal(legacyRes.monitorStarts, 1, "legacy 模式应启动 GoalMonitor");
    assert.equal(legacyRes.watchdogActive, true, "legacy 模式应启动 DeliveryWatchdog");
  } finally {
    GoalMonitor.prototype.start = originalMonitorStart;
    await watchdogSlot()?.active?.stop();
  }
});
