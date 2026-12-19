// 扩展侧控制服务的测试：注入依赖，不启动真实 Pi、不发送真实 Telegram 消息。
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { PiControl, readActiveOperation, type PiControlDeps } from "../src/pi-control.ts";
import type { ChannelOrigin, RelayChannelAuthority, RuntimeRelayOwner } from "../src/internal-control.ts";
import { ChannelRouter } from "../src/channel-router.ts";
import {
  CONTROL_DIR_ENV,
  INSTANCE_ID_ENV,
  ensureControlLayout,
  opFilePath,
  readActiveClaim,
  readJsonValue,
  readRecentOps,
  releaseActiveClaim,
  writeJsonAtomic,
  writeSupervisorRecord,
  type PiControlOp,
  type PiControlRequest,
} from "../src/pi-control-files.mjs";

interface Harness {
  dir: string;
  control: PiControl;
  ctx: ExtensionContext;
  clock: { value: number };
  owner: { value: RuntimeRelayOwner | undefined };
  sent: string[];
  shutdownCalls: number;
  instanceId: string;
  session: { sessionId: string; sessionFile: string; sessionDir: string; leafId: string };
  waitForFile: (path: string, timeoutMs?: number) => Promise<Record<string, unknown>>;
}

function layerFiles(dir: string, options: { threadMode?: string; automaticCleanup?: boolean } = {}): void {
  mkdirSync(join(dir, "tmp", "telegram"), { recursive: true });
  writeFileSync(join(dir, "telegram.json"), JSON.stringify({
    profiles: { default: { botToken: "not-a-real-token", botId: 99, allowedUserId: 42 } },
    ...(options.automaticCleanup === undefined ? {} : { threads: { automaticCleanup: options.automaticCleanup } }),
  }), "utf8");
  writeFileSync(join(dir, "tmp", "telegram", "state.json"), JSON.stringify({
    runtime: { botThreadMode: options.threadMode ?? "disabled", pollingActive: true },
  }), "utf8");
}

function harness(overrides: Partial<PiControlDeps> & { withSupervisor?: boolean; withLayers?: boolean } = {}): Harness {
  const dir = ensureControlLayout(mkdtempSync(join(tmpdir(), "pi-control-test-")));
  const instanceId = "instance-under-test";
  const clock = { value: Date.now() };
  const owner: { value: RuntimeRelayOwner | undefined } = { value: undefined };
  const sent: string[] = [];
  const shutdown = { calls: 0 };
  const session = {
    sessionId: "session-1",
    sessionFile: join(dir, "sessions", "2026-01-01T00-00-00-000Z_session-1.jsonl"),
    sessionDir: join(dir, "sessions"),
    leafId: "leaf-1",
  };
  mkdirSync(session.sessionDir, { recursive: true });
  writeFileSync(session.sessionFile, `${JSON.stringify({ type: "session", id: session.sessionId, cwd: dir })}\n`, "utf8");
  if (overrides.withLayers !== false) layerFiles(dir);
  if (overrides.withSupervisor !== false) {
    writeSupervisorRecord(dir, {
      instanceId,
      supervisorPid: process.pid,
      childPid: process.pid,
      childInstanceId: instanceId,
      startedAtMs: clock.value,
      heartbeatAtMs: clock.value,
      controlDir: dir,
    });
  }
  const ctx = {
    mode: "tui",
    sessionManager: {
      getSessionId: () => session.sessionId,
      getSessionFile: () => session.sessionFile,
      getSessionDir: () => session.sessionDir,
      getLeafId: () => session.leafId,
    },
    shutdown: () => { shutdown.calls += 1; },
  } as unknown as ExtensionContext;
  const control = new PiControl({
    agentDir: dir,
    background: true,
    env: { [CONTROL_DIR_ENV]: dir, [INSTANCE_ID_ENV]: instanceId },
    relayOwner: () => owner.value,
    sendNotice: async (text) => { sent.push(text); return { ok: true, messageIds: [sent.length] }; },
    now: () => clock.value,
    pollIntervalMs: 60_000,
    approvalTimeoutMs: 5_000,
    readyBridgeWaitMs: 100,
    log: () => {},
    ...overrides,
  });
  control.onSessionStart(ctx);
  return {
    dir, control, clock, owner, sent, instanceId, session, ctx,
    get shutdownCalls() { return shutdown.calls; },
    async waitForFile(path, timeoutMs = 3_000) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const value = readJsonValue(path);
        if (value) return value;
        if (Date.now() > deadline) throw new Error(`等待文件超时：${path}`);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    },
  };
}

function idleOwner(session: { sessionId: string }, overrides: Partial<RuntimeRelayOwner> = {}): RuntimeRelayOwner {
  return {
    pid: process.pid,
    profile: "default",
    sessionId: session.sessionId,
    generation: "gen-1",
    epoch: 1,
    target: { chatId: 42 },
    idle: true,
    ...overrides,
  };
}

test("refuses control on a non-main instance", () => {
  const h = harness({ background: false });
  h.owner.value = idleOwner(h.session);
  const outcome = h.control.submit("new");
  assert.equal(outcome.ok, false);
  assert.match(outcome.text, /不是主实例/);
  h.control.dispose();
});

test("refuses control without a live supervisor registration", () => {
  const h = harness({ withSupervisor: false });
  h.owner.value = idleOwner(h.session);
  const outcome = h.control.submit("new");
  assert.equal(outcome.ok, false);
  assert.match(outcome.text, /监督器未登记/);
  h.control.dispose();
});

test("refuses control when the supervisor heartbeat is stale", () => {
  const h = harness();
  h.owner.value = idleOwner(h.session);
  writeSupervisorRecord(h.dir, {
    instanceId: h.instanceId,
    supervisorPid: process.pid,
    childPid: process.pid,
    childInstanceId: h.instanceId,
    startedAtMs: h.clock.value - 60_000,
    heartbeatAtMs: h.clock.value - 60_000,
    controlDir: h.dir,
  });
  const outcome = h.control.submit("restart");
  assert.equal(outcome.ok, false);
  assert.match(outcome.text, /心跳超时/);
  h.control.dispose();
});

test("refuses when Telegram ownership is absent, foreign, or busy", () => {
  const h = harness();
  assert.match(h.control.submit("new").text, /桥接尚未由本实例接管/);
  h.owner.value = idleOwner(h.session, { pid: process.pid + 1 });
  assert.match(h.control.submit("new").text, /另一个进程/);
  h.owner.value = idleOwner(h.session, { idle: false });
  assert.match(h.control.submit("new").text, /正忙/);
  h.owner.value = idleOwner(h.session, { sessionId: "another-session" });
  assert.match(h.control.submit("new").text, /会话与当前会话不一致/);
  h.control.dispose();
});

test("refuses a second control operation while one is in flight", () => {
  const h = harness();
  h.owner.value = idleOwner(h.session);
  const first = h.control.submit("new");
  assert.equal(first.ok, true);
  const second = h.control.submit("restart");
  assert.equal(second.ok, false);
  assert.match(second.text, /已有控制操作正在进行中/);
  h.control.dispose();
});

test("refuses /restart when the session was never persisted, but accepts /new", () => {
  const h = harness();
  h.owner.value = idleOwner(h.session);
  h.session.sessionFile = "";
  h.control.onSessionStart(h.ctx);
  assert.match(h.control.submit("restart").text, /未落盘/);
  const created = h.control.submit("new");
  assert.equal(created.ok, true);
  h.control.dispose();
});

test("refuses /restart while the session has no file on disk yet", () => {
  const h = harness();
  h.owner.value = idleOwner(h.session);
  h.session.sessionFile = join(h.dir, "sessions", "not-created-yet.jsonl");
  h.control.onSessionStart(h.ctx);
  assert.match(h.control.submit("restart").text, /尚无落盘文件/);
  h.control.dispose();
});

test("refuses when threaded mode would delete the topic on quit unless cleanup is disabled", () => {
  const dir = ensureControlLayout(mkdtempSync(join(tmpdir(), "pi-control-thread-")));
  const instanceId = "instance-thread";
  const session = { sessionId: "session-1", sessionFile: join(dir, "s.jsonl"), sessionDir: dir, leafId: null };
  const ctx = {
    mode: "tui",
    sessionManager: {
      getSessionId: () => session.sessionId,
      getSessionFile: () => session.sessionFile,
      getSessionDir: () => session.sessionDir,
      getLeafId: () => session.leafId,
    },
    shutdown: () => {},
  } as unknown as ExtensionContext;
  const build = (layers: { threadMode?: string; automaticCleanup?: boolean }) => {
    layerFiles(dir, layers);
    writeSupervisorRecord(dir, {
      instanceId, supervisorPid: process.pid, childPid: process.pid, childInstanceId: instanceId,
      startedAtMs: Date.now(), heartbeatAtMs: Date.now(), controlDir: dir,
    });
    const control = new PiControl({
      agentDir: dir,
      background: true,
      env: { [CONTROL_DIR_ENV]: dir, [INSTANCE_ID_ENV]: instanceId },
      relayOwner: () => idleOwner(session, { target: { chatId: 42, threadId: 7 } }),
      sendNotice: async () => ({ ok: true, messageIds: [1] }),
      pollIntervalMs: 60_000,
      log: () => {},
    });
    control.onSessionStart(ctx);
    return control;
  };
  const blocked = build({ threadMode: "threaded" });
  assert.match((blocked.submit("new") as { text: string }).text, /目标是话题/);
  blocked.dispose();
  const allowed = build({ threadMode: "threaded", automaticCleanup: false });
  assert.equal(allowed.submit("new").ok, true);
  allowed.dispose();
});

test("unknown shared thread mode does not block a live non-topic target", () => {
  const h = harness();
  layerFiles(h.dir, { threadMode: "unknown" });
  h.owner.value = idleOwner(h.session);
  try { assert.equal(h.control.submit("new").ok, true); }
  finally { h.control.dispose(); }
});

test("a live topic is guarded even when shared state says disabled", () => {
  const h = harness();
  h.owner.value = idleOwner(h.session, { target: { chatId: 42, threadId: 7 } });
  try { assert.equal(h.control.submit("new").ok, false); }
  finally { h.control.dispose(); }
});

test("Telegram command replay across replacement instances never creates a second operation", async () => {
  const replies: string[] = [];
  const h = harness({ sendControlReply: async text => { replies.push(text); } });
  h.owner.value = idleOwner(h.session);
  const update = { update_id: 100, message: { message_id: 200, text: "/new",
    from: { id: 42 }, chat: { id: 42, type: "private" } } };
  const execution = { updateId: 100, generation: 1, signal: new AbortController().signal,
    isCurrent: () => true, assertCurrent() {} };
  let replacement: PiControl | undefined;
  try {
    assert.equal(await h.control.handleControlUpdate(update, execution), "consume");
    const first = readRecentOps(h.dir)[0]!;
    assert.equal(replies.length, 1);
    h.control.dispose();
    releaseActiveClaim(h.dir, first.opId);
    h.session.sessionId = "session-after-new";
    replacement = new PiControl({ agentDir: h.dir, background: true,
      env: { [CONTROL_DIR_ENV]: h.dir, [INSTANCE_ID_ENV]: h.instanceId },
      relayOwner: () => idleOwner(h.session), sendControlReply: async text => { replies.push(text); },
      pollIntervalMs: 60_000 });
    replacement.onSessionStart(h.ctx);
    assert.equal(await replacement.handleControlUpdate(update, execution), "consume");
    assert.equal(readRecentOps(h.dir).length, 1);
    assert.equal(replies.length, 1, "replay must not emit a misleading second refusal");
    const fresh = { ...update, update_id: 101, message: { ...update.message, message_id: 201 } };
    assert.equal(await replacement.handleControlUpdate(fresh, { ...execution, updateId: 101 }), "consume");
    assert.equal(readRecentOps(h.dir).length, 2, "a genuinely new command still works");
  } finally { h.control.dispose(); replacement?.dispose(); }
});

test("raw control requires authorized identity and a current update fence", async () => {
  const h = harness({ sendControlReply: async () => {} });
  h.owner.value = idleOwner(h.session);
  const update = { update_id: 100, message: { message_id: 200, text: "/new",
    from: { id: 43 }, chat: { id: 42, type: "private" } } };
  const execution = { updateId: 100, generation: 1, signal: new AbortController().signal,
    isCurrent: () => true, assertCurrent() {} };
  try {
    assert.equal(await h.control.handleControlUpdate(update, execution), "pass");
    const authorized = { ...update, message: { ...update.message, from: { id: 42 } } };
    assert.equal(await h.control.handleControlUpdate(authorized), "pass");
    await assert.rejects(h.control.handleControlUpdate(authorized, { ...execution,
      assertCurrent() { throw Error("stale"); } }), /stale/);
    assert.equal(readRecentOps(h.dir).length, 0);
  } finally { h.control.dispose(); }
});

test("shutdown waits for admission reply; failed reply aborts instead of restarting", async () => {
  let release!: () => void;
  const h = harness({ sendControlReply: () => new Promise<void>((_, reject) => { release = () => reject(Error("offline")); }) });
  h.owner.value = idleOwner(h.session);
  const update = { update_id: 100, message: { message_id: 200, text: "/new",
    from: { id: 42 }, chat: { id: 42, type: "private" } } };
  const execution = { updateId: 100, generation: 1, signal: new AbortController().signal,
    isCurrent: () => true, assertCurrent() {} };
  try {
    const pending = h.control.handleControlUpdate(update, execution);
    const op = readRecentOps(h.dir)[0]!;
    writeJsonAtomic(opFilePath(h.dir, op.opId, "approval"), { approved: true });
    h.control.tick();
    assert.equal(h.shutdownCalls, 0);
    release();
    await assert.rejects(pending, /offline/);
    h.control.tick();
    assert.equal(h.shutdownCalls, 0);
    assert.equal(readJsonValue(opFilePath(h.dir, op.opId, "commit"))?.state, "aborted");
  } finally { h.control.dispose(); }
});

test("commit progression: approval then idle re-check then ctx.shutdown", () => {
  const h = harness();
  h.owner.value = idleOwner(h.session);
  const outcome = h.control.submit("restart");
  assert.equal(outcome.ok, true);
  const opId = (outcome as { opId: string }).opId;
  assert.equal(readActiveClaim(h.dir)?.opId, opId);
  const request = readRecentOps(h.dir)[0]?.request;
  assert.equal(request?.kind, "restart");
  assert.equal(request?.session.sessionId, h.session.sessionId);
  assert.equal(request?.session.sessionFile, h.session.sessionFile);
  assert.equal(request?.session.leafId, h.session.leafId, "会话目标必须取提交时刻的实时分支");
  writeJsonAtomic(opFilePath(h.dir, opId, "approval"), { approved: true, decidedAtMs: h.clock.value, supervisorPid: process.pid });
  h.control.tick();
  const commit = readJsonValue(opFilePath(h.dir, opId, "commit")) as { state?: string } | undefined;
  assert.equal(commit?.state, "committing");
  assert.equal(h.shutdownCalls, 1, "提交后必须调用受支持的优雅退出");
  h.control.dispose();
});

test("commit aborts when the final check finds new activity", () => {
  const h = harness();
  h.owner.value = idleOwner(h.session);
  const outcome = h.control.submit("new") as { ok: true; opId: string };
  writeJsonAtomic(opFilePath(h.dir, outcome.opId, "approval"), { approved: true, decidedAtMs: h.clock.value, supervisorPid: process.pid });
  h.owner.value = idleOwner(h.session, { idle: false });
  h.control.tick();
  const commit = readJsonValue(opFilePath(h.dir, outcome.opId, "commit")) as { state?: string; reason?: string };
  assert.equal(commit.state, "aborted");
  assert.equal(commit.reason, "busy_at_commit");
  assert.equal(h.shutdownCalls, 0, "核查失败时绝不能退出或切换");
  h.control.dispose();
});

test("commit aborts on rejection and on approval timeout", () => {
  const rejected = harness();
  rejected.owner.value = idleOwner(rejected.session);
  const first = rejected.control.submit("new") as { ok: true; opId: string };
  writeJsonAtomic(opFilePath(rejected.dir, first.opId, "approval"), { approved: false, decidedAtMs: rejected.clock.value, supervisorPid: process.pid, reason: "session_file_missing" });
  rejected.control.tick();
  assert.equal((readJsonValue(opFilePath(rejected.dir, first.opId, "commit")) as { reason?: string }).reason, "approval_rejected");
  assert.equal(rejected.shutdownCalls, 0);
  rejected.control.dispose();

  const timedOut = harness();
  timedOut.owner.value = idleOwner(timedOut.session);
  const second = timedOut.control.submit("new") as { ok: true; opId: string };
  timedOut.clock.value += 60_000;
  timedOut.control.tick();
  assert.equal((readJsonValue(opFilePath(timedOut.dir, second.opId, "commit")) as { reason?: string }).reason, "approval_timeout");
  assert.equal(timedOut.shutdownCalls, 0);
  timedOut.control.dispose();
});

test("ready reporting binds to the replacement instance and waits for the bridge within the window", () => {
  const h = harness();
  const opId = "op-ready";
  const request: PiControlRequest = {
    version: 1, opId, kind: "restart", instanceId: "old-instance", pid: 1, requestedAtMs: h.clock.value,
    session: { sessionId: h.session.sessionId, sessionFile: h.session.sessionFile, sessionDir: h.session.sessionDir, leafId: "leaf-1" },
    telegram: { profile: "default", target: { chatId: 42 }, generation: "gen-0", epoch: 1, idle: true },
  };
  writeJsonAtomic(opFilePath(h.dir, opId, "request"), request);
  writeJsonAtomic(opFilePath(h.dir, opId, "relaunch"), {
    version: 1, instanceId: h.instanceId, pid: process.pid, opId, kind: "restart",
    spawnedAtMs: h.clock.value, expectedSession: "same", sessionId: h.session.sessionId,
    sessionFile: h.session.sessionFile, sessionDir: h.session.sessionDir,
  });
  h.control.tick();
  assert.equal(readJsonValue(opFilePath(h.dir, opId, "ready")), undefined, "Telegram 未接管且等待窗口未到时不得落就绪证据");
  h.clock.value += 200;
  h.control.tick();
  const ready = readJsonValue(opFilePath(h.dir, opId, "ready")) as { bridge?: { present?: boolean }; expectationSatisfied?: boolean; session?: { sessionId?: string } };
  assert.equal(ready.bridge?.present, false);
  assert.equal(ready.expectationSatisfied, true);
  assert.equal(ready.session?.sessionId, h.session.sessionId);

  const bridged = harness();
  writeJsonAtomic(opFilePath(bridged.dir, opId, "request"), request);
  writeJsonAtomic(opFilePath(bridged.dir, opId, "relaunch"), {
    version: 1, instanceId: bridged.instanceId, pid: process.pid, opId, kind: "new",
    spawnedAtMs: bridged.clock.value, expectedSession: "different", sessionId: "old-session",
    sessionFile: "D:/x.jsonl", sessionDir: "D:/",
  });
  bridged.owner.value = idleOwner(bridged.session);
  bridged.control.tick();
  const readyAfterOwner = readJsonValue(opFilePath(bridged.dir, opId, "ready")) as { bridge?: { present?: boolean }; expectationSatisfied?: boolean };
  assert.equal(readyAfterOwner.bridge?.present, true);
  assert.equal(readyAfterOwner.expectationSatisfied, true);
  h.control.dispose();
  bridged.control.dispose();
});

test("notice delivery records success, never triggers a restart, and reports failures", async () => {
  const h = harness();
  const opId = "op-notice";
  const request: PiControlRequest = {
    version: 1, opId, kind: "restart", instanceId: "old", pid: 1, requestedAtMs: h.clock.value,
    session: { sessionId: "old-session", sessionFile: "D:/x.jsonl", sessionDir: "D:/", leafId: null },
    telegram: { profile: "default", target: { chatId: 42 }, generation: "g", epoch: 1, idle: true },
  };
  writeJsonAtomic(opFilePath(h.dir, opId, "request"), request);
  writeJsonAtomic(opFilePath(h.dir, opId, "result"), { outcome: "restarted", decidedAtMs: h.clock.value, supervisorPid: 1, new: { instanceId: h.instanceId, pid: process.pid, spawnedAtMs: h.clock.value, sessionId: "new-session", bridge: true } });
  h.control.tick();
  const notice = await h.waitForFile(opFilePath(h.dir, opId, "notice"));
  assert.equal(notice.delivered, true);
  assert.equal(h.sent.length, 1);
  assert.match(h.sent[0]!, /完成/);
  assert.equal(readRecentOps(h.dir).length, 1, "通知送达不得创建新的控制操作");
  h.control.dispose();

  const failing = harness({ sendNotice: async () => ({ ok: false, error: "no telegram" }) });
  writeJsonAtomic(opFilePath(failing.dir, opId, "request"), request);
  writeJsonAtomic(opFilePath(failing.dir, opId, "result"), { outcome: "restarted", decidedAtMs: failing.clock.value, supervisorPid: 1, new: { instanceId: failing.instanceId, pid: process.pid, spawnedAtMs: failing.clock.value, sessionId: "new-session", bridge: true } });
  failing.control.tick();
  const failed = await failing.waitForFile(opFilePath(failing.dir, opId, "notice"));
  assert.equal(failed.delivered, false);
  assert.equal(failed.reason, "no telegram");
  assert.equal(readRecentOps(failing.dir).filter((op) => op.request).length, 1, "通知失败不得触发再次新建或重启");
  failing.control.dispose();
});

test("late results from a previous instance are delivered by the current instance", async () => {
  const h = harness();
  const opId = "op-late";
  writeJsonAtomic(opFilePath(h.dir, opId, "request"), {
    version: 1, opId, kind: "new", instanceId: "previous-instance", pid: 1, requestedAtMs: h.clock.value - 60_000,
    session: { sessionId: "s", sessionFile: "D:/x.jsonl", sessionDir: "D:/", leafId: null },
    telegram: { profile: "default", target: { chatId: 42 }, generation: "g", epoch: 1, idle: true },
  });
  writeJsonAtomic(opFilePath(h.dir, opId, "result"), { outcome: "abandoned", decidedAtMs: h.clock.value, supervisorPid: 1, reason: "orphaned_request_at_supervisor_start" });
  h.control.tick();
  const notice = await h.waitForFile(opFilePath(h.dir, opId, "notice"));
  assert.equal(notice.delivered, true);
  assert.match(h.sent[0]!, /作废/);
  h.control.dispose();
});

test("status text reports instance, supervisor, session, telegram and recent operations", () => {
  const h = harness();
  h.owner.value = idleOwner(h.session);
  const outcome = h.control.submit("new") as { ok: true; opId: string };
  const text = h.control.statusText();
  assert.match(text, /主实例/);
  assert.match(text, /监督器：pid=/);
  assert.match(text, new RegExp(h.session.sessionId.slice(0, 8)));
  assert.match(text, /Telegram：default/);
  assert.match(text, new RegExp(outcome.opId.slice(0, 8)));
  h.control.dispose();
});

test("control file helpers expose the active operation for status consumers", () => {
  const h = harness();
  h.owner.value = idleOwner(h.session);
  const outcome = h.control.submit("restart") as { ok: true; opId: string };
  const active: PiControlOp | undefined = readActiveOperation(h.dir);
  assert.equal(active?.opId, outcome.opId);
  h.control.dispose();
});

test("Feishu /new and /restart work while Telegram is offline, enforce all-held-idle at submit/commit, and wait for Feishu readiness", async () => {
  let tgAuth: RelayChannelAuthority | undefined = undefined;
  let fsAuth: RelayChannelAuthority | undefined = {
    channel: "feishu", pid: process.pid, profile: "default", sessionId: "session-1",
    generation: "fs-gen-1", epoch: 1, targetKey: "oc_feishu_1", idle: true,
  };
  const notices: Array<{ text: string; origin?: ChannelOrigin }> = [];
  const h = harness({
    relayAuthority: (channel) => (channel === "feishu" ? fsAuth : channel === "telegram" ? tgAuth : undefined),
    heldAuthorities: () => [tgAuth, fsAuth].filter((item): item is RelayChannelAuthority => Boolean(item)),
    sendNotice: async (text, origin) => {
      notices.push({ text, origin });
      return { ok: true, messageIds: ["om_notice_1"] };
    },
    noticeRetryBackoffMs: 1_000,
  });

  try {
    // Telegram 离线时，飞书发起 /restart 应受理且落盘 origin + authority（不含 telegram）。
    const origin: ChannelOrigin = { channel: "feishu", target: { chatId: "oc_feishu_1", rootMessageId: "om_root" } };
    const accepted = h.control.submit("restart", { origin });
    assert.equal(accepted.ok, true);
    const opId = (accepted as { opId: string }).opId;
    const req = readRecentOps(h.dir)[0]?.request;
    assert.equal(req?.telegram, undefined);
    assert.equal(req?.origin?.channel, "feishu");
    assert.equal(req?.authority?.targetKey, "oc_feishu_1");

    // 审批通过后，如果此时 Telegram 上线且正忙，提交前跨通道核验必须中止。
    writeJsonAtomic(opFilePath(h.dir, opId, "approval"), { approved: true, decidedAtMs: h.clock.value, supervisorPid: process.pid });
    tgAuth = {
      channel: "telegram", pid: process.pid, profile: "default", sessionId: "session-1",
      generation: "tg-gen-1", epoch: 1, targetKey: "42", idle: false,
    };
    h.control.tick();
    assert.equal((readJsonValue(opFilePath(h.dir, opId, "commit")) as { reason?: string })?.reason, "busy_at_commit");
    assert.equal(h.shutdownCalls, 0);

    // 新一轮受理前，如果另一已持有通道正忙，必须直接拒绝。
    releaseActiveClaim(h.dir, opId);
    const refusedBusy = h.control.submit("new", { origin });
    assert.equal(refusedBusy.ok, false);
    assert.match(refusedBusy.text, /正忙/);

    // Telegram 再次离线，submitFromChannel 等受理回复发完后才允许提交退出。
    tgAuth = undefined;
    let releaseReply!: () => void;
    const replyPromise = h.control.submitFromChannel("new", origin, () => new Promise<void>((resolve) => { releaseReply = resolve; }));
    const secondOp = readRecentOps(h.dir).find((op) => op.opId !== opId)!;
    writeJsonAtomic(opFilePath(h.dir, secondOp.opId, "approval"), { approved: true, decidedAtMs: h.clock.value, supervisorPid: process.pid });
    h.control.tick();
    assert.equal(h.shutdownCalls, 0, "受理回复尚未确认前不得触发 shutdown");
    releaseReply();
    const secondOutcome = await replyPromise;
    assert.equal(secondOutcome.ok, true);
    h.control.tick();
    assert.equal(h.shutdownCalls, 1);

    // 替代实例就绪上报按发起渠道（feishu）等待，而不是等 Telegram。
    const readyOpId = "op-feishu-ready";
    fsAuth = undefined;
    const replacement = harness({
      relayAuthority: (channel) => (channel === "feishu" ? fsAuth : undefined),
      heldAuthorities: () => (fsAuth ? [fsAuth] : []),
      sendNotice: async (text, orig) => { notices.push({ text, origin: orig }); return { ok: true, messageIds: ["om_ok"] }; },
      readyBridgeWaitMs: 500,
    });
    try {
      writeJsonAtomic(opFilePath(replacement.dir, readyOpId, "request"), {
        version: 1, opId: readyOpId, kind: "restart", instanceId: "old", pid: 1, requestedAtMs: replacement.clock.value,
        session: { sessionId: replacement.session.sessionId, sessionFile: replacement.session.sessionFile, sessionDir: replacement.session.sessionDir, leafId: "leaf-1" },
        origin,
        authority: { channel: "feishu", profile: "default", targetKey: "oc_feishu_1", generation: "fs-gen-1", epoch: 1, idle: true },
      });
      writeJsonAtomic(opFilePath(replacement.dir, readyOpId, "relaunch"), {
        version: 1, instanceId: replacement.instanceId, pid: process.pid, opId: readyOpId, kind: "restart",
        spawnedAtMs: replacement.clock.value, expectedSession: "same", sessionId: replacement.session.sessionId,
        sessionFile: replacement.session.sessionFile, sessionDir: replacement.session.sessionDir,
      });
      replacement.control.tick();
      assert.equal(readJsonValue(opFilePath(replacement.dir, readyOpId, "ready")), undefined, "飞书未接管且在等待窗口内不得提前落就绪");
      fsAuth = {
        channel: "feishu", pid: process.pid, profile: "default", sessionId: replacement.session.sessionId,
        generation: "fs-gen-2", epoch: 2, targetKey: "oc_feishu_1", idle: true,
      };
      replacement.control.tick();
      const ready = readJsonValue(opFilePath(replacement.dir, readyOpId, "ready")) as { bridge?: { present?: boolean; channel?: string; targetKey?: string } };
      assert.equal(ready.bridge?.present, true);
      assert.equal(ready.bridge?.channel, "feishu");
      assert.equal(ready.bridge?.targetKey, "oc_feishu_1");
    } finally {
      replacement.control.dispose();
    }
  } finally {
    h.control.dispose();
  }
});

test("notice delivery routes via ChannelRouter for Feishu origin and retries boundedly after transient failures", async () => {
  let attempts = 0;
  const router = new ChannelRouter();
  router.register({
    channel: "feishu",
    isReady: () => true,
    async notifyText(origin) {
      attempts += 1;
      if (attempts === 1) throw new Error("feishu ws reconnecting");
      return { channel: "feishu", messageId: `om_retry_${attempts}`, targetKey: String(origin.target?.chatId ?? "") };
    },
    async deliverFile() { throw new Error("unused"); },
    async deliverPage() { throw new Error("unused"); },
    formatBlockedHint: () => "",
  });

  const h = harness({
    sendNotice: undefined,
    channelRouter: router,
    noticeRetryBackoffMs: 1_000,
    noticeMaxAttempts: 3,
  });
  try {
    const opId = "op-feishu-retry";
    writeJsonAtomic(opFilePath(h.dir, opId, "request"), {
      version: 1, opId, kind: "restart", instanceId: "old", pid: 1, requestedAtMs: h.clock.value,
      session: { sessionId: "s-1", sessionFile: "D:/x.jsonl", sessionDir: "D:/", leafId: null },
      origin: { channel: "feishu", target: { chatId: "oc_1", rootMessageId: "om_root" } },
      authority: { channel: "feishu", profile: "default", targetKey: "oc_1", generation: "g", epoch: 1, idle: true },
    });
    writeJsonAtomic(opFilePath(h.dir, opId, "result"), {
      outcome: "restarted", decidedAtMs: h.clock.value, supervisorPid: 1,
      new: { instanceId: h.instanceId, pid: process.pid, spawnedAtMs: h.clock.value, sessionId: "s-1", bridge: true },
    });

    // 第 1 次尝试失败：如实记录 delivered=false, attempts=1
    h.control.tick();
    const firstNotice = await h.waitForFile(opFilePath(h.dir, opId, "notice"));
    assert.equal(firstNotice.delivered, false);
    assert.equal(firstNotice.attempts, 1);
    assert.equal(firstNotice.channel, "feishu");

    // 退避未到期前不重复发送
    h.clock.value += 500;
    h.control.tick();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(attempts, 1);

    // 退避到期后自动重试并送达
    h.clock.value += 1_000;
    h.control.tick();
    await new Promise((r) => setTimeout(r, 60));
    const retried = readJsonValue(opFilePath(h.dir, opId, "notice")) as { delivered?: boolean; attempts?: number; messageIds?: string[] };
    assert.equal(retried.delivered, true);
    assert.equal(retried.attempts, 2);
    assert.deepEqual(retried.messageIds, ["om_retry_2"]);
  } finally {
    h.control.dispose();
  }
});
