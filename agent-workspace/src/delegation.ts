/**
 * Asynchronous delegation: submitting is separated from waiting, and submission is uncertain by
 * construction.
 *
 * `herdr agent prompt --wait` conflated the two. A timeout or a later read failure was recorded
 * as `failed` even though the helper was still working, and the machine-readable
 * `HerdrError.code` was parsed and then thrown away, so `agent_not_found` (permanent) and a
 * timeout (transient) became the same string. This module keeps them apart:
 *
 *   intent    — we are about to submit; the pane is reserved
 *   confirmed — the CLI accepted the submission (which is *not* proof the model started)
 *   unknown   — the response was lost or timed out; it may or may not have been submitted
 *   rejected  — the CLI refused it with a code we trust to mean "not admitted"
 *   resolved  — the work is over and the pane is free again
 *
 * A pane holds at most one active delegation, and occupancy is never released by a clock: a
 * lease expiring does not prove the worker stopped, so releasing it would let a second
 * delegation land on a still-busy pane. Results are published as immutable, versioned envelopes
 * so the main Pi reviews a specific artifact rather than "whatever the pane last printed".
 */
import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { HerdrError } from "./herdr.ts";

export type SubmitState = "intent" | "confirmed" | "unknown" | "rejected" | "resolved";

/** States that still occupy a pane. `unknown` counts: it may be running. */
const ACTIVE_STATES = "'intent','confirmed','unknown'";

export interface DelegationRecord {
  readonly id: string;
  readonly taskId: number | null;
  readonly goalId: string | null;
  readonly runId: string | null;
  readonly actionId: string | null;
  readonly target: string;
  readonly paneId: string | null;
  readonly agentName: string | null;
  readonly promptHash: string;
  readonly resultPath: string | null;
  readonly submitState: SubmitState;
  readonly submitStage: string;
  readonly submitErrorCode: string | null;
  readonly submitError: string | null;
  readonly submittedAt: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface BeginDelegationInput {
  readonly target: string;
  readonly paneId?: string;
  readonly agentName?: string;
  readonly prompt: string;
  readonly acceptance?: string;
  readonly resultPath?: string;
  readonly taskId?: number;
  readonly goalId?: string;
  readonly runId?: string;
  readonly actionId?: string;
}

export type SubmitOutcome =
  | { readonly state: "rejected"; readonly code?: string; readonly message: string }
  | { readonly state: "unknown"; readonly code?: string; readonly message: string }
  | { readonly state: "confirmed"; readonly message: string };

/**
 * Codes the CLI emits before it admits a prompt. Only these let us claim "provably not
 * submitted"; anything else — a timeout, a lost response, an unrecognised envelope — stays
 * uncertain, so the caller keeps reconciling instead of re-dispatching.
 */
const PRE_ADMISSION_CODES = new Set([
  // `agent_blocked` is documented by the CLI itself: "submission is rejected with agent_blocked
  // before any input is sent". `agent_not_ready` was observed in this workspace when the pane
  // was not a ready Pi. Both are refusals, not lost responses.
  "agent_session_changed", "agent_blocked", "agent_not_ready", "agent_not_found", "invalid_target", "pane_not_found",
]);

export function classifySubmitError(error: unknown): { state: "rejected" | "unknown"; code?: string; message: string } {
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof HerdrError && error.code && PRE_ADMISSION_CODES.has(error.code)) {
    return { state: "rejected", code: error.code, message };
  }
  return { state: "unknown", ...(error instanceof HerdrError && error.code ? { code: error.code } : {}), message };
}

export function paneKey(target: string, paneId?: string | null): string {
  return paneId ? `pane:${paneId}` : `target:${target}`;
}

export function hashText(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export class DelegationLedger {
  readonly #db: DatabaseSync;
  readonly #now: () => number;
  readonly #newId: () => string;
  readonly resultRoot: string;

  constructor(path: string, options: { now?: () => number; newId?: () => string } = {}) {
    this.#db = new DatabaseSync(path);
    this.resultRoot = join(dirname(path), 'delegation-results');
    this.#now = options.now ?? (() => Date.now());
    this.#newId = options.newId ?? (() => randomUUID());
    this.#db.exec(
      "PRAGMA busy_timeout = 5000;" +
      "CREATE TABLE IF NOT EXISTS delegations (" +
      "id TEXT PRIMARY KEY, task_id INTEGER, goal_id TEXT, run_id TEXT, action_id TEXT," +
      "target TEXT NOT NULL, pane_id TEXT, agent_name TEXT, pane_key TEXT NOT NULL," +
      "prompt_hash TEXT NOT NULL, result_path TEXT," +
      "submit_state TEXT NOT NULL, submit_stage TEXT NOT NULL, submit_error_code TEXT, submit_error TEXT," +
      "submitted_at INTEGER, terminal_reason TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);" +
      // The occupancy constraint lives in the schema, not in application checks: two processes
      // racing for one pane must be rejected by the database, not by a check-then-write gap.
      `CREATE UNIQUE INDEX IF NOT EXISTS delegations_pane_occupancy ON delegations(pane_key) WHERE submit_state IN (${ACTIVE_STATES});`,
    );
  }

  /**
   * Reserves the pane and records the submission intent before the CLI is called, so a crash
   * between here and the call leaves a durable "we were about to submit" rather than nothing.
   */
  begin(input: BeginDelegationInput): DelegationRecord {
    const id = this.#newId();
    const now = this.#now();
    const key = paneKey(input.target, input.paneId);
    try {
      this.#db.prepare(
        "INSERT INTO delegations(id,task_id,goal_id,run_id,action_id,target,pane_id,agent_name,pane_key,prompt_hash,result_path,submit_state,submit_stage,created_at,updated_at) " +
        "VALUES(?,?,?,?,?,?,?,?,?,?,?, 'intent','reserving',?,?)",
      ).run(
        id, input.taskId ?? null, input.goalId ?? null, input.runId ?? id, input.actionId ?? null,
        input.target, input.paneId ?? null, input.agentName ?? null, key,
        hashText(input.prompt), input.resultPath ?? join(this.resultRoot, id, 'result-v1.json'), now, now,
      );
    } catch (error) {
      if (/UNIQUE constraint failed: delegations\.pane_key/u.test(String((error as { message?: string }).message ?? ""))) {
        throw new Error(`该 pane 已被另一个受管委派占用（${key}）；同一 pane 不允许两个活跃委派`);
      }
      throw error;
    }
    return this.get(id);
  }

  /** The CLI accepted the submission. This is not proof of execution, only of admission. */
  confirm(id: string, details: { paneId?: string; agentName?: string; stage?: string } = {}): DelegationRecord {
    this.#db.prepare(
      "UPDATE delegations SET submit_state='confirmed',submit_stage=?,pane_id=COALESCE(?,pane_id),agent_name=COALESCE(?,agent_name),submitted_at=?,updated_at=? " +
      "WHERE id=? AND submit_state IN ('intent')",
    ).run(details.stage ?? "submitted", details.paneId ?? null, details.agentName ?? null, this.#now(), this.#now(), id);
    return this.get(id);
  }

  /** The response was lost or timed out. The pane stays occupied: it may be running. */
  markUnknown(id: string, details: { stage: string; code?: string; message: string }): DelegationRecord {
    this.#db.prepare(
      "UPDATE delegations SET submit_state='unknown',submit_stage=?,submit_error_code=?,submit_error=?,updated_at=? WHERE id=? AND submit_state='intent'",
    ).run(details.stage, details.code ?? null, details.message, this.#now(), id);
    return this.get(id);
  }

  /** The CLI refused it before admitting the prompt. Provably not submitted, so the pane frees. */
  markRejected(id: string, details: { stage: string; code?: string; message: string }): DelegationRecord {
    this.#db.prepare(
      "UPDATE delegations SET submit_state='rejected',submit_stage=?,submit_error_code=?,submit_error=?,terminal_reason=?,updated_at=? WHERE id=? AND submit_state='intent'",
    ).run(details.stage, details.code ?? null, details.message, "提交被明确拒绝，可证明未提交", this.#now(), id);
    return this.get(id);
  }

  /** Explicitly ends occupancy. Never time-driven: only a human or verified evidence frees a pane. */
  release(id: string, reason: string): DelegationRecord {
    this.#db.prepare(
      "UPDATE delegations SET submit_state='resolved',terminal_reason=?,updated_at=? WHERE id=? AND submit_state IN ('intent','confirmed','unknown')",
    ).run(reason, this.#now(), id);
    return this.get(id);
  }

  get(id: string): DelegationRecord {
    const row = this.#db.prepare("SELECT * FROM delegations WHERE id=?").get(id) as Record<string, any> | undefined;
    if (!row) throw new Error(`Delegation ${id} does not exist`);
    return mapDelegation(row);
  }

  /** Active delegations, optionally for one pane. Used to describe occupancy without releasing it. */
  registeredGoal(id: string): string | null {
    if (!this.#db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='herdr_goal_bindings'").get()) return null;
    const row=this.#db.prepare('SELECT b.goal_id FROM herdr_goal_bindings b JOIN delegations d ON d.goal_id=b.goal_id WHERE d.id=?').get(id);
    return row?String(row.goal_id):null;
  }

  active(paneKeys?: string): DelegationRecord[] {
    const sql = paneKeys
      ? `SELECT * FROM delegations WHERE submit_state IN (${ACTIVE_STATES}) AND pane_key=? ORDER BY created_at DESC`
      : `SELECT * FROM delegations WHERE submit_state IN (${ACTIVE_STATES}) ORDER BY created_at DESC`;
    const rows = paneKeys
      ? this.#db.prepare(sql).all(paneKeys) as unknown as Array<Record<string, any>>
      : this.#db.prepare(sql).all() as unknown as Array<Record<string, any>>;
    return rows.map(mapDelegation);
  }

  /** Delegations that were possibly submitted but never resolved — the reconciliation worklist. */
  unresolved(): DelegationRecord[] {
    return (this.#db.prepare(
      "SELECT * FROM delegations WHERE submit_state IN ('intent','confirmed','unknown') ORDER BY created_at ASC",
    ).all() as unknown as Array<Record<string, any>>).map(mapDelegation);
  }

  close(): void { this.#db.close(); }
}

function mapDelegation(row: Record<string, any>): DelegationRecord {
  return {
    id: String(row.id), taskId: row.task_id ?? null, goalId: row.goal_id ?? null, runId: row.run_id ?? null,
    actionId: row.action_id ?? null, target: String(row.target), paneId: row.pane_id ?? null,
    agentName: row.agent_name ?? null, promptHash: String(row.prompt_hash), resultPath: row.result_path ?? null,
    submitState: row.submit_state as SubmitState, submitStage: String(row.submit_stage),
    submitErrorCode: row.submit_error_code ?? null, submitError: row.submit_error ?? null,
    submittedAt: row.submitted_at ?? null, createdAt: Number(row.created_at), updatedAt: Number(row.updated_at),
  };
}

// --- Result envelopes -------------------------------------------------------

export interface ArtifactRef { readonly path: string; readonly size: number; readonly sha256: string }

export interface DelegationResult {
  readonly schemaVersion: 1;
  readonly delegationId: string;
  readonly runId: string;
  readonly resultVersion: number;
  /**
   * A worker may legitimately conclude "no change needed" or "the negative result is the
   * result". Those are normal outcomes with evidence, not failures to be papered over.
   */
  readonly outcome: "completed" | "no-change-required" | "negative-finding" | "blocked";
  readonly summary: string;
  readonly issues: readonly string[];
  readonly artifacts: readonly ArtifactRef[];
  readonly sources: readonly ArtifactRef[];
  readonly checks: ReadonlyArray<{ readonly name: string; readonly passed: boolean; readonly evidence: string }>;
  readonly decisionsRequired: readonly string[];
  readonly publishedAt: string;
}

export interface PublishResult { readonly path: string; readonly sha256: string }

/** Stable JSON: key order must not change the hash, or a re-publish would look like a conflict. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
}

/**
 * The single identity of a result version: sha256 over the canonical JSON of the envelope.
 *
 * This is deliberately the same value used for the result file's bytes, the returned publish
 * hash, and the event revision. Having the file carry a trailing newline made the file-bytes
 * hash differ from the canonical-content hash for the very same result, so two "hashes of the
 * result" existed and neither could be checked against the other. Now:
 *
 *   resultFileHash(published.path) === publishResult(...).sha256 === resultHash(result)
 *
 * and the event revision is `v<resultVersion>:<resultHash>`, so re-reading the file is enough to
 * verify both what was published and which revision an event refers to.
 */
export function resultHash(result: DelegationResult): string {
  return hashText(canonicalJson(result));
}

/** Recomputes the identity from the published file, so a review can verify the bytes it read. */
export function resultFileHash(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function artifactRef(path: string): ArtifactRef {
  const bytes = readFileSync(path);
  return { path, size: bytes.byteLength, sha256: createHash("sha256").update(bytes).digest("hex") };
}

export function describeArtifact(path: string): ArtifactRef {
  return artifactRef(path);
}

/**
 * Publishes a result version atomically and immutably: a temp file is fsynced, then hard-linked
 * into place, so a reader never sees a partial envelope and a published version is never
 * overwritten. Re-publishing identical content converges; different content for the same version
 * is a conflict and is refused rather than silently replacing an artifact the main Pi may have
 * already reviewed.
 */
export function publishResult(directory: string, result: DelegationResult): PublishResult {
  if (result.schemaVersion !== 1) throw new Error(`不支持的结果 schemaVersion：${result.schemaVersion}`);
  if (!result.delegationId.trim()) throw new Error("结果缺少 delegationId");
  if (!Number.isInteger(result.resultVersion) || result.resultVersion < 1) throw new Error("resultVersion 必须是从 1 开始的整数");
  mkdirSync(directory, { recursive: true });
  const target = join(directory, `result-v${result.resultVersion}.json`);
  // Exactly the canonical JSON, no trailing newline: the file's bytes hash to the same value as
  // `resultHash`, which is what the event revision embeds.
  const payload = canonicalJson(result);
  const sha256 = hashText(payload);
  if (existsSync(target)) {
    const existing = readFileSync(target, "utf8");
    if (hashText(existing) === sha256) return { path: target, sha256 };
    throw new Error(`结果版本已存在且内容不同（${target}）；已发布版本不可覆盖`);
  }
  const temp = join(directory, `.result-v${result.resultVersion}.${process.pid}.${Date.now()}.tmp`);
  const fd = openSync(temp, "w");
  try {
    writeSync(fd, payload);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    // Hard link: the destination either does not exist (we win) or does (another publisher won).
    linkSync(temp, target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      const existing = readFileSync(target, "utf8");
      if (hashText(existing) === sha256) return { path: target, sha256 };
      throw new Error(`结果版本已存在且内容不同（${target}）；已发布版本不可覆盖`);
    }
    throw error;
  } finally {
    try { unlinkSync(temp); } catch { /* the link is what matters; a leftover temp is harmless */ }
  }
  return { path: target, sha256 };
}

export function readResult(path: string): DelegationResult {
  const raw = JSON.parse(readFileSync(path, "utf8")) as DelegationResult;
  if (raw.schemaVersion !== 1) throw new Error(`结果 schemaVersion 不受支持：${raw.schemaVersion}`);
  if (!raw.delegationId || !raw.runId) throw new Error("结果缺少 delegationId/runId");
  if (!Array.isArray(raw.artifacts) || !Array.isArray(raw.checks)) throw new Error("结果缺少 artifacts/checks");
  return raw;
}

/**
 * Re-checks recorded artifacts against the filesystem. Acceptance calls this: an artifact that
 * changed after review invalidates the review, so acceptance is bound to the exact bytes.
 */
export function verifyArtifacts(refs: readonly ArtifactRef[]): Array<{ path: string; reason: string }> {
  const failures: Array<{ path: string; reason: string }> = [];
  for (const ref of refs) {
    try {
      const actual = artifactRef(ref.path);
      if (actual.size !== ref.size) failures.push({ path: ref.path, reason: `大小已变化：${ref.size} → ${actual.size}` });
      else if (actual.sha256 !== ref.sha256) failures.push({ path: ref.path, reason: "内容哈希已变化" });
    } catch {
      failures.push({ path: ref.path, reason: "产物已不存在" });
    }
  }
  return failures;
}
