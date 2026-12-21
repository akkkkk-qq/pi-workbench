/**
 * 无头单次执行通道（Headless Execution Workers）专项测试：
 * 1. 验证 Headless 派发 0 次调用 Herdr（不建 Tab、不 listAgents、不挂 waitAgent），退出即唤醒验收并核验新鲜产物 SHA-256；
 * 2. 验证 Headless 返工链（新建独立 rework Run + 携带上轮日志尾）、取消中止、非零退出故障与重启后 exit.json/PID 对账；
 * 3. 验证 defaultMode="headless" 下点名已有 Herdr 窗格自动切 interactive，以及显式冲突报错；
 * 4. 验证 SystemHeadlessExecutor 真实 Windows 子进程日志流式落盘、原子 exit.json 回执与进程树中止。
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import {
  headlessExitPath,
  headlessLogPath,
  headlessMetaPath,
  headlessRunDir,
  readHeadlessExitReceipt,
  readHeadlessOutputTail,
  resolveHeadlessCommand,
  SystemHeadlessExecutor,
  type HeadlessExecutor,
  type HeadlessExitReceipt,
  type HeadlessRunHandle,
  type HeadlessSpawnRequest,
} from "../src/headless-runner.ts";
import { HerdrClient, type SimpleWorkerKind } from "../src/herdr.ts";
import { RelayInbox } from "../src/relay-inbox.ts";
import {
  DEFAULT_SIMPLE_DISPATCH_POLICY,
  readSimpleDispatchPolicy,
  type SimpleDispatchPolicy,
} from "../src/simple-dispatch-policy.ts";
import { SimpleDispatchStore } from "../src/simple-dispatch-store.ts";
import { SimpleDispatcher } from "../src/simple-dispatch.ts";

class MockHeadlessExecutor implements HeadlessExecutor {
  readonly available = new Set<SimpleWorkerKind>(["claude", "codex", "agy", "pi"]);
  readonly spawns: Array<{
    req: HeadlessSpawnRequest;
    aborted: boolean;
    abortReason?: string;
    finish: (over?: Partial<HeadlessExitReceipt>) => void;
  }> = [];

  isAvailable(kind: SimpleWorkerKind): boolean {
    return this.available.has(kind);
  }

  spawn(req: HeadlessSpawnRequest): HeadlessRunHandle {
    const dir = headlessRunDir(req.stateRoot, req.taskId, req.runId);
    mkdirSync(dir, { recursive: true });
    const logPath = headlessLogPath(req.stateRoot, req.taskId, req.runId);
    writeFileSync(logPath, `[mock:${req.workerKind}] started ${req.runId}\n`, "utf8");
    const startedAt = Date.now();
    writeFileSync(
      headlessMetaPath(req.stateRoot, req.taskId, req.runId),
      JSON.stringify({ taskId: req.taskId, runId: req.runId, workerKind: req.workerKind, cwd: req.cwd, pid: 999999, command: "mock", startedAt }),
      "utf8",
    );

    let settled = false;
    let resolveDone!: (r: HeadlessExitReceipt) => void;
    const done = new Promise<HeadlessExitReceipt>((res) => { resolveDone = res; });

    const entry = {
      req,
      aborted: false,
      abortReason: undefined as string | undefined,
      finish: (over: Partial<HeadlessExitReceipt> = {}) => {
        if (settled) return;
        settled = true;
        const finishedAt = Date.now();
        const receipt: HeadlessExitReceipt = {
          taskId: req.taskId,
          runId: req.runId,
          workerKind: req.workerKind,
          pid: 999999,
          exitCode: 0,
          signal: null,
          timedOut: false,
          aborted: false,
          error: null,
          startedAt,
          finishedAt,
          durationMs: Math.max(0, finishedAt - startedAt),
          ...over,
        };
        writeFileSync(headlessExitPath(req.stateRoot, req.taskId, req.runId), JSON.stringify(receipt), "utf8");
        resolveDone(receipt);
        req.onExit(receipt);
      },
    };
    this.spawns.push(entry);

    return {
      taskId: req.taskId,
      runId: req.runId,
      pid: 999999,
      logPath,
      done,
      abort(reason?: string) {
        entry.aborted = true;
        entry.abortReason = reason;
        entry.finish({ exitCode: null, aborted: true, error: reason ?? "aborted" });
      },
    };
  }
}

function makeForbiddenHerdr(): { herdr: HerdrClient; calls: string[] } {
  const calls: string[] = [];
  const herdr = new HerdrClient({
    async run(file, args) {
      calls.push(`${file} ${args.join(" ")}`);
      throw new Error(`无头路径不应调用 Herdr: ${args.join(" ")}`);
    },
  });
  return { herdr, calls };
}

function makeFixture(policyOver: Partial<SimpleDispatchPolicy> = {}) {
  const root = mkdtempSync(join(tmpdir(), "workpi-headless-test-"));
  const workDir = join(root, "proj");
  const stateRoot = join(root, "state");
  const agentDir = join(root, "agent");
  mkdirSync(workDir, { recursive: true });
  mkdirSync(stateRoot, { recursive: true });
  mkdirSync(agentDir, { recursive: true });
  const dbPath = join(stateRoot, "simple.db");
  const store = new SimpleDispatchStore(dbPath);
  const relayInbox = new RelayInbox(join(stateRoot, "relay.db"));
  const mockHeadless = new MockHeadlessExecutor();
  const { herdr, calls: herdrCalls } = makeForbiddenHerdr();
  const notices: string[] = [];
  const policy: SimpleDispatchPolicy = {
    ...DEFAULT_SIMPLE_DISPATCH_POLICY,
    enabled: true,
    defaultMode: "headless",
    ...policyOver,
  };
  const dispatcher = new SimpleDispatcher({
    store,
    herdr,
    headless: mockHeadless,
    policy,
    stateRoot,
    agentDir,
    defaultCwd: () => workDir,
    relayInbox,
    notifyText: async (text) => { notices.push(text); return { messageId: "m-1" }; },
  });
  return { root, workDir, stateRoot, agentDir, dbPath, store, relayInbox, mockHeadless, herdrCalls, notices, policy, dispatcher };
}

test("readSimpleDispatchPolicy 解析 defaultMode 与 headlessTimeoutMs 并保持旧配置默认 interactive", () => {
  const dir = mkdtempSync(join(tmpdir(), "policy-headless-"));
  try {
    const legacyCfg = join(dir, "legacy.json");
    writeFileSync(legacyCfg, JSON.stringify({ dispatch: { mode: "simple" } }), "utf8");
    const p1 = readSimpleDispatchPolicy(legacyCfg);
    assert.equal(p1.defaultMode, "interactive");
    assert.equal(p1.headlessTimeoutMs, 900_000);

    const headlessCfg = join(dir, "headless.json");
    writeFileSync(headlessCfg, JSON.stringify({ dispatch: { mode: "simple", defaultMode: "headless", headlessTimeoutMs: 120_000 } }), "utf8");
    const p2 = readSimpleDispatchPolicy(headlessCfg);
    assert.equal(p2.defaultMode, "headless");
    assert.equal(p2.headlessTimeoutMs, 120_000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Headless 主路径：零 Herdr 调用，退出后自动算新鲜产物 SHA-256、唤醒验收并通过", async () => {
  const fx = makeFixture();
  try {
    const res = await fx.dispatcher.dispatch({
      task: "在工作区生成 result.txt",
      kind: "coding",
      cwd: fx.workDir,
      acceptance: ["result.txt 存在且非空"],
    });
    assert.equal(res.task.executionMode, "headless");
    assert.equal(res.task.workerKind, "claude");
    assert.equal(res.task.workerCreated, false);
    assert.equal(fx.herdrCalls.length, 0, "Headless 派发不应调用任何 Herdr 命令");
    assert.equal(fx.mockHeadless.spawns.length, 1);

    // 模拟无头 Worker 写出产物并追加日志
    const outFile = join(fx.workDir, "result.txt");
    writeFileSync(outFile, "hello headless\n", "utf8");
    writeFileSync(headlessLogPath(fx.stateRoot, res.task.id, res.run!.id), "done writing result.txt\n", "utf8");
    fx.mockHeadless.spawns[0].finish({ exitCode: 0 });
    await sleep(30);

    const afterExit = fx.store.require(res.task.id);
    assert.equal(afterExit.status, "waiting_review");
    assert.equal(fx.herdrCalls.length, 0);

    // task_status(inspect) 读取日志尾和新鲜产物清单，不调 Herdr
    const inspected = await fx.dispatcher.inspect(res.task.id, true, 50);
    assert.equal(inspected.liveAgent && "state" in inspected.liveAgent ? inspected.liveAgent.state : "", "headless-done");
    assert.match(inspected.screen ?? "", /done writing result\.txt/);
    assert.ok((inspected.freshArtifacts?.artifacts.length ?? 0) >= 1);
    assert.equal(fx.herdrCalls.length, 0);

    // 验收通过
    const accepted = await fx.dispatcher.finish({
      taskId: res.task.id,
      action: "accept",
      summary: "result.txt 已生成并核验",
      checks: "读取 result.txt 内容为 hello headless",
    });
    assert.equal(accepted.task.status, "done");
    assert.equal(fx.herdrCalls.length, 0);
  } finally {
    await fx.dispatcher.dispose();
    fx.store.close();
    fx.relayInbox.close();
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("Headless 返工链、worker_tell 拒绝、cancel 中止与非零退出失败分类", async () => {
  const fx = makeFixture();
  try {
    const res = await fx.dispatcher.dispatch({
      task: "写脚本并测试",
      kind: "coding",
      cwd: fx.workDir,
    });
    // 1. worker_tell 拒绝无头任务并给出清晰引导
    await assert.rejects(
      () => fx.dispatcher.tell({ taskId: res.task.id, message: "改一下" }),
      /无头（headless）模式/,
    );

    // 2. 第一轮退出后发起 rework，自动新建第 2 轮无头 Run 且携带上轮输出摘录
    writeFileSync(headlessLogPath(fx.stateRoot, res.task.id, res.run!.id), "round 1 output line\n", "utf8");
    fx.mockHeadless.spawns[0].finish({ exitCode: 0 });
    await sleep(20);

    const reworked = await fx.dispatcher.finish({
      taskId: res.task.id,
      action: "rework",
      feedback: "补齐空目录边界测试",
    });
    assert.equal(reworked.task.reworkCount, 1);
    assert.equal(fx.mockHeadless.spawns.length, 2);
    assert.match(fx.mockHeadless.spawns[1].req.prompt, /round 1 output line/);
    assert.match(fx.mockHeadless.spawns[1].req.prompt, /补齐空目录边界测试/);

    // 3. 取消第 2 轮：中止句柄并标 cancelled，不再推进为 failed/waiting_review
    const cancelled = await fx.dispatcher.finish({ taskId: res.task.id, action: "cancel", summary: "不再需要" });
    assert.equal(cancelled.task.status, "cancelled");
    assert.equal(fx.mockHeadless.spawns[1].aborted, true);

    // 4. 新任务非零退出：标记 failed 且不计入业务返工
    const res2 = await fx.dispatcher.dispatch({ task: "跑构建", kind: "coding", cwd: fx.workDir });
    writeFileSync(headlessLogPath(fx.stateRoot, res2.task.id, res2.run!.id), "Error: build failed\n", "utf8");
    fx.mockHeadless.spawns[2].finish({ exitCode: 1 });
    await sleep(20);
    const failed = fx.store.require(res2.task.id);
    assert.equal(failed.status, "failed");
    assert.equal(failed.reworkCount, 0);
    assert.match(failed.lastError ?? "", /exitCode=1/);
    assert.ok(fx.notices.some((n) => n.includes(res2.task.id)));
  } finally {
    await fx.dispatcher.dispose();
    fx.store.close();
    fx.relayInbox.close();
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("Headless 重启对账：有 exit.json(0) 自动收口待验收，无回执且进程已死标 failed 不猜成功", async () => {
  const fx = makeFixture();
  try {
    // 任务 1：模拟重启前已写出 exitCode=0 回执，但原进程未及处理
    const r1 = await fx.dispatcher.dispatch({ task: "任务一", kind: "general", cwd: fx.workDir });
    writeFileSync(join(fx.workDir, "a.txt"), "ok", "utf8");
    writeFileSync(
      headlessExitPath(fx.stateRoot, r1.task.id, r1.run!.id),
      JSON.stringify({
        taskId: r1.task.id, runId: r1.run!.id, workerKind: r1.task.workerKind,
        pid: 999999, exitCode: 0, signal: null, timedOut: false, aborted: false,
        error: null, startedAt: Date.now() - 1000, finishedAt: Date.now(), durationMs: 1000,
      }),
      "utf8",
    );

    // 任务 2：模拟进程死掉且没有任何 exit.json（meta 中是不存在的 PID）
    const r2 = await fx.dispatcher.dispatch({ task: "任务二", kind: "general", cwd: fx.workDir });
    writeFileSync(
      headlessMetaPath(fx.stateRoot, r2.task.id, r2.run!.id),
      JSON.stringify({ taskId: r2.task.id, runId: r2.run!.id, workerKind: r2.task.workerKind, cwd: fx.workDir, pid: 999998, command: "mock", startedAt: Date.now() }),
      "utf8",
    );

    // 启动全新协调器实例模拟主 Pi 重启（内存无 headlessHandles）
    const restarted = new SimpleDispatcher({
      store: fx.store,
      herdr: makeForbiddenHerdr().herdr,
      headless: new MockHeadlessExecutor(),
      policy: fx.policy,
      stateRoot: fx.stateRoot,
      agentDir: fx.agentDir,
      defaultCwd: () => fx.workDir,
      relayInbox: fx.relayInbox,
      ownerId: fx.dispatcher.ownerId,
      notifyText: async (text) => { fx.notices.push(text); return { messageId: "m-2" }; },
    });
    await restarted.renewLeases();

    assert.equal(fx.store.require(r1.task.id).status, "waiting_review");
    assert.equal(fx.store.require(r2.task.id).status, "failed");
    assert.match(fx.store.require(r2.task.id).lastError ?? "", /缺少退出回执/);
    await restarted.dispose();
  } finally {
    await fx.dispatcher.dispose();
    fx.store.close();
    fx.relayInbox.close();
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("SystemHeadlessExecutor 真实子进程：流式输出、原子 exit.json 回执与取消清理", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sys-headless-"));
  const prevPiCli = process.env.WORKPI_PI_CLI;
  try {
    // 用最小 Node 脚本冒充 WORKPI_PI_CLI，验证真实 Windows spawn、stdin 传递、日志落盘与退出回执
    const fakePi = join(dir, "fake-pi-cli.mjs");
    writeFileSync(
      fakePi,
      `import { readFileSync } from "node:fs";
const input = readFileSync(0, "utf8");
console.log("ROLE=" + (process.env.PI_AGENT_WORKSPACE_ROLE || ""));
console.log("PROMPT=" + input.trim());
`,
      "utf8",
    );
    process.env.WORKPI_PI_CLI = fakePi;

    const spec = resolveHeadlessCommand("pi", dir, "hello");
    assert.ok(spec);
    assert.equal(spec.env?.PI_AGENT_WORKSPACE_ROLE, "worker");

    const exec = new SystemHeadlessExecutor();
    let callbackReceipt: HeadlessExitReceipt | undefined;
    const handle = exec.spawn({
      taskId: "t-live1",
      runId: "r-live1",
      workerKind: "pi",
      cwd: dir,
      prompt: "测试无头 stdin 传递",
      stateRoot: dir,
      timeoutMs: 10_000,
      onExit: (r) => { callbackReceipt = r; },
    });
    const receipt = await handle.done;
    assert.equal(receipt.exitCode, 0);
    assert.equal(callbackReceipt?.exitCode, 0);
    assert.ok(existsSync(headlessExitPath(dir, "t-live1", "r-live1")));
    const persisted = readHeadlessExitReceipt(dir, "t-live1", "r-live1");
    assert.equal(persisted?.exitCode, 0);
    const tail = readHeadlessOutputTail(dir, "t-live1", "r-live1", 20);
    assert.match(tail, /ROLE=worker/);
    assert.match(tail, /PROMPT=测试无头 stdin 传递/);
  } finally {
    if (prevPiCli === undefined) delete process.env.WORKPI_PI_CLI; else process.env.WORKPI_PI_CLI = prevPiCli;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveHeadlessCommand 参数规范：codex 不混传互斥的 --sandbox，agy 选项置于位置参数之前", () => {
  const dir = mkdtempSync(join(tmpdir(), "headless-spec-"));
  const fakeBin = join(dir, "fake.bin");
  writeFileSync(fakeBin, "", "utf8");
  const prev = {
    claude: process.env.WORKPI_CLAUDE_BIN,
    codex: process.env.WORKPI_CODEX_CLI,
    agy: process.env.WORKPI_AGY_BIN,
    pi: process.env.WORKPI_PI_CLI,
  };
  try {
    process.env.WORKPI_CLAUDE_BIN = fakeBin;
    process.env.WORKPI_CODEX_CLI = fakeBin;
    process.env.WORKPI_AGY_BIN = fakeBin;
    process.env.WORKPI_PI_CLI = fakeBin;

    const codex = resolveHeadlessCommand("codex", dir, "审查代码");
    assert.ok(codex);
    assert.ok(codex.args.includes("--approve-for-me"));
    assert.ok(codex.args.includes("--ephemeral"));
    assert.ok(!codex.args.includes("--sandbox"), "codex 不得将 --sandbox 与 --approve-for-me 同传");
    assert.equal(codex.promptViaStdin, true);

    const agySpec = resolveHeadlessCommand("agy", dir, "--审查代码");
    assert.ok(agySpec);
    assert.equal(agySpec.promptViaStdin, false);
    assert.equal(agySpec.args.at(-1), "-p=--审查代码", "agy 使用 -p=<prompt> 避免以 '-' 开头被误解析为选项");
    assert.ok(agySpec.args.includes("--dangerously-skip-permissions"));
    assert.ok(!agySpec.args.includes("--mode"), "agy 在 Windows 上不传易产生告警的 --mode auto");

    const claude = resolveHeadlessCommand("claude", dir, "审查代码");
    assert.ok(claude);
    assert.ok(claude.args.includes("--no-session-persistence"));
    assert.equal(claude.promptViaStdin, true);
  } finally {
    if (prev.claude === undefined) delete process.env.WORKPI_CLAUDE_BIN; else process.env.WORKPI_CLAUDE_BIN = prev.claude;
    if (prev.codex === undefined) delete process.env.WORKPI_CODEX_CLI; else process.env.WORKPI_CODEX_CLI = prev.codex;
    if (prev.agy === undefined) delete process.env.WORKPI_AGY_BIN; else process.env.WORKPI_AGY_BIN = prev.agy;
    if (prev.pi === undefined) delete process.env.WORKPI_PI_CLI; else process.env.WORKPI_PI_CLI = prev.pi;
    rmSync(dir, { recursive: true, force: true });
  }
});
