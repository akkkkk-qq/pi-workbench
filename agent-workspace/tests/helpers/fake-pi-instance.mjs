#!/usr/bin/env node
/**
 * 假 Pi 子进程：只实现监督器协议关心的行为——实例登记、就绪证据、可控退出——
 * 用于隔离验证控制目录协议与故障路径。它不加载真实 Pi，不调用模型，也不访问网络。
 *
 * 行为由环境变量驱动：
 *  - PI_AGENT_PI_CONTROL_DIR / PI_AGENT_PI_INSTANCE_ID：由监督器注入。
 *  - FAKE_PI_SPEC：JSON。{ mode?: 'fail-fast' | 'ignore-exit', exitCode?: number }
 * 命令文件：<controlDir>/fake/<instanceId>.cmd = { action: 'ready' | 'exit' | 'force-exit', code? }
 * 回执文件：<controlDir>/fake/<instanceId>.done = { action, atMs }
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

const controlDir = process.env.PI_AGENT_PI_CONTROL_DIR;
const instanceId = process.env.PI_AGENT_PI_INSTANCE_ID;
if (!controlDir || !instanceId) {
  process.stderr.write("[fake-pi] 缺少控制目录或实例标识\n");
  process.exit(2);
}
const spec = JSON.parse(process.env.FAKE_PI_SPEC ?? "{}");
const args = process.argv.slice(2);

function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

function flagValue(name) {
  const index = args.indexOf(name);
  if (index !== -1) {
    const token = args[index + 1];
    if (token && !token.startsWith("--")) return token;
  }
  const equals = args.find((entry) => entry.startsWith(`${name}=`));
  return equals ? equals.slice(name.length + 1) : undefined;
}

const sessionDir = flagValue("--session-dir") ?? join(controlDir, "fake-sessions");
const requestedSession = flagValue("--session") ?? flagValue("--session-id");
mkdirSync(sessionDir, { recursive: true });

function sessionIdFromPath(path) {
  const name = basename(path).replace(/\.jsonl$/u, "");
  const underscore = name.lastIndexOf("_");
  const candidate = underscore === -1 ? name : name.slice(underscore + 1);
  return candidate || `session-${instanceId}`;
}

let sessionId;
let sessionFile;
if (requestedSession) {
  sessionId = sessionIdFromPath(requestedSession);
  sessionFile = requestedSession;
  if (!existsSync(sessionFile)) {
    process.stderr.write(`[fake-pi] 找不到会话文件：${sessionFile}\n`);
    process.exit(3);
  }
} else {
  sessionId = `fresh-${instanceId}`;
  const stamp = new Date().toISOString().replace(/[:.]/gu, "-");
  sessionFile = join(sessionDir, `${stamp}_${sessionId}.jsonl`);
  writeFileSync(sessionFile, `${JSON.stringify({ type: "session", id: sessionId, cwd: process.cwd() })}\n`, "utf8");
}

writeJson(join(controlDir, "instances", `${instanceId}.json`), {
  version: 1,
  instanceId,
  pid: process.pid,
  startedAtMs: Date.now(),
  role: "main",
  mode: "fake",
  session: { sessionId, sessionFile, sessionDir, leafId: "leaf-1" },
});

if (spec.mode === "fail-fast") {
  process.stderr.write("[fake-pi] fail-fast：就绪前退出\n");
  process.exit(spec.exitCode ?? 7);
}

if (spec.mode === "fail-fast-on-relaunch") {
  // 只在作为替代实例（监督器已写入属于本实例的 relaunch 声明）时失败。
  const deadline = Date.now() + 1_500;
  for (;;) {
    if (readRelaunchForMe()) {
      process.stderr.write("[fake-pi] fail-fast-on-relaunch：就绪前退出\n");
      process.exit(spec.exitCode ?? 7);
    }
    if (Date.now() > deadline) break;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

const commandPath = join(controlDir, "fake", `${instanceId}.cmd`);
const donePath = join(controlDir, "fake", `${instanceId}.done`);

function readRelaunchForMe() {
  let ids = [];
  try {
    ids = readdirSync(join(controlDir, "ops"), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return undefined;
  }
  for (const opId of ids) {
    const relaunch = readJson(join(controlDir, "ops", opId, "relaunch.json"));
    if (relaunch?.instanceId === instanceId) return { opId, relaunch };
  }
  return undefined;
}

let readyReported = false;

const timer = setInterval(() => {
  const command = readJson(commandPath);
  if (!command) return;
  if (command.action === "ready") {
    if (readyReported) return;
    const found = readRelaunchForMe();
    if (!found) return;
    const expected = found.relaunch.expectedSession === "same" ? "same" : "different";
    const expectationSatisfied = expected === "same"
      ? sessionId === found.relaunch.sessionId
      : sessionId !== found.relaunch.sessionId;
    writeJson(join(controlDir, "ops", found.opId, "ready.json"), {
      version: 1,
      instanceId,
      pid: process.pid,
      readyAtMs: Date.now(),
      session: { sessionId, sessionFile, sessionDir, leafId: "leaf-1" },
      expected,
      expectationSatisfied,
      bridge: { present: false },
    });
    writeJson(donePath, { action: "ready", atMs: Date.now() });
    readyReported = true;
    return;
  }
  if (command.action === "force-exit" || (command.action === "exit" && spec.mode !== "ignore-exit")) {
    writeJson(donePath, { action: command.action, atMs: Date.now() });
    process.exit(command.code ?? 0);
  }
  if (command.action === "exit" && spec.mode === "ignore-exit") {
    writeJson(donePath, { action: "ignored-exit", atMs: Date.now() });
  }
}, 50);
