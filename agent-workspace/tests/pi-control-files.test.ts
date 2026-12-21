// 控制目录协议的单元测试：只验证磁盘契约与纯函数，不启动进程。
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  activeClaimPath,
  buildRelaunchArgs,
  claimActiveOp,
  claimNotice,
  ensureControlLayout,
  opFilePath,
  opState,
  readActiveClaim,
  readJsonFile,
  readRecentOps,
  releaseActiveClaim,
  summarizeOp,
  summarizeSupervisor,
  supervisorAlive,
  validateRequest,
  writeJsonAtomic,
  type PiControlRequest,
} from "../src/pi-control-files.mjs";

function freshDir(): string {
  return ensureControlLayout(mkdtempSync(join(tmpdir(), "pi-control-files-")));
}

function sampleRequest(overrides: Partial<PiControlRequest> = {}): PiControlRequest {
  return {
    version: 1,
    opId: "op-1",
    kind: "restart",
    instanceId: "instance-1",
    pid: 1234,
    requestedAtMs: Date.now(),
    session: { sessionId: "session-1", sessionFile: "/tmp/sessions/2026-01-01T00-00-00-000Z_session-1.jsonl", sessionDir: "/tmp/sessions", leafId: "leaf-9" },
    telegram: { profile: "default", target: { chatId: 42 }, generation: "gen-1", epoch: 1, idle: true },
    ...overrides,
  };
}

test("buildRelaunchArgs strips continuation flags and never replays initial messages", () => {
  const args = ["--session", "abc", "--model", "m1", "-c", "--", "hello", "world"];
  assert.deepEqual(buildRelaunchArgs(args, { kind: "new" }), ["--model", "m1"]);
  assert.deepEqual(
    buildRelaunchArgs(args, { kind: "restart", sessionFile: "D:/s/x.jsonl", sessionDir: "D:/s" }),
    ["--model", "m1", "--session", "D:/s/x.jsonl", "--session-dir", "D:/s"],
  );
  assert.deepEqual(buildRelaunchArgs(["--session=abc", "--resume", "-r", "--name", "n"], { kind: "new" }), ["--name", "n"]);
  // 新会话保留存储目录，只去掉"续接哪个会话"的参数；重启则先去掉再换成精确文件。
  const withDir = ["--session-dir", "D:/sessions", "--session", "abc"];
  assert.deepEqual(buildRelaunchArgs(withDir, { kind: "new" }), ["--session-dir", "D:/sessions"]);
  assert.deepEqual(buildRelaunchArgs(withDir, { kind: "restart", sessionFile: "D:/s/y.jsonl", sessionDir: "D:/sessions" }),
    ["--session", "D:/s/y.jsonl", "--session-dir", "D:/sessions"]);
});

test("validateRequest accepts a complete request and rejects missing evidence", () => {
  assert.equal(validateRequest(sampleRequest()).ok, true);
  assert.equal(validateRequest(sampleRequest({ telegram: undefined })).ok, false);
  assert.equal(validateRequest(sampleRequest({ session: undefined as never })).ok, false);
  assert.equal(validateRequest(sampleRequest({ kind: "nope" as never })).ok, false);
  assert.equal(validateRequest(sampleRequest({ pid: -1 })).ok, false);
  assert.equal(validateRequest(sampleRequest({ telegram: undefined, selftest: true })).ok, true);
  // 通用多渠道（如飞书）请求只需 origin + authority，不再强依赖 telegram。
  const feishuReq = sampleRequest({
    telegram: undefined,
    origin: { channel: "feishu", target: { chatId: "oc_1", rootMessageId: "om_1" } },
    authority: { channel: "feishu", profile: "default", targetKey: "oc_1", generation: "fs-1", epoch: 1, idle: true },
  });
  assert.equal(validateRequest(feishuReq).ok, true);
  assert.equal(validateRequest({ ...feishuReq, authority: { ...feishuReq.authority!, idle: false } }).ok, false);
  assert.equal(validateRequest({ ...feishuReq, authority: { ...feishuReq.authority!, channel: "telegram" } }).ok, false);
});

test("single active operation claim is exclusive and only its owner can release it", () => {
  const dir = freshDir();
  const first = claimActiveOp(dir, { opId: "op-a", instanceId: "i1", nowMs: Date.now() });
  assert.equal(first.ok, true);
  const second = claimActiveOp(dir, { opId: "op-b", instanceId: "i1", nowMs: Date.now() });
  assert.equal(second.ok, false);
  assert.equal(second.reason, "active_operation_exists");
  assert.equal(second.claim?.opId, "op-a");
  assert.equal(readActiveClaim(dir)?.opId, "op-a");
  assert.equal(releaseActiveClaim(dir, "op-b"), false);
  assert.equal(releaseActiveClaim(dir, "op-a"), true);
  assert.equal(readActiveClaim(dir), undefined);
});

test("notice claims deduplicate, expire, and cap attempts", () => {
  const dir = freshDir();
  const first = claimNotice(dir, "op-1", "i1", 1_000);
  assert.deepEqual(first, { ok: true, attemptCount: 1 });
  const duplicate = claimNotice(dir, "op-1", "i2", 2_000, 300_000, 3);
  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.reason, "claimed_elsewhere");
  const takeover = claimNotice(dir, "op-1", "i2", 400_000, 300_000, 3);
  assert.deepEqual(takeover, { ok: true, attemptCount: 2 });
  const third = claimNotice(dir, "op-1", "i3", 800_000, 300_000, 3);
  assert.deepEqual(third, { ok: true, attemptCount: 3 });
  const capped = claimNotice(dir, "op-1", "i4", 2_000_000, 300_000, 3);
  assert.equal(capped.ok, false);
  assert.equal(capped.reason, "attempts_exhausted");
});

test("operation state is derived from which protocol files exist", () => {
  const dir = freshDir();
  const opId = "op-state";
  writeJsonAtomic(opFilePath(dir, opId, "request"), sampleRequest({ opId }));
  const op = () => readRecentOps(dir).find((entry) => entry.opId === opId)!;
  assert.equal(opState(op()), "requested");
  writeJsonAtomic(opFilePath(dir, opId, "approval"), { approved: false, decidedAtMs: Date.now(), supervisorPid: 1 });
  assert.equal(opState(op()), "rejected");
  writeJsonAtomic(opFilePath(dir, opId, "approval"), { approved: true, decidedAtMs: Date.now(), supervisorPid: 1 });
  assert.equal(opState(op()), "approved");
  writeJsonAtomic(opFilePath(dir, opId, "commit"), { state: "committing", committedAtMs: Date.now() });
  assert.equal(opState(op()), "committing");
  writeJsonAtomic(opFilePath(dir, opId, "result"), { outcome: "restarted", decidedAtMs: Date.now(), supervisorPid: 1 });
  assert.equal(opState(op()), "restarted");
  writeJsonAtomic(opFilePath(dir, opId, "commit"), { state: "aborted", committedAtMs: Date.now(), reason: "busy_at_commit" });
  writeJsonAtomic(opFilePath(dir, opId, "result"), { outcome: "aborted", decidedAtMs: Date.now(), supervisorPid: 1, reason: "busy_at_commit" });
  assert.equal(opState(op()), "aborted");
});

test("summarizeOp reports kind, state, age and notice outcome", () => {
  const dir = freshDir();
  const opId = "op-sum";
  writeJsonAtomic(opFilePath(dir, opId, "request"), sampleRequest({ opId, kind: "new", requestedAtMs: Date.now() - 5_000 }));
  writeJsonAtomic(opFilePath(dir, opId, "approval"), { approved: true, decidedAtMs: Date.now(), supervisorPid: 1 });
  writeJsonAtomic(opFilePath(dir, opId, "commit"), { state: "committing", committedAtMs: Date.now() });
  writeJsonAtomic(opFilePath(dir, opId, "result"), { outcome: "restarted", decidedAtMs: Date.now(), supervisorPid: 1 });
  writeJsonAtomic(opFilePath(dir, opId, "notice"), { delivered: false, atMs: Date.now(), instanceId: "i", reason: "no telegram" });
  const summary = summarizeOp(readRecentOps(dir)[0]!);
  assert.match(summary, /\/new/);
  assert.match(summary, /restarted/);
  assert.match(summary, /缺就绪证据/);
  assert.match(summary, /通知失败/);
});

test("readRecentOps sorts newest first and unreadable files degrade instead of throwing", () => {
  const dir = freshDir();
  writeJsonAtomic(opFilePath(dir, "old", "request"), sampleRequest({ opId: "old", requestedAtMs: 1_000 }));
  writeJsonAtomic(opFilePath(dir, "new", "request"), sampleRequest({ opId: "new", requestedAtMs: 9_000 }));
  assert.deepEqual(readRecentOps(dir).map((op) => op.opId), ["new", "old"]);
  mkdirSync(join(dir, "ops", "broken"), { recursive: true });
  writeFileSync(join(dir, "ops", "broken", "request.json"), "{not json", "utf8");
  const broken = readRecentOps(dir).find((op) => op.opId === "broken");
  assert.equal(broken?.request, undefined);
  assert.equal(opState(broken!), "unreadable");
});

test("supervisor liveness requires a live pid and a fresh heartbeat", () => {
  const nowMs = Date.now();
  assert.equal(supervisorAlive(undefined, nowMs), false);
  assert.equal(supervisorAlive({ supervisorPid: process.pid, heartbeatAtMs: nowMs, childInstanceId: "i", childPid: 1, instanceId: "i", startedAtMs: 0, controlDir: "" }, nowMs), true);
  assert.equal(supervisorAlive({ supervisorPid: process.pid, heartbeatAtMs: nowMs - 60_000, childInstanceId: "i", childPid: 1, instanceId: "i", startedAtMs: 0, controlDir: "" }, nowMs), false);
  assert.equal(supervisorAlive({ supervisorPid: 999_999_999, heartbeatAtMs: nowMs, childInstanceId: "i", childPid: 1, instanceId: "i", startedAtMs: 0, controlDir: "" }, nowMs), false);
  assert.match(summarizeSupervisor(undefined, "i"), /未登记/);
});

test("readJsonFile distinguishes missing, invalid and valid files", () => {
  const dir = freshDir();
  assert.equal(readJsonFile(join(dir, "nope.json")).ok, false);
  assert.equal((readJsonFile(join(dir, "nope.json")) as { code: string }).code, "not_found");
  writeFileSync(join(dir, "bad.json"), "[]", "utf8");
  assert.equal((readJsonFile(join(dir, "bad.json")) as { code: string }).code, "invalid");
  writeJsonAtomic(join(dir, "good.json"), { a: 1 });
  assert.deepEqual(readJsonFile(join(dir, "good.json")), { ok: true, value: { a: 1 } });
  assert.equal(typeof activeClaimPath(dir), "string");
});
