import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { buildCoordinationPolicy, VERIFICATION_COORDINATION_CAPABILITIES } from "../src/coordination-policy.ts";
import { readExecutionPolicy } from "../src/execution-policy.ts";
import { HerdrClient, HerdrError, type CommandRunner } from "../src/herdr.ts";
import { RelayInbox } from "../src/relay-inbox.ts";
import { DEFAULT_SIMPLE_DISPATCH_POLICY, readSimpleDispatchPolicy } from "../src/simple-dispatch-policy.ts";
import { captureRunBaseline, computeFreshArtifacts } from "../src/simple-dispatch-artifacts.ts";
import { SimpleDispatchStore } from "../src/simple-dispatch-store.ts";
import {
  registerSimpleDispatchTools,
  SimpleDispatcher,
  simpleReviewSubject,
  simpleTaskIdFromEvent,
} from "../src/simple-dispatch.ts";

test("Git 长路径与工作区别名指向同一目录时使用相对产物路径", () => {
  const temp = mkdtempSync(join(tmpdir(), "simple-artifact-alias-"));
  try {
    const repo = join(temp, "repo");
    const alias = join(temp, "alias");
    mkdirSync(repo);
    execFileSync("git", ["init", "-q"], { cwd: repo, windowsHide: true });
    symlinkSync(repo, alias, process.platform === "win32" ? "junction" : "dir");
    const { baseline } = captureRunBaseline(alias);
    // 模拟 Git 回报实际路径，Worker 保留自己进入工作区时使用的别名。
    assert.ok(baseline.gitRoot);
    writeFileSync(join(repo, "out.txt"), "本轮产物");
    assert.deepEqual(computeFreshArtifacts({ ...baseline, gitRoot: repo }).artifacts.map(item => item.relativePath), ["out.txt"]);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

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

/** 轻量可编程 Herdr 模拟器：覆盖 list/get/read/prompt/tab create/agent start/send-keys/send-text/close。 */
function createFakeHerdr(initial: FakeAgentRow[], options?: { failStartKinds?: Set<string> }) {
  const agents = new Map<string, FakeAgentRow>();
  for (const a of initial) agents.set(a.pane_id, { ...a });
  const calls: string[][] = [];
  let nextPane = 20;

  const find = (target: string): FakeAgentRow | undefined => {
    if (agents.has(target)) return agents.get(target);
    for (const a of agents.values()) if (a.name === target) return a;
    return undefined;
  };

  const runner: CommandRunner = {
    async run(_file, args) {
      calls.push(args);
      const [group, sub] = args;
      if (group === "agent" && sub === "list") {
        return { stdout: JSON.stringify({ result: { agents: [...agents.values()] } }), stderr: "" };
      }
      if (group === "agent" && sub === "get") {
        const a = find(args[2]!);
        if (!a) throw new HerdrError("agent_not_found", `agent target ${args[2]} not found`);
        return { stdout: JSON.stringify({ result: { agent: a } }), stderr: "" };
      }
      if (group === "agent" && sub === "read") {
        const a = find(args[2]!);
        if (!a) throw new HerdrError("agent_not_found", `agent target ${args[2]} not found`);
        return { stdout: a.screen, stderr: "" };
      }
      if (group === "agent" && sub === "prompt") {
        const a = find(args[2]!);
        if (!a) throw new HerdrError("agent_not_found", `agent target ${args[2]} not found`);
        if (a.agent_status === "blocked") throw new HerdrError("agent_blocked", "agent is blocked");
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
      if (group === "tab" && sub === "create") {
        const cwdIdx = args.indexOf("--cwd");
        const cwd = cwdIdx >= 0 ? args[cwdIdx + 1]! : process.cwd();
        const paneId = `w1:p${nextPane++}`;
        agents.set(paneId, {
          name: "",
          pane_id: paneId,
          agent: "shell",
          agent_status: "idle",
          cwd,
          terminal_id: `term_${paneId}`,
          state_change_seq: 1,
          interactive_ready: true,
          screen: "ready",
        });
        return { stdout: JSON.stringify({ result: { tab: { tab_id: `w1:t${nextPane}` }, root_pane: { pane_id: paneId } } }), stderr: "" };
      }
      if (group === "agent" && sub === "start") {
        const name = args[2]!;
        const kind = args[args.indexOf("--kind") + 1]!;
        const paneId = args[args.indexOf("--pane") + 1]!;
        if (options?.failStartKinds?.has(kind)) {
          throw new HerdrError("spawn_failed", `${kind} CLI not found`);
        }
        const row = agents.get(paneId)!;
        row.name = name;
        row.agent = kind;
        row.agent_status = "idle";
        row.interactive_ready = true;
        return { stdout: JSON.stringify({ result: { agent: row } }), stderr: "" };
      }
      throw new Error(`Unexpected herdr call: ${args.join(" ")}`);
    },
  };

  return { client: new HerdrClient(runner), agents, calls, find };
}

function makeSandbox(prefix: string) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const projectDir = join(root, "project");
  const agentDir = join(root, "agent");
  const stateRoot = join(root, "state");
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(stateRoot, { recursive: true });
  const dbPath = join(root, "workspace.db");
  const store = new SimpleDispatchStore(dbPath);
  const relayInbox = new RelayInbox(dbPath);
  return {
    root,
    projectDir,
    agentDir,
    stateRoot,
    dbPath,
    store,
    relayInbox,
    cleanup() {
      store.close();
      relayInbox.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function withHerdrEnv<T>(paneId: string, fn: () => Promise<T>): Promise<T> {
  const prevEnv = process.env.HERDR_ENV;
  const prevPane = process.env.HERDR_PANE_ID;
  const prevWs = process.env.HERDR_WORKSPACE_ID;
  process.env.HERDR_ENV = "1";
  process.env.HERDR_PANE_ID = paneId;
  process.env.HERDR_WORKSPACE_ID = "w1";
  return fn().finally(() => {
    if (prevEnv === undefined) delete process.env.HERDR_ENV; else process.env.HERDR_ENV = prevEnv;
    if (prevPane === undefined) delete process.env.HERDR_PANE_ID; else process.env.HERDR_PANE_ID = prevPane;
    if (prevWs === undefined) delete process.env.HERDR_WORKSPACE_ID; else process.env.HERDR_WORKSPACE_ID = prevWs;
  });
}

test("readSimpleDispatchPolicy 解析 dispatch 配置且不影响既有 execution 配置校验", () => {
  const root = mkdtempSync(join(tmpdir(), "simple-policy-"));
  const cfgPath = join(root, "workbench.json");
  try {
    assert.deepEqual(readSimpleDispatchPolicy(cfgPath), DEFAULT_SIMPLE_DISPATCH_POLICY);
    writeFileSync(cfgPath, JSON.stringify({
      execution: { maxConcurrent: 4, defaultDispatchMode: "herdr-direct" },
      dispatch: {
        mode: "simple",
        legacyTools: "readonly",
        workers: { coding: "claude", general: "agy" },
        fallback: ["codex", "pi"],
        defaultWorktree: false,
      },
    }));
    const policy = readSimpleDispatchPolicy(cfgPath);
    assert.equal(policy.enabled, true);
    assert.equal(policy.legacyTools, "readonly");
    assert.equal(policy.workers.coding, "claude");
    assert.equal(policy.workers.general, "agy");
    assert.deepEqual(policy.fallback, ["codex", "pi"]);
    // 既有 execution 解析不受 dispatch 平级段干扰
    assert.deepEqual(readExecutionPolicy(cfgPath), { maxConcurrent: 4, defaultDispatchMode: "herdr-direct" });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("按任务类型自动选人：通用复用无 agent_session 的 agy，写代码自动在独立 Tab 起 claude 且支持回退 codex", async () => {
  const box = makeSandbox("simple-route-");
  const fake = createFakeHerdr([
    {
      name: "pi", pane_id: "w1:p1", agent: "pi", agent_status: "working",
      cwd: box.projectDir, terminal_id: "t_main", state_change_seq: 1, interactive_ready: true, screen: "main",
    },
    {
      name: "agy", pane_id: "w1:p3", agent: "agy", agent_status: "idle",
      cwd: box.projectDir, terminal_id: "t_agy", state_change_seq: 5, interactive_ready: true, screen: "agy ready",
    },
  ], { failStartKinds: new Set(["claude"]) });

  const dispatcher = new SimpleDispatcher({
    store: box.store,
    herdr: fake.client,
    policy: { ...DEFAULT_SIMPLE_DISPATCH_POLICY, enabled: true, legacyTools: "readonly" },
    stateRoot: box.stateRoot,
    agentDir: box.agentDir,
    defaultCwd: () => box.projectDir,
    relayInbox: box.relayInbox,
  });

  try {
    await withHerdrEnv("w1:p1", async () => {
      // 1. general 默认命中并复用同目录空闲的 agy（不依赖 agent_session）
      const r1 = await dispatcher.dispatch({ task: "调研最新的 Node SQLite 特性", kind: "general" });
      assert.equal(r1.reusedWorker, true);
      assert.equal(r1.task.workerKind, "agy");
      assert.equal(r1.task.paneId, "w1:p3");
      assert.equal(r1.task.status, "running");

      // 2. coding 默认尝试 claude，模拟 claude 缺失后自动在独立 Tab 回退启动 codex
      const otherDir = join(box.root, "other-repo");
      mkdirSync(otherDir, { recursive: true });
      const r2 = await dispatcher.dispatch({ task: "修复登录边界条件", kind: "coding", cwd: otherDir });
      assert.equal(r2.reusedWorker, false);
      assert.equal(r2.task.workerKind, "codex");
      assert.equal(r2.task.workerCreated, true);
      assert.ok(r2.notes.some((n) => n.includes("回退到 codex")));
      assert.ok(fake.calls.some((c) => c[0] === "tab" && c[1] === "create" && c.includes("--no-focus")));

      // 3. 禁止向主 Pi 自身派活
      await assert.rejects(
        dispatcher.dispatch({ task: "自派测试", worker: "pi" }),
        /不能把任务派给主 Pi 自己/,
      );
    });
  } finally {
    box.cleanup();
  }
});

test("脏 Git 目录同仓库并发派活不报错拦死，自动从 HEAD 切出独立 worktree", async () => {
  const box = makeSandbox("simple-wt-");
  const repoDir = join(box.root, "repo");
  mkdirSync(repoDir, { recursive: true });
  execFileSync("git", ["init"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir, stdio: "ignore" });
  writeFileSync(join(repoDir, "README.md"), "hello\n");
  execFileSync("git", ["add", "."], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "ignore" });
  // 制造未提交脏改动
  writeFileSync(join(repoDir, "dirty.txt"), "uncommitted\n");

  const fake = createFakeHerdr([
    {
      name: "pi", pane_id: "w1:p1", agent: "pi", agent_status: "working",
      cwd: repoDir, terminal_id: "t_main", state_change_seq: 1, interactive_ready: true, screen: "",
    },
    {
      name: "claude-1", pane_id: "w1:p2", agent: "claude", agent_status: "idle",
      cwd: repoDir, terminal_id: "t_c1", state_change_seq: 1, interactive_ready: true, screen: "",
    },
  ]);
  const dispatcher = new SimpleDispatcher({
    store: box.store,
    herdr: fake.client,
    policy: { ...DEFAULT_SIMPLE_DISPATCH_POLICY, enabled: true, legacyTools: "readonly" },
    stateRoot: box.stateRoot,
    agentDir: box.agentDir,
    defaultCwd: () => repoDir,
  });

  try {
    await withHerdrEnv("w1:p1", async () => {
      // 第一个任务在原目录直接跑
      const t1 = await dispatcher.dispatch({ task: "任务一", kind: "coding", cwd: repoDir });
      assert.equal(t1.task.worktreePath, null);
      assert.equal(t1.task.cwd, repoDir);

      // 第二个任务命中同仓库并发，自动切 worktree 且不被脏文件拦死
      const t2 = await dispatcher.dispatch({ task: "任务二", kind: "coding", cwd: repoDir });
      assert.ok(t2.task.worktreePath);
      assert.ok(t2.task.branchName?.startsWith("dispatch/"));
      assert.ok(t2.notes.some((n) => n.includes("未提交修改")));
    });
  } finally {
    box.cleanup();
  }
});

test("Watchdog 精确追踪 working/blocked/waiting_review、防误判、防 429 死锁及 resume 一键解卡", async () => {
  const box = makeSandbox("simple-watch-");
  let clock = 1_700_000_000_000;
  const notices: string[] = [];
  const fake = createFakeHerdr([
    {
      name: "pi", pane_id: "w1:p1", agent: "pi", agent_status: "working",
      cwd: box.projectDir, terminal_id: "t_main", state_change_seq: 1, interactive_ready: true, screen: "",
    },
    {
      name: "agy", pane_id: "w1:p3", agent: "agy", agent_status: "idle",
      cwd: box.projectDir, terminal_id: "t_agy", state_change_seq: 10, interactive_ready: true, screen: "initial",
    },
  ]);
  const dispatcher = new SimpleDispatcher({
    store: box.store,
    herdr: fake.client,
    policy: { ...DEFAULT_SIMPLE_DISPATCH_POLICY, enabled: true, legacyTools: "readonly" },
    stateRoot: box.stateRoot,
    agentDir: box.agentDir,
    defaultCwd: () => box.projectDir,
    relayInbox: box.relayInbox,
    notifyText: async (text) => { notices.push(text); return { messageId: String(notices.length) }; },
    now: () => clock,
    quickFinishMinMs: 10_000,
    wakeRetryMs: 30_000,
  });

  try {
    await withHerdrEnv("w1:p1", async () => {
      const { task } = await dispatcher.dispatch({ task: "写一份对比总结", kind: "general" });

      // 刚发出去 2 秒，还是 idle 且 seq 未变：绝不误判为已完成
      clock += 2_000;
      await dispatcher.tick();
      assert.equal(box.store.require(task.id).status, "running");

      // 进入 blocked：只发一次提醒并入队 blocked 事件
      const agy = fake.agents.get("w1:p3")!;
      agy.agent_status = "blocked";
      agy.screen = "需要确认是否继续？(y/n)";
      clock += 2_000;
      await dispatcher.tick();
      await dispatcher.tick();
      assert.equal(box.store.require(task.id).status, "blocked");
      assert.equal(notices.length, 1);

      // 用 worker_tell 回复 blocked 弹窗：走 pane send-text + enter，自动回到 running
      await dispatcher.tell({ taskId: task.id, message: "y" });
      assert.ok(fake.calls.some((c) => c[0] === "pane" && c[1] === "send-text" && c[3] === "y"));
      assert.equal(box.store.require(task.id).status, "running");

      // Worker 变为 working -> idle：推进为 waiting_review（绝不是 done！）并唤醒主 Pi
      agy.agent_status = "working";
      agy.state_change_seq += 1;
      clock += 2_000;
      await dispatcher.tick();
      assert.equal(box.store.require(task.id).seenWorking, true);

      agy.agent_status = "idle";
      agy.state_change_seq += 1;
      agy.screen = "已完成总结，详见 summary.md";
      clock += 2_000;
      await dispatcher.tick();
      const waiting = box.store.require(task.id);
      assert.equal(waiting.status, "waiting_review");
      assert.equal(waiting.wakeAttempts, 1);
      const ev1 = box.relayInbox.recent(10).find((e) => e.subject === simpleReviewSubject(task.id));
      assert.ok(ev1);
      assert.deepEqual(simpleTaskIdFromEvent(ev1), { kind: "review", taskId: task.id });
      assert.equal(dispatcher.isRelayEventValid(ev1), true);

      // 模拟连续 429 / injection_unknown 导致 Relay 事件全部卡住停放：Watchdog 有限重试后发兜底提醒，绝不死锁
      for (let retry = 0; retry < 3; retry++) {
        for (const ev of box.relayInbox.recent(20)) {
          if (ev.subject === simpleReviewSubject(task.id) && ev.state === "pending") {
            const claim = box.relayInbox.claim(ev.id, { generation: "g1", sessionId: "s1", pid: 1 });
            if (claim) box.relayInbox.injectionUnknown(ev.id, claim.token, "模拟 429 消费未知");
          }
        }
        clock += 35_000;
        await dispatcher.tick();
      }
      assert.equal(box.store.require(task.id).wakeFallbackNotified, true);
      assert.ok(notices.some((n) => n.includes(`验收 ${task.id}`)));

      // 随时可调用 resume 刷新状态并拉屏
      const resumed = await dispatcher.finish({ taskId: task.id, action: "resume" });
      assert.equal(resumed.task.status, "waiting_review");
      assert.match(resumed.screen ?? "", /已完成总结/);
    });
  } finally {
    box.cleanup();
  }
});

test("worker_tell 支持 interrupt 打断运行中 Worker；task_finish 强制核验依据、返工上限、真实投递与窗格保护", async () => {
  const box = makeSandbox("simple-finish-");
  writeFileSync(join(box.agentDir, "telegram.json"), JSON.stringify({
    profiles: { default: { botToken: "fake-token", allowedUserId: 12345 } },
  }));
  const reportFile = join(box.projectDir, "out.md");
  writeFileSync(reportFile, "# Verified Report\n");

  const fake = createFakeHerdr([
    {
      name: "pi", pane_id: "w1:p1", agent: "pi", agent_status: "working",
      cwd: box.projectDir, terminal_id: "t_main", state_change_seq: 1, interactive_ready: true, screen: "",
    },
    {
      name: "agy", pane_id: "w1:p3", agent: "agy", agent_status: "idle",
      cwd: box.projectDir, terminal_id: "t_agy", state_change_seq: 1, interactive_ready: true, screen: "ready",
    },
  ]);

  let fetchMode: "ok" | "network_error" = "network_error";
  const fakeFetch: typeof fetch = async () => {
    if (fetchMode === "network_error") throw new Error("socket hang up");
    return new Response(JSON.stringify({
      ok: true,
      result: {
        message_id: 9876,
        chat: { id: 12345 },
        document: { file_name: "out.md", file_size: Buffer.byteLength("# Verified Report\n") },
      },
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  };

  const dispatcher = new SimpleDispatcher({
    store: box.store,
    herdr: fake.client,
    policy: { ...DEFAULT_SIMPLE_DISPATCH_POLICY, enabled: true, legacyTools: "readonly" },
    stateRoot: box.stateRoot,
    agentDir: box.agentDir,
    defaultCwd: () => box.projectDir,
    relayInbox: box.relayInbox,
    fetch: fakeFetch,
  });

  try {
    await withHerdrEnv("w1:p1", async () => {
      const { task } = await dispatcher.dispatch({
        task: "产出报告 out.md",
        kind: "general",
        deliver: "file",
        deliverFile: "out.md",
        maxReworks: 1,
      });

      // 运行中不传 interrupt 提示需要打断；传 interrupt=true 先发 esc 再发新话
      fake.agents.get("w1:p3")!.agent_status = "working";
      await assert.rejects(dispatcher.tell({ taskId: task.id, message: "换用账号 B" }), /interrupt=true/);
      await dispatcher.tell({ taskId: task.id, message: "换用账号 B", interrupt: true });
      assert.ok(fake.calls.some((c) => c[0] === "agent" && c[1] === "send-keys" && c[3] === "esc"));

      // 验收缺少 checks 拒绝空口放行
      await assert.rejects(
        dispatcher.finish({ taskId: task.id, action: "accept", summary: "看起来好了", checks: "" }),
        /必须提供 checks/,
      );

      // 返工复用同一窗格并受 max_reworks 限制
      await dispatcher.finish({ taskId: task.id, action: "rework", feedback: "补上数据来源" });
      assert.equal(box.store.require(task.id).reworkCount, 1);
      await assert.rejects(
        dispatcher.finish({ taskId: task.id, action: "rework", feedback: "再来一轮" }),
        /返工上限/,
      );

      // 真实文件投递遇网络异常 → 记为 unknown 且禁止再次盲重发
      const unknownRes = await dispatcher.finish({
        taskId: task.id,
        action: "accept",
        summary: "报告完整",
        checks: "已读取 out.md 核对全部章节",
      });
      assert.equal(unknownRes.task.status, "done");
      assert.equal(unknownRes.task.deliveryState, "unknown");
      await assert.rejects(
        dispatcher.finish({
          taskId: task.id,
          action: "accept",
          summary: "重试发一次",
          checks: "已核对",
        }),
        /delivery_state=unknown/,
      );

      // 正常成功投递拿到真实 messageId 才记为 delivered
      fetchMode = "ok";
      const t2 = await dispatcher.dispatch({
        task: "产出报告 out.md",
        kind: "general",
        deliver: "file",
        deliverFile: "out.md",
      });
      const okRes = await dispatcher.finish({
        taskId: t2.task.id,
        action: "accept",
        summary: "报告完整",
        checks: "已读 out.md 并核对无误",
      });
      assert.equal(okRes.task.deliveryState, "delivered");
      assert.match(okRes.message, /messageId=9876/);

      // cancel(closePane=true) 绝不关闭复用的已有窗格 agy
      const t3 = await dispatcher.dispatch({ task: "临时任务", kind: "general" });
      const cancelled = await dispatcher.finish({ taskId: t3.task.id, action: "cancel", closePane: true });
      assert.equal(cancelled.task.status, "cancelled");
      assert.ok(fake.agents.has("w1:p3"), "复用的已有窗格不能被关闭");
    });
  } finally {
    box.cleanup();
  }
});

test("极简协调提示词与 5 个工具注册正确且守住验收底线", async () => {
  const prompt = buildCoordinationPolicy({ ...VERIFICATION_COORDINATION_CAPABILITIES, simpleDispatch: true });
  assert.match(prompt, /worker_list/);
  assert.match(prompt, /dispatch/);
  assert.match(prompt, /worker_tell/);
  assert.match(prompt, /task_status/);
  assert.match(prompt, /task_finish/);
  assert.match(prompt, /不要再写 JSON 任务文件/);
  assert.match(prompt, /不得凭 Herdr 的 `idle`\/`done` 或助手自述认定验收通过/);
  assert.doesNotMatch(prompt, /delivery_task_dispatch/);

  const box = makeSandbox("simple-tools-");
  const fake = createFakeHerdr([]);
  const dispatcher = new SimpleDispatcher({
    store: box.store,
    herdr: fake.client,
    policy: { ...DEFAULT_SIMPLE_DISPATCH_POLICY, enabled: true },
    stateRoot: box.stateRoot,
    agentDir: box.agentDir,
    defaultCwd: () => box.projectDir,
  });
  const names: string[] = [];
  const fakePi = {
    registerTool(spec: { name: string }) { names.push(spec.name); },
  } as unknown as ExtensionAPI;
  try {
    registerSimpleDispatchTools(fakePi, dispatcher);
    assert.deepEqual(names, ["worker_list", "dispatch", "worker_tell", "task_status", "task_finish"]);
  } finally {
    box.cleanup();
  }
});

test("可信内核：结构化契约幂等去重、task/run 返工链、多进程租约互斥与过期安全接管", async () => {
  const box = makeSandbox("simple-kernel-");
  let clock = 1_700_100_000_000;
  const fake = createFakeHerdr([
    {
      name: "pi", pane_id: "w1:p1", agent: "pi", agent_status: "working",
      cwd: box.projectDir, terminal_id: "t_main", state_change_seq: 1, interactive_ready: true, screen: "",
    },
    {
      name: "agy", pane_id: "w1:p3", agent: "agy", agent_status: "idle",
      cwd: box.projectDir, terminal_id: "t_agy", state_change_seq: 1, interactive_ready: true, screen: "ready",
    },
  ]);

  const dispatcherA = new SimpleDispatcher({
    store: box.store,
    herdr: fake.client,
    policy: { ...DEFAULT_SIMPLE_DISPATCH_POLICY, enabled: true },
    stateRoot: box.stateRoot,
    agentDir: box.agentDir,
    defaultCwd: () => box.projectDir,
    relayInbox: box.relayInbox,
    ownerId: "owner-A",
    leaseTtlMs: 30_000,
    now: () => clock,
  });

  const dispatcherB = new SimpleDispatcher({
    store: box.store,
    herdr: fake.client,
    policy: { ...DEFAULT_SIMPLE_DISPATCH_POLICY, enabled: true },
    stateRoot: box.stateRoot,
    agentDir: box.agentDir,
    defaultCwd: () => box.projectDir,
    relayInbox: box.relayInbox,
    ownerId: "owner-B",
    leaseTtlMs: 30_000,
    now: () => clock,
  });

  try {
    await withHerdrEnv("w1:p1", async () => {
      // 1. 首次派发创建 task + 首个 run + 契约哈希 + 租约
      const r1 = await dispatcherA.dispatch({
        task: "整理模块边界",
        kind: "general",
        acceptance: ["包含所有模块说明"],
        idempotencyKey: "req-idem-001",
      });
      assert.equal(r1.deduplicated, false);
      assert.ok(r1.task.activeRunId?.startsWith("r-"));
      assert.ok(r1.task.contractHash);
      assert.equal(r1.run?.origin, "initial");
      assert.equal(r1.run?.parentRunId, null);
      assert.equal(box.store.getLease(r1.task.id)?.ownerId, "owner-A");
      const promptCallsAfterFirst = fake.calls.filter((c) => c[0] === "agent" && c[1] === "prompt").length;

      // 2. 同幂等键 / 同契约重复提交直接幂等复用，不重复向 Herdr 发 prompt
      const dup = await dispatcherA.dispatch({
        task: "整理模块边界",
        kind: "general",
        acceptance: ["包含所有模块说明"],
        idempotencyKey: "req-idem-001",
      });
      assert.equal(dup.deduplicated, true);
      assert.equal(dup.task.id, r1.task.id);
      assert.equal(fake.calls.filter((c) => c[0] === "agent" && c[1] === "prompt").length, promptCallsAfterFirst);

      // 3. 租约有效期内，另一实例 owner-B 礼让不抢占
      const agy = fake.agents.get("w1:p3")!;
      agy.agent_status = "working";
      agy.state_change_seq += 1;
      clock += 5_000;
      await dispatcherB.tick();
      assert.equal(box.store.require(r1.task.id).seenWorking, false, "有效租约归属 owner-A 时 owner-B 不得推进状态");

      // 4. 租约过期后，owner-B 安全接管租约并推进到 waiting_review
      agy.agent_status = "idle";
      agy.state_change_seq += 1;
      clock += 35_000;
      await dispatcherB.tick();
      assert.equal(box.store.getLease(r1.task.id)?.ownerId, "owner-B");
      assert.equal(box.store.require(r1.task.id).status, "waiting_review");

      // 5. 返工新建独立子 run（parent_run_id 指向首轮 run），旧 run 保留为 rejected
      const firstRunId = r1.task.activeRunId!;
      const reworked = await dispatcherB.finish({
        taskId: r1.task.id,
        action: "rework",
        feedback: "补上数据流图",
      });
      assert.notEqual(reworked.task.activeRunId, firstRunId);
      const runs = box.store.listRuns(r1.task.id);
      assert.equal(runs.length, 2);
      assert.equal(runs[0]?.status, "rejected");
      assert.equal(runs[1]?.origin, "rework");
      assert.equal(runs[1]?.parentRunId, firstRunId);
    });
  } finally {
    box.cleanup();
  }
});

test("可信内核：无感基线识别新鲜产物（含 gitignore 下的明确目标）、验收防篡改拦漂移、resume 刷新后放行", async () => {
  const box = makeSandbox("simple-artifacts-");
  const repoDir = join(box.root, "repo");
  mkdirSync(join(repoDir, "tmp"), { recursive: true });
  execFileSync("git", ["init"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir, stdio: "ignore" });
  writeFileSync(join(repoDir, ".gitignore"), "tmp/\n");
  writeFileSync(join(repoDir, "old.md"), "unchanged old file\n");
  writeFileSync(join(repoDir, "app.ts"), "export const v = 1;\n");
  execFileSync("git", ["add", "."], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "ignore" });

  const fake = createFakeHerdr([
    {
      name: "pi", pane_id: "w1:p1", agent: "pi", agent_status: "working",
      cwd: repoDir, terminal_id: "t_main", state_change_seq: 1, interactive_ready: true, screen: "",
    },
    {
      name: "agy", pane_id: "w1:p3", agent: "agy", agent_status: "idle",
      cwd: repoDir, terminal_id: "t_agy", state_change_seq: 1, interactive_ready: true, screen: "ready",
    },
  ]);

  let clock = 1_700_200_000_000;
  const dispatcher = new SimpleDispatcher({
    store: box.store,
    herdr: fake.client,
    policy: { ...DEFAULT_SIMPLE_DISPATCH_POLICY, enabled: true },
    stateRoot: box.stateRoot,
    agentDir: box.agentDir,
    defaultCwd: () => repoDir,
    relayInbox: box.relayInbox,
    now: () => clock,
  });

  try {
    await withHerdrEnv("w1:p1", async () => {
      const targetIgnoredOut = join(repoDir, "tmp", "out.md").replace(/\\/gu, "/");
      const { task } = await dispatcher.dispatch({
        task: `更新 app.ts 并把摘要写入 ${targetIgnoredOut}`,
        kind: "general",
        cwd: repoDir,
      });

      // 模拟 Worker 修改 app.ts 并创建位于 .gitignore 中的 tmp/out.md，不动 old.md
      const agy = fake.agents.get("w1:p3")!;
      agy.agent_status = "working";
      agy.state_change_seq += 1;
      clock += 2_000;
      await dispatcher.tick();

      writeFileSync(join(repoDir, "app.ts"), "export const v = 2;\n");
      writeFileSync(join(repoDir, "tmp", "out.md"), "# Fresh output\n");
      agy.agent_status = "idle";
      agy.state_change_seq += 1;
      clock += 2_000;
      await dispatcher.tick();

      // Watchdog 自动算出的新鲜产物应精确包含 app.ts(modified) 和 tmp/out.md(added)，绝不含 old.md
      const detail = await dispatcher.inspect(task.id, false);
      assert.ok(detail.freshArtifacts);
      const rels = detail.freshArtifacts!.artifacts.map((a) => `${a.change}:${a.relativePath}`);
      assert.deepEqual(rels, ["modified:app.ts", "added:tmp/out.md"]);

      // 模拟验收期间产物被篡改：accept 必须拒绝放行
      writeFileSync(join(repoDir, "tmp", "out.md"), "# Tampered after review!\n");
      await assert.rejects(
        dispatcher.finish({
          taskId: task.id,
          action: "accept",
          summary: "看起来没问题",
          checks: "读了旧内容",
        }),
        /新鲜产物已发生变化/,
      );

      // resume 重算新快照后重新核对通过，验收完成并自动释放租约
      await dispatcher.finish({ taskId: task.id, action: "resume" });
      const accepted = await dispatcher.finish({
        taskId: task.id,
        action: "accept",
        summary: "已复核最新内容通过",
        checks: "重读 app.ts 与 tmp/out.md 最新版本并确认一致",
      });
      assert.equal(accepted.task.status, "done");
      assert.equal(box.store.getLease(task.id), undefined, "终态任务应释放执行租约");
      assert.equal(box.store.activeRun(task.id)?.status, "accepted");
    });
  } finally {
    box.cleanup();
  }
});

test("旧版 simple_dispatch_tasks 表无损自动迁移新增列且保留历史行", () => {
  const root = mkdtempSync(join(tmpdir(), "simple-migrate-"));
  const dbPath = join(root, "legacy-simple.db");
  try {
    // 模拟早先版本不含 active_run_id / contract_hash 的表结构
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE simple_dispatch_tasks (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, task TEXT NOT NULL, kind TEXT NOT NULL,
        cwd TEXT NOT NULL, source_cwd TEXT NOT NULL, worktree_path TEXT, branch_name TEXT,
        worker_kind TEXT NOT NULL, worker_name TEXT NOT NULL, pane_id TEXT NOT NULL, terminal_id TEXT,
        worker_created INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL, round INTEGER NOT NULL DEFAULT 1,
        rework_count INTEGER NOT NULL DEFAULT 0, max_reworks INTEGER NOT NULL DEFAULT 2,
        seen_working INTEGER NOT NULL DEFAULT 0, last_state_seq INTEGER, last_agent_state TEXT,
        screen_baseline_hash TEXT, dispatched_at INTEGER NOT NULL, deliver_mode TEXT NOT NULL DEFAULT 'text',
        deliver_file TEXT, deliver_destination TEXT, acceptance_summary TEXT, acceptance_checks TEXT,
        accepted_at INTEGER, delivery_state TEXT NOT NULL DEFAULT 'none', delivery_receipt_json TEXT,
        blocked_snapshot TEXT, blocked_notified_round INTEGER NOT NULL DEFAULT 0,
        wake_attempts INTEGER NOT NULL DEFAULT 0, last_wake_at INTEGER, wake_fallback_notified INTEGER NOT NULL DEFAULT 0,
        last_error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      INSERT INTO simple_dispatch_tasks (
        id, title, task, kind, cwd, source_cwd, worker_kind, worker_name, pane_id, status, dispatched_at, created_at, updated_at
      ) VALUES (
        't-legacy01', '历史极简任务', 'old', 'general', 'D:/Game/work-pi', 'D:/Game/work-pi',
        'agy', 'agy', 'w1V:p3', 'done', 1000, 1000, 1000
      );
    `);
    raw.close();

    const migrated = new SimpleDispatchStore(dbPath);
    try {
      const old = migrated.require("t-legacy01");
      assert.equal(old.title, "历史极简任务");
      assert.equal(old.activeRunId, null);
      assert.equal(old.contractHash, null);
      assert.equal(old.originChannel, "telegram", "历史任务应默认归属 telegram 渠道");
      assert.equal(old.originTarget, null);

      // 验证索引 simple_dispatch_tasks_origin_root_idx 已建立
      const indexes = migrated.db.prepare("PRAGMA index_list(simple_dispatch_tasks)").all() as Array<{ name: string }>;
      assert.ok(indexes.some((idx) => idx.name === "simple_dispatch_tasks_origin_root_idx"));

      // 验证飞书话题绑定与按 rootMessageId 反查（活跃任务优先）
      const fsTask = migrated.createTask({
        title: "飞书话题任务",
        task: "在飞书话题里修复接口",
        kind: "coding",
        cwd: root,
        sourceCwd: root,
        workerKind: "claude",
        workerName: "claude-fs",
        paneId: "w1:p88",
        workerCreated: false,
        maxReworks: 2,
        deliverMode: "text",
        originChannel: "feishu",
        originTarget: { chatId: "oc_fs_1", rootMessageId: "om_root_99" },
      });
      // 旧调用方省略执行模式时，任务和首轮运行都应使用交互窗格。
      assert.equal(fsTask.executionMode, "interactive");
      assert.equal(migrated.activeRun(fsTask.id)?.executionMode, "interactive");
      assert.equal(fsTask.originChannel, "feishu");
      assert.equal(fsTask.originTarget?.rootMessageId, "om_root_99");
      assert.equal(migrated.findByOriginRoot("feishu", "om_root_99")?.id, fsTask.id);
      assert.equal(migrated.findByOriginRoot("telegram", "om_root_99"), undefined);

      // 绑定新话题根消息 ID
      const rebound = migrated.bindOriginTarget(fsTask.id, { threadId: "omt_777" });
      assert.equal(rebound.originTarget?.chatId, "oc_fs_1");
      assert.equal(rebound.originTarget?.threadId, "omt_777");
      assert.equal(migrated.findByOriginRoot("feishu", "omt_777")?.id, fsTask.id);
    } finally {
      migrated.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
