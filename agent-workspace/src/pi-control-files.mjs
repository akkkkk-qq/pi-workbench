/**
 * Pi 会话控制目录协议。
 *
 * 监督器进程（裸 Node）与 agent-workspace 扩展（TS，经 .d.mts 类型声明）共用这一份定义：
 * 磁盘上的操作记录、领取标记、实例/监督器登记与重启参数改写只有这一个真源。
 * 每个文件保持"单一写者、写后不改"：request/commit 由发起扩展实例写，approval/result 由
 * 监督器写，ready/notice 由替代实例写；状态由文件存在性推导，不做跨进程读改写。
 */
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

export const PI_CONTROL_VERSION = 1;

export const CONTROL_DIR_ENV = "PI_AGENT_PI_CONTROL_DIR";
export const INSTANCE_ID_ENV = "PI_AGENT_PI_INSTANCE_ID";
export const SUPERVISOR_PID_ENV = "PI_AGENT_PI_SUPERVISOR_PID";
/** 仅测试/自检入口使用：会话启动时自动发起一次控制操作。监督器在重启子进程时会移除它。 */
export const SELFTEST_ENV = "PI_AGENT_PI_CONTROL_SELFTEST";

export const OP_FILE_NAMES = ["request", "approval", "commit", "relaunch", "ready", "result", "notice"];
export const NOTICE_CLAIM_FILE = "notice.claim";
export const ACTIVE_CLAIM_FILE = "active.json";

export const SUPERVISOR_HEARTBEAT_STALE_MS = 15_000;
export const NOTICE_CLAIM_STALE_MS = 300_000;
export const NOTICE_MAX_ATTEMPTS = 3;

export function resolveControlDir(agentDir) {
  return join(agentDir, "pi-control");
}

export function opsDir(dir) {
  return join(dir, "ops");
}
export function instancesDir(dir) {
  return join(dir, "instances");
}
export function supervisorsDir(dir) {
  return join(dir, "supervisors");
}
export function opDir(dir, opId) {
  return join(opsDir(dir), opId);
}
export function opFilePath(dir, opId, name) {
  return join(opDir(dir, opId), `${name}.json`);
}
export function instanceRecordPath(dir, instanceId) {
  return join(instancesDir(dir), `${instanceId}.json`);
}
export function supervisorRecordPath(dir, instanceId) {
  return join(supervisorsDir(dir), `${instanceId}.json`);
}
export function activeClaimPath(dir) {
  return join(dir, ACTIVE_CLAIM_FILE);
}

export function ensureControlLayout(dir) {
  for (const target of [dir, opsDir(dir), instancesDir(dir), supervisorsDir(dir)]) {
    mkdirSync(target, { recursive: true });
  }
  return dir;
}

export function removeFileIfExists(path) {
  try {
    rmSync(path, { force: true });
    return true;
  } catch {
    return false;
  }
}

/** 原子覆盖写：临时文件 + rename，避免读到半个 JSON。 */
export function writeJsonAtomic(filePath, value) {
  mkdirSync(dirname(filePath), { recursive: true });
  const temp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  renameSync(temp, filePath);
  return filePath;
}

/** 独占创建（wx）：返回 false 表示已存在，用于单操作领取。 */
export function writeJsonExclusive(filePath, value) {
  mkdirSync(dirname(filePath), { recursive: true });
  try {
    writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
    return true;
  } catch (error) {
    if (error && error.code === "EEXIST") return false;
    throw error;
  }
}

export function readJsonFile(filePath) {
  let raw;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (error) {
    if (error && (error.code === "ENOENT" || error.code === "ENOTDIR")) {
      return { ok: false, code: "not_found" };
    }
    return { ok: false, code: "io", error: error instanceof Error ? error.message : String(error) };
  }
  try {
    const value = JSON.parse(raw);
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return { ok: false, code: "invalid", error: "JSON 顶层不是对象" };
    }
    return { ok: true, value };
  } catch (error) {
    return { ok: false, code: "invalid", error: error instanceof Error ? error.message : String(error) };
  }
}

export function readOpFile(dir, opId, name) {
  const result = readJsonFile(opFilePath(dir, opId, name));
  return result.ok ? result.value : undefined;
}

/** 便捷读取：文件缺失或无效时返回 undefined，而不是抛错。 */
export function readJsonValue(filePath) {
  const result = readJsonFile(filePath);
  return result.ok ? result.value : undefined;
}

export function readNoticeClaim(dir, opId) {
  const result = readJsonFile(join(opDir(dir, opId), NOTICE_CLAIM_FILE));
  return result.ok ? result.value : undefined;
}

export function claimNotice(dir, opId, instanceId, nowMs, staleMs = NOTICE_CLAIM_STALE_MS, maxAttempts = NOTICE_MAX_ATTEMPTS) {
  const path = join(opDir(dir, opId), NOTICE_CLAIM_FILE);
  const record = { version: PI_CONTROL_VERSION, opId, instanceId, claimedAtMs: nowMs, attemptCount: 1 };
  if (writeJsonExclusive(path, record)) return { ok: true, attemptCount: 1 };
  const existing = readNoticeClaim(dir, opId);
  if (!existing) return { ok: false, reason: "claim_unreadable" };
  if ((existing.attemptCount ?? 1) >= maxAttempts) return { ok: false, reason: "attempts_exhausted" };
  if (nowMs - (existing.claimedAtMs ?? 0) < staleMs) return { ok: false, reason: "claimed_elsewhere" };
  const takenOver = { ...record, attemptCount: (existing.attemptCount ?? 1) + 1, takenOverFrom: existing.instanceId };
  writeJsonAtomic(path, takenOver);
  return { ok: true, attemptCount: takenOver.attemptCount };
}

export function writeInstanceRecord(dir, record) {
  return writeJsonAtomic(instanceRecordPath(dir, record.instanceId), { version: PI_CONTROL_VERSION, ...record });
}

export function readInstanceRecord(dir, instanceId) {
  return readJsonFile(instanceRecordPath(dir, instanceId)).value;
}

export function writeSupervisorRecord(dir, record) {
  return writeJsonAtomic(supervisorRecordPath(dir, record.instanceId), { version: PI_CONTROL_VERSION, ...record });
}

export function readSupervisorRecord(dir, instanceId) {
  return readJsonFile(supervisorRecordPath(dir, instanceId)).value;
}

export function listOpIds(dir) {
  try {
    return readdirSync(opsDir(dir), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

export function readOp(dir, opId) {
  const op = { opId };
  for (const name of OP_FILE_NAMES) {
    const result = readJsonFile(opFilePath(dir, opId, name));
    if (result.ok) op[name] = result.value;
  }
  return op;
}

export function readRecentOps(dir, limit) {
  const ops = listOpIds(dir).map((opId) => readOp(dir, opId));
  ops.sort((left, right) => (right.request?.requestedAtMs ?? 0) - (left.request?.requestedAtMs ?? 0));
  return typeof limit === "number" ? ops.slice(0, limit) : ops;
}

export function opState(op) {
  if (!op.request) return "unreadable";
  if (!op.approval) return "requested";
  if (op.approval.approved !== true) return "rejected";
  if (!op.commit) return "approved";
  if (op.commit.state === "aborted") return "aborted";
  if (!op.result) return "committing";
  return typeof op.result.outcome === "string" ? op.result.outcome : "unknown";
}

export function readActiveClaim(dir) {
  const result = readJsonFile(activeClaimPath(dir));
  return result.ok ? result.value : undefined;
}

export function claimActiveOp(dir, { opId, instanceId, nowMs }) {
  const record = { version: PI_CONTROL_VERSION, opId, instanceId, claimedAtMs: nowMs };
  if (writeJsonExclusive(activeClaimPath(dir), record)) return { ok: true, claim: record };
  const existing = readActiveClaim(dir);
  return { ok: false, claim: existing, reason: existing ? "active_operation_exists" : "active_claim_unreadable" };
}

export function releaseActiveClaim(dir, opId) {
  const existing = readActiveClaim(dir);
  if (!existing || existing.opId !== opId) return false;
  removeFileIfExists(activeClaimPath(dir));
  return true;
}

export const REQUEST_KINDS = ["new", "restart"];
export const CONTROL_CHANNELS = ["telegram", "feishu", "local"];

export function validateRequest(request) {
  const errors = [];
  const require = (condition, message) => { if (!condition) errors.push(message); };
  require(request && typeof request === "object", "request 必须是对象");
  if (!request || typeof request !== "object") return { ok: false, errors };
  require(request.version === PI_CONTROL_VERSION, `version 必须是 ${PI_CONTROL_VERSION}`);
  require(typeof request.opId === "string" && request.opId.length > 0, "opId 缺失");
  require(REQUEST_KINDS.includes(request.kind), `kind 必须是 ${REQUEST_KINDS.join(" 或 ")}`);
  require(typeof request.instanceId === "string" && request.instanceId.length > 0, "instanceId 缺失");
  require(Number.isSafeInteger(request.pid) && request.pid > 0, "pid 无效");
  require(Number.isSafeInteger(request.requestedAtMs), "requestedAtMs 无效");
  const session = request.session;
  require(session && typeof session === "object", "session 缺失");
  if (session && typeof session === "object") {
    require(typeof session.sessionId === "string" && session.sessionId.length > 0, "session.sessionId 缺失");
    require(typeof session.sessionFile === "string", "session.sessionFile 缺失");
    require(typeof session.sessionDir === "string" && session.sessionDir.length > 0, "session.sessionDir 缺失");
    if (request.kind === "restart") {
      require(session.sessionFile.length > 0 && /[\\/]/u.test(session.sessionFile), "restart 需要绝对 sessionFile 路径");
    }
  }
  if (request.selftest !== true) {
    const hasTelegram = request.telegram !== undefined;
    const hasGeneric = request.origin !== undefined || request.authority !== undefined;
    require(hasTelegram || hasGeneric, "缺少通道权威证据（telegram 或 origin+authority）");
    if (hasTelegram) {
      const telegram = request.telegram;
      require(telegram && typeof telegram === "object", "telegram 证据缺失");
      if (telegram && typeof telegram === "object") {
        require(Number.isSafeInteger(telegram.target?.chatId), "telegram.target.chatId 缺失");
        require(typeof telegram.profile === "string" && telegram.profile.length > 0, "telegram.profile 缺失");
        require(telegram.idle === true, "提交时 Telegram 未标记为空闲");
      }
    }
    if (hasGeneric) {
      const origin = request.origin;
      const authority = request.authority;
      require(origin && typeof origin === "object" && CONTROL_CHANNELS.includes(origin.channel), "origin.channel 无效");
      require(authority && typeof authority === "object", "authority 证据缺失");
      if (authority && typeof authority === "object") {
        require(CONTROL_CHANNELS.includes(authority.channel), "authority.channel 无效");
        if (origin && typeof origin === "object" && CONTROL_CHANNELS.includes(origin.channel)) {
          require(authority.channel === origin.channel, "authority.channel 与 origin.channel 不一致");
        }
        require(typeof authority.profile === "string" && authority.profile.length > 0, "authority.profile 缺失");
        require(typeof authority.targetKey === "string" && authority.targetKey.length > 0, "authority.targetKey 缺失");
        require(typeof authority.generation === "string" && authority.generation.length > 0, "authority.generation 缺失");
        require(authority.idle === true, "提交时来源通道未标记为空闲");
      }
    }
  }
  return { ok: errors.length === 0, errors };
}

/** 与 Pi CLI 的会话参数一致：新会话去掉续接参数但保留会话目录，重启换成精确会话文件。 */
const SESSION_VALUE_FLAGS = new Set(["--session", "--session-id", "--fork", "--session-dir"]);
const SESSION_BARE_FLAGS = new Set(["--continue", "-c", "--resume", "-r"]);
/** 新会话保留存储位置；只有"续接哪个会话"的参数需要去掉。 */
const NEW_SESSION_STRIPPED_VALUE_FLAGS = new Set(["--session", "--session-id", "--fork"]);

export function buildRelaunchArgs(args, options) {
  const separator = args.indexOf("--");
  const head = separator === -1 ? [...args] : args.slice(0, separator);
  const kept = [];
  for (let index = 0; index < head.length; index += 1) {
    const token = head[index];
    const equals = token.indexOf("=");
    const name = equals === -1 ? token : token.slice(0, equals);
    const strippedValueFlag = options.kind === "new"
      ? NEW_SESSION_STRIPPED_VALUE_FLAGS.has(name)
      : SESSION_VALUE_FLAGS.has(name);
    if (strippedValueFlag) {
      if (equals === -1) index += 1;
      continue;
    }
    if (SESSION_BARE_FLAGS.has(name)) continue;
    kept.push(token);
  }
  if (options.kind === "restart") {
    kept.push("--session", options.sessionFile);
    if (options.sessionDir) kept.push("--session-dir", options.sessionDir);
  }
  return kept;
}

export function opIdFromRequest(request) {
  return request?.opId ?? randomUUID();
}

export function shortId(value, length = 8) {
  return typeof value === "string" && value.length > length ? value.slice(0, length) : String(value ?? "?");
}

export function requestFingerprint(request) {
  return createHash("sha256").update(JSON.stringify({
    opId: request?.opId, kind: request?.kind, instanceId: request?.instanceId, pid: request?.pid,
    sessionId: request?.session?.sessionId,
  })).digest("hex").slice(0, 16);
}

export function summarizeOp(op, nowMs = Date.now()) {
  const state = opState(op);
  const requestedAt = op.request?.requestedAtMs;
  const age = Number.isSafeInteger(requestedAt) ? Math.max(0, Math.round((nowMs - requestedAt) / 1000)) : undefined;
  const parts = [`/${op.request?.kind ?? "?"}`, state];
  if (op.request?.opId) parts.push(shortId(op.request.opId));
  if (age !== undefined) parts.push(`${age}s 前`);
  if (op.result?.outcome === "restarted") {
    parts.push(op.ready ? "有就绪证据" : "缺就绪证据");
    if (op.result.sessionExpectationViolated) parts.push("会话与预期不符");
  }
  if (op.result?.reason) parts.push(`原因=${op.result.reason}`);
  if (op.notice) parts.push(op.notice.delivered === true ? "通知已送达" : `通知失败(${op.notice.reason ?? "未知"})`);
  else if (op.result) parts.push("通知待送达");
  return parts.join(" · ");
}

export function pruneControlDir(dir, { nowMs = Date.now(), maxAgeMs = 30 * 24 * 60 * 60 * 1000, keep = 200 } = {}) {
  const ops = readRecentOps(dir);
  const keepIds = new Set(ops.slice(0, keep).map((op) => op.opId));
  let removed = 0;
  for (const op of ops) {
    if (keepIds.has(op.opId)) continue;
    const finished = op.result && op.notice;
    const ageMs = nowMs - (op.request?.requestedAtMs ?? nowMs);
    if (finished && ageMs > maxAgeMs) {
      try {
        rmSync(opDir(dir, op.opId), { recursive: true, force: true });
        removed += 1;
      } catch {
        // 清理失败不影响控制流程
      }
    }
  }
  for (const [subdir, suffix] of [[supervisorsDir(dir), ".json"], [instancesDir(dir), ".json"]]) {
    try {
      for (const entry of readdirSync(subdir)) {
        if (!entry.endsWith(suffix)) continue;
        const path = join(subdir, entry);
        const record = readJsonFile(path).value;
        const stamp = record?.heartbeatAtMs ?? record?.startedAtMs;
        if (Number.isSafeInteger(stamp) && nowMs - stamp > maxAgeMs) rmSync(path, { force: true });
      }
    } catch {
      // 目录不存在或不可读时跳过
    }
  }
  return { removed, scanned: ops.length };
}

export function supervisorAlive(record, nowMs = Date.now(), staleMs = SUPERVISOR_HEARTBEAT_STALE_MS) {
  if (!record || !Number.isSafeInteger(record.supervisorPid)) return false;
  try {
    process.kill(record.supervisorPid, 0);
  } catch {
    return false;
  }
  return Number.isSafeInteger(record.heartbeatAtMs) && nowMs - record.heartbeatAtMs <= staleMs;
}

export function summarizeSupervisor(record, instanceId) {
  if (!record) return "未登记（未由受管入口启动）";
  const childMatches = record.childInstanceId === instanceId;
  const alive = supervisorAlive(record);
  const heartbeatAge = Number.isSafeInteger(record.heartbeatAtMs)
    ? `${Math.max(0, Math.round((Date.now() - record.heartbeatAtMs) / 1000))}s 前`
    : "无";
  return `pid=${record.supervisorPid} 子实例${childMatches ? "匹配" : "不匹配"} 心跳=${heartbeatAge}${alive ? "" : "（不可用）"}`;
}

export function controlFileExists(path) {
  return existsSync(path);
}
