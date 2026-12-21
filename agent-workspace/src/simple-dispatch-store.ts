/**
 * 极简派活可信内核存储：Task / Run / Lease / Event 四表模型。
 *
 * 与旧的 40 张交付表完全隔离，对已存在的 `simple_dispatch_tasks` 实行无损列迁移。
 * 核心不变量：
 * 1. Task 与 Run 分离：每次首次派发或业务返工生成独立不可变 `run_id`，保留 `parent_run_id` 与每轮基线/产物哈希。
 * 2. 轻量执行租约（`simple_dispatch_leases`）：事务内防跨进程并发重派与争抢；过期可安全接管，绝不锁死人工解卡与验收。
 * 3. 结构化契约与幂等键：`contract_hash` / `idempotency_key` 防重复提交；事件链支持幂等去重键。
 * 4. 严格区分执行停下（waiting_review）、主验收通过（done + acceptedAt）与真实送达（deliveryState=delivered）。
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { SimpleWorkerKind } from "./herdr.ts";
import type { SimpleExecutionMode } from "./simple-dispatch-policy.ts";
import { samePath } from "./fs-paths.mjs";
import type { FreshArtifactsReport, RunBaseline } from "./simple-dispatch-artifacts.ts";

export type SimpleTaskStatus = "running" | "blocked" | "waiting_review" | "done" | "cancelled" | "failed";
export type SimpleRunStatus = "running" | "blocked" | "waiting_review" | "accepted" | "rejected" | "cancelled" | "failed";
export type SimpleRunOrigin = "initial" | "rework";
export type SimpleTaskKind = "coding" | "general";
export type SimpleDeliverMode = "text" | "file" | "html-link";
export type SimpleDeliveryState = "none" | "pending" | "unknown" | "delivered";
export type SimpleTaskOriginChannel = "telegram" | "feishu" | "local";

/** 任务发起来源的目标路由元数据（飞书存 chatId / rootMessageId / threadId / openId）。 */
export interface SimpleTaskOriginTarget {
  readonly channel?: SimpleTaskOriginChannel;
  readonly chatId?: string | number;
  readonly rootMessageId?: string;
  readonly threadId?: string | number;
  readonly openId?: string;
}

/** 自动构造的规范化结构化任务契约（模型直接传参，无需手写白名单 JSON 文件）。 */
export interface SimpleTaskContract {
  readonly schemaVersion: 1;
  readonly title: string;
  readonly task: string;
  readonly kind: SimpleTaskKind;
  readonly sourceCwd: string;
  readonly acceptance: readonly string[];
  readonly deliverMode: SimpleDeliverMode;
  readonly deliverFile: string | null;
  readonly deliverDestination: string | null;
  readonly maxReworks: number;
}

export interface SimpleDispatchTask {
  readonly id: string;
  readonly activeRunId: string | null;
  readonly idempotencyKey: string | null;
  readonly contractJson: string | null;
  readonly contractHash: string | null;
  readonly title: string;
  readonly task: string;
  readonly kind: SimpleTaskKind;
  readonly cwd: string;
  readonly sourceCwd: string;
  readonly worktreePath: string | null;
  readonly branchName: string | null;
  readonly workerKind: SimpleWorkerKind;
  readonly workerName: string;
  readonly executionMode: SimpleExecutionMode;
  readonly paneId: string;
  readonly terminalId: string | null;
  readonly workerCreated: boolean;
  readonly status: SimpleTaskStatus;
  readonly round: number;
  readonly reworkCount: number;
  readonly maxReworks: number;
  readonly seenWorking: boolean;
  readonly lastStateSeq: number | null;
  readonly lastAgentState: string | null;
  readonly screenBaselineHash: string | null;
  readonly dispatchedAt: number;
  readonly deliverMode: SimpleDeliverMode;
  readonly deliverFile: string | null;
  readonly deliverDestination: string | null;
  readonly acceptanceSummary: string | null;
  readonly acceptanceChecks: string | null;
  readonly acceptedAt: number | null;
  readonly deliveryState: SimpleDeliveryState;
  readonly deliveryReceiptJson: string | null;
  readonly blockedSnapshot: string | null;
  readonly blockedNotifiedRound: number;
  readonly wakeAttempts: number;
  readonly lastWakeAt: number | null;
  readonly wakeFallbackNotified: boolean;
  readonly lastError: string | null;
  readonly originChannel: SimpleTaskOriginChannel;
  readonly originTargetJson: string | null;
  readonly originTarget: SimpleTaskOriginTarget | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface SimpleDispatchRun {
  readonly id: string;
  readonly taskId: string;
  readonly round: number;
  readonly origin: SimpleRunOrigin;
  readonly parentRunId: string | null;
  readonly workerKind: SimpleWorkerKind;
  readonly workerName: string;
  readonly executionMode: SimpleExecutionMode;
  readonly paneId: string;
  readonly terminalId: string | null;
  readonly cwd: string;
  readonly worktreePath: string | null;
  readonly branchName: string | null;
  readonly status: SimpleRunStatus;
  readonly baselineJson: string | null;
  readonly baselineHash: string | null;
  readonly freshArtifactsJson: string | null;
  readonly artifactsHash: string | null;
  readonly acceptanceSummary: string | null;
  readonly acceptanceChecks: string | null;
  readonly acceptedAt: number | null;
  readonly deliveryState: SimpleDeliveryState;
  readonly deliveryReceiptJson: string | null;
  readonly error: string | null;
  readonly startedAt: number;
  readonly finishedAt: number | null;
}

export interface SimpleDispatchLease {
  readonly taskId: string;
  readonly runId: string;
  readonly ownerId: string;
  readonly leaseToken: string;
  readonly acquiredAt: number;
  readonly expiresAt: number;
}

export interface SimpleDispatchEvent {
  readonly id: number;
  readonly taskId: string;
  readonly runId: string | null;
  readonly type: string;
  readonly detail: string;
  readonly idempotencyKey: string | null;
  readonly createdAt: number;
}

export interface CreateSimpleTaskInput {
  readonly id?: string;
  readonly runId?: string;
  readonly idempotencyKey?: string | null;
  readonly contract?: SimpleTaskContract;
  readonly title: string;
  readonly task: string;
  readonly kind: SimpleTaskKind;
  readonly cwd: string;
  readonly sourceCwd: string;
  readonly worktreePath?: string | null;
  readonly branchName?: string | null;
  readonly workerKind: SimpleWorkerKind;
  readonly workerName: string;
  readonly executionMode?: SimpleExecutionMode;
  readonly paneId: string;
  readonly terminalId?: string | null;
  readonly workerCreated: boolean;
  readonly lastStateSeq?: number | null;
  readonly screenBaselineHash?: string | null;
  readonly baseline?: RunBaseline;
  readonly baselineHash?: string;
  readonly ownerId?: string;
  readonly leaseTtlMs?: number;
  readonly maxConcurrent?: number;
  readonly maxReworks: number;
  readonly deliverMode: SimpleDeliverMode;
  readonly deliverFile?: string | null;
  readonly deliverDestination?: string | null;
  readonly originChannel?: SimpleTaskOriginChannel;
  readonly originTarget?: SimpleTaskOriginTarget | null;
  readonly now?: number;
}

const ACTIVE_STATUSES: readonly SimpleTaskStatus[] = ["running", "blocked", "waiting_review"];
const DEFAULT_LEASE_TTL_MS = 60_000;

export function buildTaskContract(input: {
  title: string;
  task: string;
  kind: SimpleTaskKind;
  sourceCwd: string;
  acceptance?: readonly string[];
  deliverMode: SimpleDeliverMode;
  deliverFile?: string | null;
  deliverDestination?: string | null;
  maxReworks: number;
}): { contract: SimpleTaskContract; contractJson: string; contractHash: string } {
  const acceptance = (input.acceptance ?? [])
    .map((item) => item.trim())
    .filter(Boolean);
  const contract: SimpleTaskContract = {
    schemaVersion: 1,
    title: input.title.trim(),
    task: input.task.trim(),
    kind: input.kind,
    sourceCwd: input.sourceCwd,
    acceptance: acceptance.length ? acceptance : ["主 Agent 实际核对产物或执行输出并确认符合任务要求"],
    deliverMode: input.deliverMode,
    deliverFile: input.deliverFile ?? null,
    deliverDestination: input.deliverDestination ?? null,
    maxReworks: input.maxReworks,
  };
  const contractJson = JSON.stringify(contract);
  const contractHash = createHash("sha256").update(contractJson).digest("hex");
  return { contract, contractJson, contractHash };
}

function normalizeOriginChannel(value: unknown): SimpleTaskOriginChannel {
  if (value === "feishu" || value === "local" || value === "telegram") return value;
  return "telegram";
}

function parseOriginTarget(raw: unknown): SimpleTaskOriginTarget | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as SimpleTaskOriginTarget)
      : null;
  } catch {
    return null;
  }
}

function rowToTask(row: Record<string, unknown>): SimpleDispatchTask {
  const originTargetJson = typeof row.origin_target_json === "string" ? row.origin_target_json : null;
  return {
    id: String(row.id),
    activeRunId: typeof row.active_run_id === "string" ? row.active_run_id : null,
    idempotencyKey: typeof row.idempotency_key === "string" ? row.idempotency_key : null,
    contractJson: typeof row.contract_json === "string" ? row.contract_json : null,
    contractHash: typeof row.contract_hash === "string" ? row.contract_hash : null,
    title: String(row.title),
    task: String(row.task),
    kind: row.kind === "coding" ? "coding" : "general",
    cwd: String(row.cwd),
    sourceCwd: String(row.source_cwd),
    worktreePath: typeof row.worktree_path === "string" ? row.worktree_path : null,
    branchName: typeof row.branch_name === "string" ? row.branch_name : null,
    workerKind: String(row.worker_kind) as SimpleWorkerKind,
    workerName: String(row.worker_name),
    executionMode: row.execution_mode === "headless" ? "headless" : "interactive",
    paneId: String(row.pane_id),
    terminalId: typeof row.terminal_id === "string" ? row.terminal_id : null,
    workerCreated: Boolean(row.worker_created),
    status: String(row.status) as SimpleTaskStatus,
    round: Number(row.round),
    reworkCount: Number(row.rework_count),
    maxReworks: Number(row.max_reworks),
    seenWorking: Boolean(row.seen_working),
    lastStateSeq: typeof row.last_state_seq === "number" ? row.last_state_seq : null,
    lastAgentState: typeof row.last_agent_state === "string" ? row.last_agent_state : null,
    screenBaselineHash: typeof row.screen_baseline_hash === "string" ? row.screen_baseline_hash : null,
    dispatchedAt: Number(row.dispatched_at),
    deliverMode: String(row.deliver_mode) as SimpleDeliverMode,
    deliverFile: typeof row.deliver_file === "string" ? row.deliver_file : null,
    deliverDestination: typeof row.deliver_destination === "string" ? row.deliver_destination : null,
    acceptanceSummary: typeof row.acceptance_summary === "string" ? row.acceptance_summary : null,
    acceptanceChecks: typeof row.acceptance_checks === "string" ? row.acceptance_checks : null,
    acceptedAt: typeof row.accepted_at === "number" ? row.accepted_at : null,
    deliveryState: String(row.delivery_state) as SimpleDeliveryState,
    deliveryReceiptJson: typeof row.delivery_receipt_json === "string" ? row.delivery_receipt_json : null,
    blockedSnapshot: typeof row.blocked_snapshot === "string" ? row.blocked_snapshot : null,
    blockedNotifiedRound: Number(row.blocked_notified_round ?? 0),
    wakeAttempts: Number(row.wake_attempts ?? 0),
    lastWakeAt: typeof row.last_wake_at === "number" ? row.last_wake_at : null,
    wakeFallbackNotified: Boolean(row.wake_fallback_notified),
    lastError: typeof row.last_error === "string" ? row.last_error : null,
    originChannel: normalizeOriginChannel(row.origin_channel),
    originTargetJson,
    originTarget: parseOriginTarget(originTargetJson),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function rowToRun(row: Record<string, unknown>): SimpleDispatchRun {
  return {
    id: String(row.id),
    taskId: String(row.task_id),
    round: Number(row.round),
    origin: row.origin === "rework" ? "rework" : "initial",
    parentRunId: typeof row.parent_run_id === "string" ? row.parent_run_id : null,
    workerKind: String(row.worker_kind) as SimpleWorkerKind,
    workerName: String(row.worker_name),
    executionMode: row.execution_mode === "headless" ? "headless" : "interactive",
    paneId: String(row.pane_id),
    terminalId: typeof row.terminal_id === "string" ? row.terminal_id : null,
    cwd: String(row.cwd),
    worktreePath: typeof row.worktree_path === "string" ? row.worktree_path : null,
    branchName: typeof row.branch_name === "string" ? row.branch_name : null,
    status: String(row.status) as SimpleRunStatus,
    baselineJson: typeof row.baseline_json === "string" ? row.baseline_json : null,
    baselineHash: typeof row.baseline_hash === "string" ? row.baseline_hash : null,
    freshArtifactsJson: typeof row.fresh_artifacts_json === "string" ? row.fresh_artifacts_json : null,
    artifactsHash: typeof row.artifacts_hash === "string" ? row.artifacts_hash : null,
    acceptanceSummary: typeof row.acceptance_summary === "string" ? row.acceptance_summary : null,
    acceptanceChecks: typeof row.acceptance_checks === "string" ? row.acceptance_checks : null,
    acceptedAt: typeof row.accepted_at === "number" ? row.accepted_at : null,
    deliveryState: String(row.delivery_state) as SimpleDeliveryState,
    deliveryReceiptJson: typeof row.delivery_receipt_json === "string" ? row.delivery_receipt_json : null,
    error: typeof row.error === "string" ? row.error : null,
    startedAt: Number(row.started_at),
    finishedAt: typeof row.finished_at === "number" ? row.finished_at : null,
  };
}

function rowToLease(row: Record<string, unknown>): SimpleDispatchLease {
  return {
    taskId: String(row.task_id),
    runId: String(row.run_id),
    ownerId: String(row.owner_id),
    leaseToken: String(row.lease_token),
    acquiredAt: Number(row.acquired_at),
    expiresAt: Number(row.expires_at),
  };
}

export class SimpleDispatchStore {
  readonly db: DatabaseSync;

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS simple_dispatch_tasks (
        id TEXT PRIMARY KEY,
        active_run_id TEXT,
        idempotency_key TEXT,
        contract_json TEXT,
        contract_hash TEXT,
        title TEXT NOT NULL,
        task TEXT NOT NULL,
        kind TEXT NOT NULL,
        cwd TEXT NOT NULL,
        source_cwd TEXT NOT NULL,
        worktree_path TEXT,
        branch_name TEXT,
        worker_kind TEXT NOT NULL,
        worker_name TEXT NOT NULL,
        execution_mode TEXT NOT NULL DEFAULT 'interactive',
        pane_id TEXT NOT NULL,
        terminal_id TEXT,
        worker_created INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL,
        round INTEGER NOT NULL DEFAULT 1,
        rework_count INTEGER NOT NULL DEFAULT 0,
        max_reworks INTEGER NOT NULL DEFAULT 2,
        seen_working INTEGER NOT NULL DEFAULT 0,
        last_state_seq INTEGER,
        last_agent_state TEXT,
        screen_baseline_hash TEXT,
        dispatched_at INTEGER NOT NULL,
        deliver_mode TEXT NOT NULL DEFAULT 'text',
        deliver_file TEXT,
        deliver_destination TEXT,
        acceptance_summary TEXT,
        acceptance_checks TEXT,
        accepted_at INTEGER,
        delivery_state TEXT NOT NULL DEFAULT 'none',
        delivery_receipt_json TEXT,
        blocked_snapshot TEXT,
        blocked_notified_round INTEGER NOT NULL DEFAULT 0,
        wake_attempts INTEGER NOT NULL DEFAULT 0,
        last_wake_at INTEGER,
        wake_fallback_notified INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        origin_channel TEXT NOT NULL DEFAULT 'telegram',
        origin_target_json TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_simple_dispatch_status ON simple_dispatch_tasks(status, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_simple_dispatch_pane ON simple_dispatch_tasks(pane_id, status);

      CREATE TABLE IF NOT EXISTS simple_dispatch_runs (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        round INTEGER NOT NULL,
        origin TEXT NOT NULL,
        parent_run_id TEXT,
        worker_kind TEXT NOT NULL,
        worker_name TEXT NOT NULL,
        execution_mode TEXT NOT NULL DEFAULT 'interactive',
        pane_id TEXT NOT NULL,
        terminal_id TEXT,
        cwd TEXT NOT NULL,
        worktree_path TEXT,
        branch_name TEXT,
        status TEXT NOT NULL,
        baseline_json TEXT,
        baseline_hash TEXT,
        fresh_artifacts_json TEXT,
        artifacts_hash TEXT,
        acceptance_summary TEXT,
        acceptance_checks TEXT,
        accepted_at INTEGER,
        delivery_state TEXT NOT NULL DEFAULT 'none',
        delivery_receipt_json TEXT,
        error TEXT,
        started_at INTEGER NOT NULL,
        finished_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_simple_dispatch_runs_task ON simple_dispatch_runs(task_id, started_at DESC);

      CREATE TABLE IF NOT EXISTS simple_dispatch_leases (
        task_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        lease_token TEXT NOT NULL,
        acquired_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS simple_dispatch_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT NOT NULL,
        run_id TEXT,
        type TEXT NOT NULL,
        detail TEXT NOT NULL,
        idempotency_key TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_simple_dispatch_events_task ON simple_dispatch_events(task_id, id DESC);
    `);
    this.#migrateColumns();
  }

  /** 对已建表的生产库无损补列，保留所有历史记录。 */
  #migrateColumns(): void {
    const ensureCol = (table: string, col: string, def: string) => {
      const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
      if (!cols.some((c) => c.name === col)) {
        try { this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`); }
        catch { /* 并发迁移时由另一连接完成，忽略重复列错误 */ }
      }
    };
    ensureCol("simple_dispatch_tasks", "active_run_id", "TEXT");
    ensureCol("simple_dispatch_tasks", "idempotency_key", "TEXT");
    ensureCol("simple_dispatch_tasks", "contract_json", "TEXT");
    ensureCol("simple_dispatch_tasks", "contract_hash", "TEXT");
    ensureCol("simple_dispatch_tasks", "origin_channel", "TEXT NOT NULL DEFAULT 'telegram'");
    ensureCol("simple_dispatch_tasks", "origin_target_json", "TEXT");
    ensureCol("simple_dispatch_tasks", "execution_mode", "TEXT NOT NULL DEFAULT 'interactive'");
    ensureCol("simple_dispatch_runs", "execution_mode", "TEXT NOT NULL DEFAULT 'interactive'");
    ensureCol("simple_dispatch_events", "run_id", "TEXT");
    ensureCol("simple_dispatch_events", "idempotency_key", "TEXT");
    this.db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_simple_dispatch_idem
        ON simple_dispatch_tasks(idempotency_key) WHERE idempotency_key IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_simple_dispatch_contract_hash
        ON simple_dispatch_tasks(contract_hash, status);
      CREATE INDEX IF NOT EXISTS simple_dispatch_tasks_origin_root_idx
        ON simple_dispatch_tasks(origin_channel, updated_at DESC);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_simple_dispatch_event_idem
        ON simple_dispatch_events(idempotency_key) WHERE idempotency_key IS NOT NULL;
    `);
  }

  close(): void {
    this.db.close();
  }

  newId(): string {
    return `t-${randomBytes(4).toString("hex")}`;
  }

  newRunId(): string {
    return `r-${randomBytes(4).toString("hex")}`;
  }

  /** 按显式幂等键或同契约哈希查找可复用的既有任务，避免重试重复派单。 */
  findReusableDispatch(idempotencyKey: string | null, contractHash: string | null): SimpleDispatchTask | undefined {
    if (idempotencyKey) {
      const byKey = this.db.prepare(
        "SELECT * FROM simple_dispatch_tasks WHERE idempotency_key = ? LIMIT 1",
      ).get(idempotencyKey) as Record<string, unknown> | undefined;
      if (byKey) return rowToTask(byKey);
    }
    if (contractHash) {
      const byHash = this.db.prepare(
        "SELECT * FROM simple_dispatch_tasks WHERE contract_hash = ? AND status IN ('running', 'blocked', 'waiting_review') ORDER BY updated_at DESC LIMIT 1",
      ).get(contractHash) as Record<string, unknown> | undefined;
      if (byHash) return rowToTask(byHash);
    }
    return undefined;
  }

  /**
   * 原子事务创建任务、首轮不可变 Run 并认领执行租约。
   * 在写事务内复核幂等、并发容量与目标窗格独占，杜绝并发双派。
   */
  createTask(input: CreateSimpleTaskInput): SimpleDispatchTask {
    const id = input.id ?? this.newId();
    const runId = input.runId ?? this.newRunId();
    const now = input.now ?? Date.now();
    const { contractJson, contractHash } = input.contract
      ? {
        contractJson: JSON.stringify(input.contract),
        contractHash: createHash("sha256").update(JSON.stringify(input.contract)).digest("hex"),
      }
      : buildTaskContract({
        title: input.title,
        task: input.task,
        kind: input.kind,
        sourceCwd: input.sourceCwd,
        deliverMode: input.deliverMode,
        deliverFile: input.deliverFile ?? null,
        deliverDestination: input.deliverDestination ?? null,
        maxReworks: input.maxReworks,
      });

    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (input.maxConcurrent !== undefined) {
        const activeCount = Number(
          (this.db.prepare(
            "SELECT COUNT(*) AS n FROM simple_dispatch_tasks WHERE status IN ('running', 'blocked', 'waiting_review')",
          ).get() as { n: number }).n,
        );
        if (activeCount >= input.maxConcurrent) {
          throw new Error(`并发容量已满（${activeCount}/${input.maxConcurrent}），拒绝重复派发`);
        }
      }
      const paneBusy = this.db.prepare(
        "SELECT id, status FROM simple_dispatch_tasks WHERE pane_id = ? AND status IN ('running', 'blocked', 'waiting_review') LIMIT 1",
      ).get(input.paneId) as { id: string; status: string } | undefined;
      if (paneBusy) {
        throw new Error(`窗格 ${input.paneId} 已被活跃任务 ${paneBusy.id}（${paneBusy.status}）占用`);
      }

      const originChannel = normalizeOriginChannel(input.originChannel);
      const originTargetJson = input.originTarget ? JSON.stringify(input.originTarget) : null;
      const executionMode: SimpleExecutionMode = input.executionMode === "headless" ? "headless" : "interactive";

      this.db.prepare(`
        INSERT INTO simple_dispatch_tasks (
          id, active_run_id, idempotency_key, contract_json, contract_hash,
          title, task, kind, cwd, source_cwd, worktree_path, branch_name,
          worker_kind, worker_name, execution_mode, pane_id, terminal_id, worker_created,
          status, round, rework_count, max_reworks, seen_working,
          last_state_seq, last_agent_state, screen_baseline_hash, dispatched_at,
          deliver_mode, deliver_file, deliver_destination,
          delivery_state, origin_channel, origin_target_json, created_at, updated_at
        ) VALUES (
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?,
          'running', 1, 0, ?, 0,
          ?, 'idle', ?, ?,
          ?, ?, ?,
          'none', ?, ?, ?, ?
        )
      `).run(
        id, runId, input.idempotencyKey ?? null, contractJson, contractHash,
        input.title, input.task, input.kind, input.cwd, input.sourceCwd,
        input.worktreePath ?? null, input.branchName ?? null,
        input.workerKind, input.workerName, executionMode, input.paneId, input.terminalId ?? null,
        input.workerCreated ? 1 : 0,
        input.maxReworks,
        input.lastStateSeq ?? null, input.screenBaselineHash ?? null, now,
        input.deliverMode, input.deliverFile ?? null, input.deliverDestination ?? null,
        originChannel, originTargetJson, now, now,
      );

      this.db.prepare(`
        INSERT INTO simple_dispatch_runs (
          id, task_id, round, origin, parent_run_id,
          worker_kind, worker_name, execution_mode, pane_id, terminal_id, cwd, worktree_path, branch_name,
          status, baseline_json, baseline_hash, delivery_state, started_at
        ) VALUES (
          ?, ?, 1, 'initial', NULL,
          ?, ?, ?, ?, ?, ?, ?, ?,
          'running', ?, ?, 'none', ?
        )
      `).run(
        runId, id,
        input.workerKind, input.workerName, executionMode, input.paneId, input.terminalId ?? null,
        input.cwd, input.worktreePath ?? null, input.branchName ?? null,
        input.baseline ? JSON.stringify(input.baseline) : null,
        input.baselineHash ?? null,
        now,
      );

      const ownerId = input.ownerId ?? `pid:${process.pid}`;
      const leaseTtlMs = input.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS;
      this.db.prepare(`
        INSERT OR REPLACE INTO simple_dispatch_leases (task_id, run_id, owner_id, lease_token, acquired_at, expires_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(id, runId, ownerId, randomUUID(), now, now + leaseTtlMs);

      this.recordEvent(
        id,
        "dispatched",
        `派发给 ${input.workerName}（${input.workerKind}，${input.paneId}），run=${runId}，目录 ${input.cwd}${input.baselineHash ? `，基线 ${input.baselineHash.slice(0, 10)}` : ""}`,
        now,
        runId,
        `dispatched:${id}:${runId}`,
      );
      this.db.exec("COMMIT");
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* 保留原始错误 */ }
      throw error;
    }
    return this.require(id);
  }

  /** 支持精确 ID 或唯一前缀查找，避免手机上抄全 ID。 */
  get(idOrPrefix: string): SimpleDispatchTask | undefined {
    const key = idOrPrefix.trim();
    if (!key) return undefined;
    const exact = this.db.prepare("SELECT * FROM simple_dispatch_tasks WHERE id = ?").get(key) as Record<string, unknown> | undefined;
    if (exact) return rowToTask(exact);
    const rows = this.db.prepare("SELECT * FROM simple_dispatch_tasks WHERE id LIKE ? ORDER BY updated_at DESC LIMIT 5")
      .all(`${key}%`) as Array<Record<string, unknown>>;
    if (rows.length === 1) return rowToTask(rows[0]!);
    if (rows.length > 1) {
      throw new Error(`任务前缀 "${key}" 匹配到多个任务：${rows.map((r) => String(r.id)).join(", ")}，请多输几位`);
    }
    return undefined;
  }

  require(idOrPrefix: string): SimpleDispatchTask {
    const found = this.get(idOrPrefix);
    if (!found) throw new Error(`找不到派活任务：${idOrPrefix}`);
    return found;
  }

  getRun(runId: string): SimpleDispatchRun | undefined {
    const row = this.db.prepare("SELECT * FROM simple_dispatch_runs WHERE id = ?").get(runId) as Record<string, unknown> | undefined;
    return row ? rowToRun(row) : undefined;
  }

  activeRun(taskId: string): SimpleDispatchRun | undefined {
    const task = this.get(taskId);
    if (!task) return undefined;
    if (task.activeRunId) return this.getRun(task.activeRunId);
    const row = this.db.prepare("SELECT * FROM simple_dispatch_runs WHERE task_id = ? ORDER BY started_at DESC LIMIT 1")
      .get(task.id) as Record<string, unknown> | undefined;
    return row ? rowToRun(row) : undefined;
  }

  listRuns(taskId: string): SimpleDispatchRun[] {
    const rows = this.db.prepare("SELECT * FROM simple_dispatch_runs WHERE task_id = ? ORDER BY started_at ASC")
      .all(taskId) as Array<Record<string, unknown>>;
    return rows.map(rowToRun);
  }

  getLease(taskId: string): SimpleDispatchLease | undefined {
    const row = this.db.prepare("SELECT * FROM simple_dispatch_leases WHERE task_id = ?").get(taskId) as Record<string, unknown> | undefined;
    return row ? rowToLease(row) : undefined;
  }

  /** 认领或接管过期租约；有效租约归属其他 owner 时返回 undefined，不强抢。 */
  claimLease(taskId: string, runId: string, ownerId: string, ttlMs = DEFAULT_LEASE_TTL_MS, now = Date.now()): SimpleDispatchLease | undefined {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.db.prepare("SELECT * FROM simple_dispatch_leases WHERE task_id = ?").get(taskId) as Record<string, unknown> | undefined;
      if (existing && String(existing.owner_id) !== ownerId && Number(existing.expires_at) > now) {
        this.db.exec("COMMIT");
        return undefined;
      }
      const token = existing && String(existing.owner_id) === ownerId && String(existing.run_id) === runId
        ? String(existing.lease_token)
        : randomUUID();
      this.db.prepare(`
        INSERT OR REPLACE INTO simple_dispatch_leases (task_id, run_id, owner_id, lease_token, acquired_at, expires_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(taskId, runId, ownerId, token, existing ? Number(existing.acquired_at) : now, now + ttlMs);
      this.db.exec("COMMIT");
      return this.getLease(taskId);
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* ignore */ }
      throw error;
    }
  }

  /** 租约续期；由当前 owner 的 Watchdog 定期调用。 */
  renewLease(taskId: string, ownerId: string, ttlMs = DEFAULT_LEASE_TTL_MS, now = Date.now()): boolean {
    const res = this.db.prepare(
      "UPDATE simple_dispatch_leases SET expires_at = ? WHERE task_id = ? AND (owner_id = ? OR expires_at <= ?)",
    ).run(now + ttlMs, taskId, ownerId, now);
    if (res.changes > 0) {
      this.db.prepare("UPDATE simple_dispatch_leases SET owner_id = ? WHERE task_id = ?").run(ownerId, taskId);
      return true;
    }
    return false;
  }

  releaseLease(taskId: string): void {
    this.db.prepare("DELETE FROM simple_dispatch_leases WHERE task_id = ?").run(taskId);
  }

  listActive(): SimpleDispatchTask[] {
    const rows = this.db.prepare(
      "SELECT * FROM simple_dispatch_tasks WHERE status IN ('running', 'blocked', 'waiting_review') ORDER BY updated_at DESC",
    ).all() as Array<Record<string, unknown>>;
    return rows.map(rowToTask);
  }

  listRecent(limit = 15): SimpleDispatchTask[] {
    const rows = this.db.prepare(
      "SELECT * FROM simple_dispatch_tasks ORDER BY updated_at DESC LIMIT ?",
    ).all(limit) as Array<Record<string, unknown>>;
    return rows.map(rowToTask);
  }

  activeForPane(paneId: string): SimpleDispatchTask | undefined {
    const row = this.db.prepare(
      "SELECT * FROM simple_dispatch_tasks WHERE pane_id = ? AND status IN ('running', 'blocked', 'waiting_review') ORDER BY updated_at DESC LIMIT 1",
    ).get(paneId) as Record<string, unknown> | undefined;
    return row ? rowToTask(row) : undefined;
  }

  activeForSourceDir(sourceCwd: string): SimpleDispatchTask[] {
    return this.listActive().filter((item) => samePath(item.sourceCwd, sourceCwd) || samePath(item.cwd, sourceCwd));
  }

  /**
   * 按发起渠道与话题根消息 ID 反查绑定任务（优先返回该话题下的活跃任务，其次最近更新任务）。
   * 走 `simple_dispatch_tasks_origin_root_idx(origin_channel, updated_at DESC)` 索引。
   */
  findByOriginRoot(originChannel: SimpleTaskOriginChannel, rootMessageId: string): SimpleDispatchTask | undefined {
    const key = rootMessageId.trim();
    if (!key) return undefined;
    const rows = this.db.prepare(
      "SELECT * FROM simple_dispatch_tasks WHERE origin_channel = ? AND origin_target_json IS NOT NULL ORDER BY updated_at DESC LIMIT 200",
    ).all(originChannel) as Array<Record<string, unknown>>;
    let latestFallback: SimpleDispatchTask | undefined;
    for (const row of rows) {
      const task = rowToTask(row);
      const target = task.originTarget;
      let deliveryMessageId: string | undefined;
      if (task.deliveryReceiptJson) {
        try {
          const parsed = JSON.parse(task.deliveryReceiptJson) as Record<string, unknown>;
          if (typeof parsed.messageId === "string" && parsed.messageId.trim()) {
            deliveryMessageId = parsed.messageId.trim();
          }
        } catch { /* ignore */ }
      }
      const matchesRoot = Boolean(
        (target && (target.rootMessageId === key || (target.threadId !== undefined && String(target.threadId) === key)))
        || deliveryMessageId === key,
      );
      if (!matchesRoot) continue;
      if (this.isActiveStatus(task.status)) return task;
      if (!latestFallback) latestFallback = task;
    }
    return latestFallback;
  }

  /** 绑定或补全任务的发起渠道目标信息（例如把飞书新建的话题根消息 ID 绑定到任务）。 */
  bindOriginTarget(
    id: string,
    originTarget: SimpleTaskOriginTarget,
    originChannel?: SimpleTaskOriginChannel,
    now = Date.now(),
  ): SimpleDispatchTask {
    const current = this.require(id);
    const merged: SimpleTaskOriginTarget = {
      ...(current.originTarget ?? {}),
      ...originTarget,
    };
    const channel = originChannel ? normalizeOriginChannel(originChannel) : current.originChannel;
    this.db.prepare(
      "UPDATE simple_dispatch_tasks SET origin_channel = ?, origin_target_json = ?, updated_at = ? WHERE id = ?",
    ).run(channel, JSON.stringify(merged), now, current.id);
    return this.require(current.id);
  }

  isActiveStatus(status: SimpleTaskStatus): boolean {
    return ACTIVE_STATUSES.includes(status);
  }

  /** 幂等事件写入：提供 idempotencyKey 时重复写入自动忽略，保证事件链不重复。 */
  recordEvent(
    taskId: string,
    type: string,
    detail: string,
    now = Date.now(),
    runId?: string | null,
    idempotencyKey?: string | null,
  ): void {
    const resolvedRunId = runId !== undefined ? runId : (this.get(taskId)?.activeRunId ?? null);
    this.db.prepare(
      "INSERT OR IGNORE INTO simple_dispatch_events (task_id, run_id, type, detail, idempotency_key, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(taskId, resolvedRunId, type, detail, idempotencyKey ?? null, now);
  }

  events(taskId: string, limit = 20): SimpleDispatchEvent[] {
    const rows = this.db.prepare(
      "SELECT id, task_id, run_id, type, detail, idempotency_key, created_at FROM simple_dispatch_events WHERE task_id = ? ORDER BY id DESC LIMIT ?",
    ).all(taskId, limit) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: Number(row.id),
      taskId: String(row.task_id),
      runId: typeof row.run_id === "string" ? row.run_id : null,
      type: String(row.type),
      detail: String(row.detail),
      idempotencyKey: typeof row.idempotency_key === "string" ? row.idempotency_key : null,
      createdAt: Number(row.created_at),
    }));
  }

  /** 落盘当前 Run 的新鲜产物清单与内容总哈希。 */
  saveRunFreshArtifacts(taskId: string, runId: string, report: FreshArtifactsReport, now = Date.now()): SimpleDispatchRun | undefined {
    this.db.prepare(
      "UPDATE simple_dispatch_runs SET fresh_artifacts_json = ?, artifacts_hash = ? WHERE id = ? AND task_id = ?",
    ).run(JSON.stringify(report), report.artifactsHash, runId, taskId);
    const summary = report.artifacts.length
      ? `检测到 ${report.artifacts.length} 个新鲜产物（hash=${report.artifactsHash.slice(0, 10)}）：${report.artifacts.slice(0, 5).map((a) => `${a.relativePath}[${a.change}]`).join("、")}`
      : `本轮未检测到目录文件改动（hash=${report.artifactsHash.slice(0, 10)}）`;
    this.recordEvent(taskId, "fresh_artifacts", summary, now, runId, `artifacts:${runId}:${report.artifactsHash}`);
    return this.getRun(runId);
  }

  markWorking(id: string, stateSeq: number | null, now = Date.now()): SimpleDispatchTask {
    const current = this.require(id);
    this.db.prepare(`
      UPDATE simple_dispatch_tasks
      SET status = 'running', seen_working = 1, last_agent_state = 'working',
          last_state_seq = COALESCE(?, last_state_seq), blocked_snapshot = NULL, updated_at = ?
      WHERE id = ? AND status IN ('running', 'blocked')
    `).run(stateSeq, now, id);
    if (current.activeRunId) {
      this.db.prepare("UPDATE simple_dispatch_runs SET status = 'running' WHERE id = ? AND status IN ('running', 'blocked')")
        .run(current.activeRunId);
    }
    return this.require(id);
  }

  markBlocked(id: string, snapshot: string, stateSeq: number | null, markNotified = false, now = Date.now()): SimpleDispatchTask {
    const current = this.require(id);
    this.db.prepare(`
      UPDATE simple_dispatch_tasks
      SET status = 'blocked', last_agent_state = 'blocked',
          last_state_seq = COALESCE(?, last_state_seq), blocked_snapshot = ?,
          blocked_notified_round = CASE WHEN ? = 1 THEN round ELSE blocked_notified_round END,
          updated_at = ?
      WHERE id = ? AND status IN ('running', 'blocked')
    `).run(stateSeq, snapshot, markNotified ? 1 : 0, now, id);
    if (current.activeRunId) {
      this.db.prepare("UPDATE simple_dispatch_runs SET status = 'blocked' WHERE id = ? AND status IN ('running', 'blocked')")
        .run(current.activeRunId);
    }
    if (current.status !== "blocked") {
      this.recordEvent(id, "blocked", snapshot.slice(0, 300), now, current.activeRunId);
    }
    return this.require(id);
  }

  markWaitingReview(id: string, agentState: string, stateSeq: number | null, now = Date.now()): SimpleDispatchTask {
    const current = this.require(id);
    this.db.prepare(`
      UPDATE simple_dispatch_tasks
      SET status = 'waiting_review', last_agent_state = ?,
          last_state_seq = COALESCE(?, last_state_seq),
          blocked_snapshot = NULL, wake_attempts = 0, last_wake_at = NULL,
          wake_fallback_notified = 0, updated_at = ?
      WHERE id = ? AND status IN ('running', 'blocked', 'failed', 'waiting_review')
    `).run(agentState, stateSeq, now, id);
    if (current.activeRunId) {
      this.db.prepare(
        "UPDATE simple_dispatch_runs SET status = 'waiting_review' WHERE id = ? AND status IN ('running', 'blocked', 'failed', 'waiting_review')",
      ).run(current.activeRunId);
    }
    if (current.status !== "waiting_review") {
      this.recordEvent(id, "waiting_review", `Worker 进入 ${agentState}，等待主 Agent 实际验收`, now, current.activeRunId);
    }
    return this.require(id);
  }

  /** 中途传话 / 回答弹窗后回到 running；保留本轮 Run 与初始基线，仅推进 round 重置观测。 */
  markRunningForFollowup(
    id: string,
    detail: string,
    stateSeq: number | null,
    screenBaselineHash: string | null,
    now = Date.now(),
  ): SimpleDispatchTask {
    const current = this.require(id);
    this.db.prepare(`
      UPDATE simple_dispatch_tasks
      SET status = 'running', round = round + 1, seen_working = 0,
          last_state_seq = ?, last_agent_state = 'idle', screen_baseline_hash = ?,
          dispatched_at = ?, blocked_snapshot = NULL,
          wake_attempts = 0, last_wake_at = NULL, wake_fallback_notified = 0,
          last_error = NULL, updated_at = ?
      WHERE id = ?
    `).run(stateSeq, screenBaselineHash, now, now, id);
    if (current.activeRunId) {
      this.db.prepare("UPDATE simple_dispatch_runs SET status = 'running' WHERE id = ?").run(current.activeRunId);
    }
    this.recordEvent(id, "tell", detail, now, current.activeRunId);
    return this.require(id);
  }

  /**
   * 业务返工：关闭旧 Run（status='rejected'），新建独立子 Run（origin='rework'，parent_run_id 指向旧 Run），
   * 记录新一轮基线快照并刷新执行租约。
   */
  markRework(
    id: string,
    feedback: string,
    stateSeq: number | null,
    screenBaselineHash: string | null,
    now = Date.now(),
    options?: { baseline?: RunBaseline; baselineHash?: string; ownerId?: string; leaseTtlMs?: number },
  ): SimpleDispatchTask {
    const current = this.require(id);
    const newRunId = this.newRunId();
    const nextRound = current.round + 1;

    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (current.activeRunId) {
        this.db.prepare(
          "UPDATE simple_dispatch_runs SET status = 'rejected', error = ?, finished_at = ? WHERE id = ?",
        ).run(feedback.slice(0, 600), now, current.activeRunId);
      }
      this.db.prepare(`
        INSERT INTO simple_dispatch_runs (
          id, task_id, round, origin, parent_run_id,
          worker_kind, worker_name, execution_mode, pane_id, terminal_id, cwd, worktree_path, branch_name,
          status, baseline_json, baseline_hash, delivery_state, started_at
        ) VALUES (
          ?, ?, ?, 'rework', ?,
          ?, ?, ?, ?, ?, ?, ?, ?,
          'running', ?, ?, 'none', ?
        )
      `).run(
        newRunId, id, nextRound, current.activeRunId,
        current.workerKind, current.workerName, current.executionMode, current.paneId, current.terminalId,
        current.cwd, current.worktreePath, current.branchName,
        options?.baseline ? JSON.stringify(options.baseline) : null,
        options?.baselineHash ?? null,
        now,
      );
      this.db.prepare(`
        UPDATE simple_dispatch_tasks
        SET active_run_id = ?, status = 'running', round = ?, rework_count = rework_count + 1,
            seen_working = 0, last_state_seq = ?, last_agent_state = 'idle',
            screen_baseline_hash = ?, dispatched_at = ?, blocked_snapshot = NULL,
            acceptance_summary = NULL, acceptance_checks = NULL, accepted_at = NULL,
            delivery_state = 'none', delivery_receipt_json = NULL,
            wake_attempts = 0, last_wake_at = NULL, wake_fallback_notified = 0,
            last_error = NULL, updated_at = ?
        WHERE id = ?
      `).run(newRunId, nextRound, stateSeq, screenBaselineHash, now, now, id);

      const ownerId = options?.ownerId ?? `pid:${process.pid}`;
      const ttl = options?.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS;
      this.db.prepare(`
        INSERT OR REPLACE INTO simple_dispatch_leases (task_id, run_id, owner_id, lease_token, acquired_at, expires_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(id, newRunId, ownerId, randomUUID(), now, now + ttl);

      this.recordEvent(id, "rework", `新建返工 run=${newRunId}（parent=${current.activeRunId ?? "-"}）：${feedback.slice(0, 320)}`, now, newRunId, `rework:${id}:${newRunId}`);
      this.db.exec("COMMIT");
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* ignore */ }
      throw error;
    }
    return this.require(id);
  }

  markAccepted(id: string, summary: string, checks: string, deliveryState: SimpleDeliveryState, now = Date.now()): SimpleDispatchTask {
    const current = this.require(id);
    this.db.prepare(`
      UPDATE simple_dispatch_tasks
      SET status = 'done', acceptance_summary = ?, acceptance_checks = ?,
          accepted_at = ?, delivery_state = ?, last_error = NULL, updated_at = ?
      WHERE id = ?
    `).run(summary, checks, now, deliveryState, now, id);
    if (current.activeRunId) {
      this.db.prepare(`
        UPDATE simple_dispatch_runs
        SET status = 'accepted', acceptance_summary = ?, acceptance_checks = ?,
            accepted_at = ?, delivery_state = ?, finished_at = COALESCE(finished_at, ?)
        WHERE id = ?
      `).run(summary, checks, now, deliveryState, now, current.activeRunId);
    }
    this.releaseLease(id);
    this.recordEvent(id, "accepted", `${summary.slice(0, 200)} | 检查：${checks.slice(0, 200)}`, now, current.activeRunId);
    return this.require(id);
  }

  markDelivery(id: string, state: SimpleDeliveryState, receipt: unknown | null, error?: string, now = Date.now()): SimpleDispatchTask {
    const current = this.require(id);
    const receiptJson = receipt ? JSON.stringify(receipt) : null;
    this.db.prepare(`
      UPDATE simple_dispatch_tasks
      SET delivery_state = ?, delivery_receipt_json = COALESCE(?, delivery_receipt_json),
          last_error = ?, updated_at = ?
      WHERE id = ?
    `).run(state, receiptJson, error ?? null, now, id);
    if (current.activeRunId) {
      this.db.prepare(`
        UPDATE simple_dispatch_runs
        SET delivery_state = ?, delivery_receipt_json = COALESCE(?, delivery_receipt_json),
            error = COALESCE(?, error)
        WHERE id = ?
      `).run(state, receiptJson, error ?? null, current.activeRunId);
    }
    this.recordEvent(id, `delivery:${state}`, error ?? (receiptJson ? receiptJson.slice(0, 240) : state), now, current.activeRunId);
    return this.require(id);
  }

  markCancelled(id: string, reason: string, now = Date.now()): SimpleDispatchTask {
    const current = this.require(id);
    this.db.prepare(`
      UPDATE simple_dispatch_tasks
      SET status = 'cancelled', last_error = ?, updated_at = ?
      WHERE id = ?
    `).run(reason, now, id);
    if (current.activeRunId) {
      this.db.prepare(
        "UPDATE simple_dispatch_runs SET status = 'cancelled', error = ?, finished_at = COALESCE(finished_at, ?) WHERE id = ?",
      ).run(reason, now, current.activeRunId);
    }
    this.releaseLease(id);
    this.recordEvent(id, "cancelled", reason, now, current.activeRunId);
    return this.require(id);
  }

  /** 基础设施或窗格异常退出：单独记为 failed，不消耗业务返工次数。 */
  markFailed(id: string, reason: string, now = Date.now()): SimpleDispatchTask {
    const current = this.require(id);
    this.db.prepare(`
      UPDATE simple_dispatch_tasks
      SET status = 'failed', last_error = ?, updated_at = ?
      WHERE id = ?
    `).run(reason, now, id);
    if (current.activeRunId) {
      this.db.prepare(
        "UPDATE simple_dispatch_runs SET status = 'failed', error = ?, finished_at = COALESCE(finished_at, ?) WHERE id = ?",
      ).run(reason, now, current.activeRunId);
    }
    this.releaseLease(id);
    this.recordEvent(id, "failed", reason, now, current.activeRunId);
    return this.require(id);
  }

  recordWakeAttempt(id: string, now = Date.now()): SimpleDispatchTask {
    this.db.prepare(`
      UPDATE simple_dispatch_tasks
      SET wake_attempts = wake_attempts + 1, last_wake_at = ?, updated_at = ?
      WHERE id = ?
    `).run(now, now, id);
    return this.require(id);
  }

  markWakeFallbackNotified(id: string, now = Date.now()): SimpleDispatchTask {
    const current = this.require(id);
    this.db.prepare(`
      UPDATE simple_dispatch_tasks
      SET wake_fallback_notified = 1, updated_at = ?
      WHERE id = ?
    `).run(now, id);
    this.recordEvent(id, "wake_fallback", "自动唤醒未完成，已发普通提醒，用户可随时指令验收", now, current.activeRunId);
    return this.require(id);
  }
}
