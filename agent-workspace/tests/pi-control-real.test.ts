/**
 * 真实 Pi 的隔离验证。
 *
 * 使用唯一的 Pi 运行时（resolvePiCli 解析，与 evidence-runner 同一入口）、隔离的 agent 目录、
 * 隔离的会话目录、RPC 模式与本地模拟 provider（不加载 Telegram 桥接、不调用外部模型）。
 * 模拟 provider 只为让真实 Pi 走完一个回合并落盘会话（Pi 在出现第一条 assistant 消息前不写会话文件）。
 *
 * 默认跳过；显式运行：
 *   $env:WORK_PI_REAL_TEST="1"; npx tsx --import ./tests/helpers/isolated-environment.mjs --test tests/pi-control-real.test.ts
 */
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { resolvePiCli } from "../src/evidence-runner.ts";
import {
  SELFTEST_ENV,
  ensureControlLayout,
  instancesDir,
  readRecentOps,
  type PiControlOp,
} from "../src/pi-control-files.mjs";

const extensionPath = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const supervisorPath = fileURLToPath(new URL("../src/pi-supervisor.mjs", import.meta.url));
const realTestEnabled = process.env.WORK_PI_REAL_TEST === "1";
const skipReason = realTestEnabled ? false : "设置 WORK_PI_REAL_TEST=1 后运行真实 Pi 隔离验证";

interface MockProvider {
  port: number;
  close: () => Promise<void>;
}

/** 本地模拟 OpenAI 兼容服务：只回一句带标记的文本，不访问外部网络。 */
async function startMockProvider(marker: string): Promise<MockProvider> {
  const server: Server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      if (request.url?.includes("/models")) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ object: "list", data: [{ id: "mock-model", object: "model" }] }));
        return;
      }
      if (request.url?.includes("/chat/completions")) {
        const id = `chatcmpl-mock-${Date.now()}`;
        const stamp = Math.floor(Date.now() / 1000);
        const chunk = (delta: Record<string, unknown>, finish: string | null = null, extra: Record<string, unknown> = {}) =>
          `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created: stamp, model: "mock-model", choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`;
        response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        response.write(chunk({ role: "assistant", content: marker }));
        response.write(chunk({}, "stop", { usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 } }));
        response.write("data: [DONE]\n\n");
        response.end();
        return;
      }
      response.writeHead(404, { "content-type": "application/json" });
      response.end('{"error":"not found"}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    port,
    close: () => new Promise<void>((resolve) => { server.close(() => resolve()); }),
  };
}

interface RealRun {
  root: string;
  controlDir: string;
  agentDir: string;
  sessionDir: string;
  marker: string;
  proc: ChildProcess;
  exit: Promise<{ code: number | null; signal: string | null }>;
  stderr: () => string;
  stop: () => Promise<void>;
}

function startRealRun(selftest: string, providerPort: number, marker: string): RealRun {
  const root = mkdtempSync(join(tmpdir(), "pi-control-real-"));
  const controlDir = ensureControlLayout(join(root, "pi-control"));
  const agentDir = join(root, "agent");
  const sessionDir = join(root, "sessions");
  const projectDir = join(root, "project");
  for (const dir of [agentDir, sessionDir, projectDir]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ quietStartup: true }), "utf8");
  writeFileSync(join(agentDir, "models.json"), JSON.stringify({
    providers: {
      mock: {
        baseUrl: `http://127.0.0.1:${providerPort}/v1`,
        api: "openai-completions",
        apiKey: "mock-key",
        models: [{ id: "mock-model", name: "Mock Model", reasoning: false, input: ["text"], contextWindow: 8_192, maxTokens: 1_024 }],
      },
    },
  }), "utf8");

  const piCli = resolvePiCli();
  assert.equal(existsSync(piCli), true, `Pi 运行时入口不存在：${piCli}`);

  const proc = spawn(process.execPath, [
    supervisorPath,
    "--node", process.execPath,
    "--pi-entry", piCli,
    "--control-dir", controlDir,
    "--cwd", projectDir,
    "--poll-ms", "100",
    "--commit-timeout-ms", "30000",
    "--ready-timeout-ms", "30000",
    "--exit-unconfirmed-ms", "60000",
    "--",
    "--mode", "rpc",
    "--no-extensions",
    "-e", extensionPath,
    "--session-dir", sessionDir,
    "--provider", "mock",
    "--model", "mock-model",
  ], {
    env: {
      ...process.env,
      PI_CODING_AGENT_DIR: agentDir,
      PI_AGENT_WORKSPACE_ROLE: "main",
      PI_AGENT_WORKSPACE_DB: join(root, "workspace.db"),
      PI_AGENT_DELIVERY_DB: join(root, "delivery.db"),
      PI_AGENT_MAIL_DB: join(root, "mail.db"),
      PI_AGENT_PI_POLL_MS: "4000",
      PI_AGENT_PI_APPROVAL_TIMEOUT_MS: "25000",
      PI_AGENT_PI_READY_BRIDGE_WAIT_MS: "1500",
      PI_OFFLINE: "1",
      [SELFTEST_ENV]: selftest,
      ...(process.env.PI_CLI_PATH ? { PI_CLI_PATH: process.env.PI_CLI_PATH } : {}),
    },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  const stderrChunks: Buffer[] = [];
  proc.stderr?.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
  proc.stdout?.on("data", () => { /* RPC 事件流不参与断言 */ });
  const exit = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
    proc.once("exit", (code: number | null, signal: NodeJS.Signals | null) => resolve({ code, signal }));
  });
  return {
    root,
    controlDir,
    agentDir,
    sessionDir,
    marker,
    proc,
    exit,
    stderr: () => Buffer.concat(stderrChunks).toString(),
    async stop() {
      if (proc.exitCode === null && proc.signalCode === null) {
        try { execFileSync("taskkill.exe", ["/PID", String(proc.pid), "/T", "/F"], { stdio: "ignore" }); } catch { proc.kill(); }
        await exit;
      }
    },
  };
}

async function waitFor<T>(label: string, timeoutMs: number, probe: () => T | undefined): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`等待超时：${label}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

function poke(run: RealRun, command: Record<string, unknown>): void {
  try {
    run.proc.stdin?.write(`${JSON.stringify(command)}\n`);
  } catch {
    // 子进程可能已退出；调用方的轮询会看到结果或超时。
  }
}

interface InstanceRef {
  instanceId: string;
  sessionFile: string;
}

function newestInstanceRecord(run: RealRun, excludeInstanceId?: string): InstanceRef | undefined {
  let names: string[] = [];
  try { names = readdirSync(instancesDir(run.controlDir)); } catch { return undefined; }
  const records = names
    .filter((name) => name.endsWith(".json"))
    .map((name) => JSON.parse(readFileSync(join(instancesDir(run.controlDir), name), "utf8")) as {
      instanceId?: string; session?: { sessionFile?: string }; startedAtMs?: number;
    })
    .filter((record) => Boolean(record.instanceId) && record.instanceId !== excludeInstanceId)
    .sort((left, right) => (left.startedAtMs ?? 0) - (right.startedAtMs ?? 0));
  const newest = records.at(-1);
  return newest?.instanceId && newest.session?.sessionFile
    ? { instanceId: newest.instanceId, sessionFile: newest.session.sessionFile }
    : undefined;
}

/**
 * 用模拟 provider 驱动一次真实 Pi 回合，让指定实例的会话落盘（并写入唯一标记）。
 * `excludeInstanceId` 用于等待"下一个"实例，避免命中上一个实例的记录。
 */
async function driveTurn(run: RealRun, label: string, excludeInstanceId?: string): Promise<InstanceRef> {
  const instance = await waitFor(`${label}：实例登记`, 120_000, () => newestInstanceRecord(run, excludeInstanceId));
  const { sessionFile } = instance;
  if (existsSync(sessionFile) && readFileSync(sessionFile, "utf8").includes(run.marker)) return instance;
  poke(run, { id: `prompt-${Date.now()}`, type: "prompt", message: `reply with the marker (${label})` });
  await waitFor(`${label}：会话落盘并包含标记`, 90_000, () => {
    if (!existsSync(sessionFile)) return undefined;
    const content = readFileSync(sessionFile, "utf8");
    return content.includes(run.marker) ? true : undefined;
  });
  return instance;
}

/**
 * RPC 模式只在处理输入行后才检查退出请求，所以提交后需要喂一条无害命令；
 * 该输入经监督器继承的 stdin 管道到达真实 Pi 子进程。
 */
function waitForFinishedOp(run: RealRun, kind: "new" | "restart", timeoutMs: number): Promise<PiControlOp> {
  let lastPokeAt = 0;
  let pokeCount = 0;
  return waitFor(`控制操作 ${kind} 完成`, timeoutMs, () => {
    const op = readRecentOps(run.controlDir).find((candidate) => candidate.request?.kind === kind && candidate.result !== undefined);
    if (op) return op;
    const committed = readRecentOps(run.controlDir).find((candidate) => candidate.request?.kind === kind && candidate.commit?.state === "committing");
    if (committed && Date.now() - lastPokeAt > 400) {
      lastPokeAt = Date.now();
      pokeCount += 1;
      poke(run, { id: `poke-${pokeCount}`, type: "get_state" });
    }
    return undefined;
  });
}

test("real Pi: /new creates a different session, then /restart restores the exact session file", { skip: skipReason, timeout: 360_000 }, async () => {
  const marker = `MOCK-MARK-${Date.now().toString(36)}`;
  const provider = await startMockProvider(marker);
  const run = startRealRun("new,restart", provider.port, marker);
  try {
    const first = await driveTurn(run, "第一个实例");
    const firstSessionFile = first.sessionFile;
    const firstOp = await waitForFinishedOp(run, "new", 180_000);
    const firstRequest = firstOp.request!;
    assert.equal(firstOp.result?.outcome, "restarted", `第一个操作应完成：${JSON.stringify(firstOp.result)}\n${run.stderr()}`);
    assert.ok(firstRequest.session.sessionId, "第一个操作必须记录原会话 ID");
    assert.equal(firstRequest.session.sessionFile, firstSessionFile);
    assert.equal(existsSync(firstSessionFile), true, "操作前的会话文件必须存在");
    assert.notEqual(firstOp.result?.new?.sessionId, firstRequest.session.sessionId, "/new 必须产生不同的会话 ID");
    assert.equal(firstOp.result?.new?.sessionArg, undefined, "/new 不得携带 --session");
    assert.equal(existsSync(firstRequest.session.sessionFile), true, "旧会话文件必须保留");
    assert.equal(firstOp.result?.sessionExpectationViolated, false);

    const second = await driveTurn(run, "第二个实例", first.instanceId);
    const secondSessionFile = second.sessionFile;
    assert.notEqual(secondSessionFile, firstSessionFile, "第二个实例应在不同的会话文件上工作");
    assert.match(readFileSync(secondSessionFile, "utf8"), new RegExp(marker), "第二个实例的会话应包含本轮标记");
    const secondOp = await waitForFinishedOp(run, "restart", 180_000);
    const secondRequest = secondOp.request!;
    assert.equal(secondOp.result?.outcome, "restarted", `第二个操作应完成：${JSON.stringify(secondOp.result)}\n${run.stderr()}`);
    assert.equal(secondRequest.session.sessionId, firstOp.result?.new?.sessionId, "第二个操作必须发生在第一个操作建立的新会话上");
    assert.equal(secondRequest.session.sessionFile, secondSessionFile);
    assert.equal(secondOp.result?.new?.sessionId, secondRequest.session.sessionId, "/restart 必须恢复同一会话 ID");
    assert.equal(secondOp.result?.new?.sessionArg, secondRequest.session.sessionFile, "/restart 必须携带精确会话文件");
    assert.equal(secondOp.result?.sessionExpectationViolated, false);
    assert.equal(secondOp.result?.new?.leafId, secondRequest.session.leafId, "恢复后的活动分支应与操作前一致");
    const resumed = readFileSync(secondSessionFile, "utf8");
    assert.match(resumed, new RegExp(marker), "恢复后的会话文件必须仍包含原对话");
    assert.match(resumed, /"role":"assistant"/u, "恢复后的会话文件应保留助手回复");

    const ops = readRecentOps(run.controlDir);
    assert.equal(ops.length, 2, `只应有两个控制操作：${ops.map((op) => `${op.request?.kind}:${op.result?.outcome}`).join(", ")}`);
    const instances = readdirSync(instancesDir(run.controlDir)).filter((name) => name.endsWith(".json"));
    assert.equal(instances.length, 3, "三段实例登记：原实例与两次替代实例");
    for (const op of ops) {
      assert.notEqual(op.notice?.delivered, true, "隔离环境没有 Telegram 桥接，通知不得标记为已送达");
    }
  } finally {
    await run.stop();
    await provider.close();
  }
});

test("real Pi: /new keeps the old history intact and starts without copying it", { skip: skipReason, timeout: 300_000 }, async () => {
  const marker = `MOCK-KEEP-${Date.now().toString(36)}`;
  const provider = await startMockProvider(marker);
  const run = startRealRun("new", provider.port, marker);
  try {
    const oldSessionFile = (await driveTurn(run, "唯一实例")).sessionFile;
    const op = await waitForFinishedOp(run, "new", 180_000);
    const request = op.request!;
    assert.equal(op.result?.outcome, "restarted", `${JSON.stringify(op.result)}\n${run.stderr()}`);
    assert.equal(request.session.sessionFile, oldSessionFile);
    assert.equal(existsSync(oldSessionFile), true, "操作前的会话文件必须存在");
    assert.match(readFileSync(oldSessionFile, "utf8"), new RegExp(marker), "旧会话内容必须保留");

    const sessionFiles = readdirSync(run.sessionDir).map((name) => join(run.sessionDir, name));
    assert.equal(sessionFiles.includes(oldSessionFile), true, "旧会话文件必须保留在同一会话目录");
    for (const file of sessionFiles) {
      if (file === oldSessionFile) continue;
      const content = readFileSync(file, "utf8");
      assert.ok(!content.includes(request.session.sessionId), "新会话不得复制旧会话内容");
      assert.ok(statSync(file).size < 4_096, "新会话不应包含复制的旧对话");
    }
    const oldLines = readFileSync(oldSessionFile, "utf8").trim().split("\n");
    assert.ok(oldLines.length >= 5, "旧会话应保留完整对话（会话头、模型、用户与助手条目）");
    assert.notEqual(op.result?.new?.sessionId, request.session.sessionId, "/new 必须产生不同的会话 ID");
  } finally {
    await run.stop();
    await provider.close();
  }
});
