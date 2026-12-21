/**
 * `pi-control-files.mjs` 的类型声明：监督器进程与扩展共用的控制目录协议。
 */

export const PI_CONTROL_VERSION: 1;

export const CONTROL_DIR_ENV: string;
export const INSTANCE_ID_ENV: string;
export const SUPERVISOR_PID_ENV: string;
export const SELFTEST_ENV: string;

export const OP_FILE_NAMES: readonly string[];
export const NOTICE_CLAIM_FILE: string;
export const ACTIVE_CLAIM_FILE: string;
export const SUPERVISOR_HEARTBEAT_STALE_MS: number;
export const NOTICE_CLAIM_STALE_MS: number;
export const NOTICE_MAX_ATTEMPTS: number;
export const REQUEST_KINDS: readonly ["new", "restart"];
export const CONTROL_CHANNELS: readonly ["telegram", "feishu", "local"];

export type PiControlChannelId = "telegram" | "feishu" | "local";

export interface PiControlSessionRef {
  sessionId: string;
  sessionFile: string;
  sessionDir: string;
  leafId: string | null;
}

export interface PiControlTelegramRef {
  profile: string;
  target: { chatId: number; threadId?: number };
  generation: string;
  epoch: string | number;
  idle: boolean;
}

export interface PiControlOriginRef {
  channel: PiControlChannelId;
  target?: {
    chatId?: string | number;
    rootMessageId?: string;
    threadId?: string | number;
    openId?: string;
  };
}

export interface PiControlAuthorityRef {
  channel: PiControlChannelId;
  profile: string;
  targetKey: string;
  generation: string;
  epoch: string | number;
  idle: boolean;
}

export interface PiControlRequest {
  version: 1;
  opId: string;
  kind: "new" | "restart";
  instanceId: string;
  pid: number;
  requestedAtMs: number;
  session: PiControlSessionRef;
  telegram?: PiControlTelegramRef;
  origin?: PiControlOriginRef;
  authority?: PiControlAuthorityRef;
  selftest?: boolean;
  note?: string;
}

export interface PiControlApproval {
  version?: 1;
  approved: boolean;
  decidedAtMs: number;
  supervisorPid: number;
  reason?: string;
  code?: string;
}

export interface PiControlCommit {
  version?: 1;
  state: "committing" | "aborted";
  committedAtMs: number;
  reason?: string;
}

export interface PiControlChildExitEvidence {
  instanceId: string;
  pid: number;
  exitCode: number | null;
  signal: string | null;
  exitedAtMs: number;
}

export interface PiControlReady {
  version?: 1;
  instanceId: string;
  pid: number;
  readyAtMs: number;
  session: PiControlSessionRef;
  expected: "same" | "different" | "none";
  expectationSatisfied: boolean | null;
  bridge: {
    present: boolean;
    channel?: PiControlChannelId;
    profile?: string;
    generation?: string;
    targetKey?: string;
    target?: { chatId: number; threadId?: number };
  };
  note?: string;
}

/** 监督器在拉起替代实例时写入：声明"这个操作正在等这个实例完成启动"。 */
export interface PiControlRelaunch {
  version?: 1;
  instanceId: string;
  pid: number;
  opId: string;
  kind: "new" | "restart";
  spawnedAtMs: number;
  expectedSession: "same" | "different";
  sessionId: string;
  sessionFile: string;
  sessionDir: string;
}

export interface PiControlResult {
  version?: 1;
  outcome:
    | "restarted"
    | "relaunch_failed"
    | "exit_unconfirmed"
    | "aborted"
    | "rejected"
    | "abandoned"
    | "unknown";
  decidedAtMs: number;
  supervisorPid: number;
  old?: PiControlChildExitEvidence;
  new?: {
    instanceId: string;
    pid: number;
    spawnedAtMs: number;
    sessionArg?: string;
    sessionDir?: string;
    readyAtMs?: number;
    sessionId?: string;
    leafId?: string | null;
    bridge?: boolean;
    exit?: PiControlChildExitEvidence;
  };
  sessionExpectationViolated?: boolean;
  readyUnverified?: boolean;
  reason?: string;
  code?: string;
}

export interface PiControlNotice {
  version?: 1;
  delivered: boolean;
  atMs: number;
  instanceId: string;
  channel?: PiControlChannelId;
  messageIds?: Array<number | string>;
  reason?: string;
  attempts?: number;
  targetChanged?: boolean;
}

export interface PiControlOp {
  opId: string;
  request?: PiControlRequest;
  approval?: PiControlApproval;
  commit?: PiControlCommit;
  relaunch?: PiControlRelaunch;
  result?: PiControlResult;
  ready?: PiControlReady;
  notice?: PiControlNotice;
}

export interface PiControlInstanceRecord {
  version?: 1;
  instanceId: string;
  pid: number;
  startedAtMs: number;
  role: string;
  mode?: string;
  supervisorPid?: number;
  session: PiControlSessionRef;
}

export interface PiControlSupervisorRecord {
  version?: 1;
  instanceId: string;
  supervisorPid: number;
  childPid: number;
  childInstanceId: string;
  startedAtMs: number;
  heartbeatAtMs: number;
  controlDir: string;
  entry?: string;
}

export interface PiControlActiveClaim {
  version?: 1;
  opId: string;
  instanceId: string;
  claimedAtMs: number;
}

export interface PiControlNoticeClaim {
  version?: 1;
  opId: string;
  instanceId: string;
  claimedAtMs: number;
  attemptCount: number;
  takenOverFrom?: string;
}

export function resolveControlDir(agentDir: string): string;
export function opsDir(dir: string): string;
export function instancesDir(dir: string): string;
export function supervisorsDir(dir: string): string;
export function opDir(dir: string, opId: string): string;
export function opFilePath(dir: string, opId: string, name: string): string;
export function instanceRecordPath(dir: string, instanceId: string): string;
export function supervisorRecordPath(dir: string, instanceId: string): string;
export function activeClaimPath(dir: string): string;
export function ensureControlLayout(dir: string): string;
export function removeFileIfExists(path: string): boolean;
export function writeJsonAtomic(filePath: string, value: unknown): string;
export function writeJsonExclusive(filePath: string, value: unknown): boolean;
export function readJsonFile(filePath: string):
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; code: "not_found" | "invalid" | "io"; error?: string };
export function readOpFile(dir: string, opId: string, name: string): Record<string, unknown> | undefined;
export function readJsonValue(filePath: string): Record<string, unknown> | undefined;
export function readNoticeClaim(dir: string, opId: string): PiControlNoticeClaim | undefined;
export function claimNotice(
  dir: string,
  opId: string,
  instanceId: string,
  nowMs: number,
  staleMs?: number,
  maxAttempts?: number,
): { ok: true; attemptCount: number } | { ok: false; reason: string };
export function writeInstanceRecord(dir: string, record: PiControlInstanceRecord): string;
export function readInstanceRecord(dir: string, instanceId: string): PiControlInstanceRecord | undefined;
export function writeSupervisorRecord(dir: string, record: PiControlSupervisorRecord): string;
export function readSupervisorRecord(dir: string, instanceId: string): PiControlSupervisorRecord | undefined;
export function listOpIds(dir: string): string[];
export function readOp(dir: string, opId: string): PiControlOp;
export function readRecentOps(dir: string, limit?: number): PiControlOp[];
export function opState(op: PiControlOp): string;
export function readActiveClaim(dir: string): PiControlActiveClaim | undefined;
export function claimActiveOp(
  dir: string,
  input: { opId: string; instanceId: string; nowMs: number },
): { ok: boolean; claim?: PiControlActiveClaim; reason?: string };
export function releaseActiveClaim(dir: string, opId: string): boolean;
export function validateRequest(request: unknown): { ok: boolean; errors?: string[] };
export function buildRelaunchArgs(args: readonly string[], options: { kind: "new" | "restart"; sessionFile?: string; sessionDir?: string }): string[];
export function opIdFromRequest(request: { opId?: string } | undefined): string;
export function shortId(value: unknown, length?: number): string;
export function requestFingerprint(request: { [key: string]: unknown } | undefined): string;
export function summarizeOp(op: PiControlOp, nowMs?: number): string;
export function pruneControlDir(dir: string, options?: { nowMs?: number; maxAgeMs?: number; keep?: number }): { removed: number; scanned: number };
export function supervisorAlive(record: PiControlSupervisorRecord | undefined, nowMs?: number, staleMs?: number): boolean;
export function summarizeSupervisor(record: PiControlSupervisorRecord | undefined, instanceId: string): string;
export function controlFileExists(path: string): boolean;
