/**
 * Durable relay inbox: the one path by which a background result becomes a main-Pi turn.
 *
 * The Telegram delivery outbox in `goal-events.ts` answers a different question — "did this
 * *notice* physically leave for Telegram?" — and its terminal states (`success`/`unknown`)
 * are about a physical send. Reusing those states here would erase the distinction between
 * "the main Pi was woken" and "the main Pi actually dealt with it", which is exactly the
 * distinction the coordinator loop is built on. So this is a separate table with its own
 * state model:
 *
 *   pending     — raised by a background outcome, waiting for a main-Pi claim
 *   enqueued    — claimed and injected into the main session (a lease-holding owner)
 *   consumed    — the session provably recorded the injection
 *   handled     — a durable disposition exists (action / verification / question / terminal)
 *   expired     — the subject moved on (run replaced, task cancelled) before it was dealt with
 *   needs_attention — uncertainty a human must resolve (no silent retry from here)
 *
 * A formal goal event that was consumed but never disposed of is re-injected once before it is
 * parked: the same row, marked by `recovery_count`, so the renderer can ask the main Agent to
 * reconcile finished steps and only finish the rest. Re-injection itself performs no action.
 *
 * Nothing here grants execution. A claim is a lease with a token and an owner generation, and
 * every later transition is fenced by that token, so a stale claimer cannot finish work that a
 * newer generation has taken over. The inbox itself never talks to Pi or Telegram; the relay
 * that does is a separate module.
 */
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import type { ChannelOrigin, RelayChannelId } from "./internal-control.ts";

export type RelayKind = "result" | "reconcile" | "attention";
export type RelayState = "pending" | "enqueued" | "consumed" | "handled" | "expired" | "needs_attention";

/**
 * How an event was dealt with. Every one of these is a durable, independently recoverable
 * outcome — deliberately there is no "acknowledged" or "will handle later" member, because
 * neither is a disposition and neither may end an event.
 */
export type RelayDispositionKind = "action" | "verified" | "question" | "terminal";

export interface RelayEvent {
  readonly id: string;
  readonly kind: RelayKind;
  readonly subject: string;
  readonly runId: string;
  readonly revision: string;
  readonly state: RelayState;
  readonly attempts: number;
  /** 已按“结果接续”重注入的次数；渲染据此区分首次注入与对账后的补做。 */
  readonly recoveryCount: number;
  /** 事件发起渠道；RelayInbox 读出时恒有值（老库及缺省均回退 'telegram'），类型保持可选以兼容既有测试夹具。 */
  readonly originChannel?: RelayChannelId;
  /** 事件来源渠道的路由目标（如飞书 chatId/rootMessageId/threadId）。 */
  readonly originTarget?: ChannelOrigin["target"];
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface RelayDraft {
  readonly kind: RelayKind;
  readonly subject: string;
  readonly runId?: string;
  /** Partitions one subject's events: two outcomes for the same run are two events. */
  readonly revision?: string;
  /** 发起渠道；缺省回退 'telegram' 以保持与既有调用方 100% 兼容。 */
  readonly originChannel?: RelayChannelId;
  /** 发起渠道的具体路由目标，用于内部回合绑定 ACTIVE_TURN_ORIGIN 与回源投递。 */
  readonly originTarget?: ChannelOrigin["target"];
}

export interface RelayOwner {
  readonly generation: string;
  readonly sessionId: string;
  readonly pid: number;
  readonly token?: string;
  /** 本进程授权撤销代次；正常消息追加不推进。 */
  readonly revocationEpoch?: number;
}

export interface RelayClaim {
  readonly event: RelayEvent;
  readonly token: string;
  readonly attempt: number;
}

export interface RelayDisposition {
  readonly kind: RelayDispositionKind;
  /** Required when `kind` is `action`: the registered follow-up this event produced. */
  readonly actionId?: string;
  /** Non-empty proof. A claim without evidence is not a disposition. */
  readonly evidence: string;
  readonly summary: string;
}

export interface RelayInboxOptions {
  readonly now?: () => number;
  readonly newToken?: () => string;
  readonly leaseMs?: number;
  /** How long a consumed-but-undisposed event may wait before it is parked for a human. */
  readonly handlingMs?: number;
  /** Delay before a recovered claim becomes claimable again, so recovery cannot hot-loop. */
  readonly retryBackoffMs?: number;
  readonly maxAttempts?: number;
  readonly onLog?: (message: string, error?: unknown) => void;
}

export interface RelayCounts {
  readonly pending: number;
  readonly enqueued: number;
  readonly consumed: number;
  readonly handled: number;
  readonly expired: number;
  readonly needsAttention: number;
}

const DEFAULT_LEASE_MS = 120_000;
/** How long a consumed event may stay undisposed before a human is asked about it. */
const DEFAULT_HANDLING_MS = 30 * 60_000;
const DEFAULT_MAX_ATTEMPTS = 4;
const RETRY_BACKOFF_MS = 30_000;
/**
 * 结果接续适用的事件：验收、验收后收尾、执行中断核查，以及 ego 原生交还后的接回。
 * 它们的目标语义都是“沿原任务继续”，重注入本身不执行任何动作，渲染会要求先对账、
 * 只补未完成部分。邮件、Telegram 发送等普通事件可能带不可回滚的对外动作，仍直接
 * 停放等人工。
 */
const FORMAL_SUBJECTS = /^(?:goal-(?:review|closeout|recovery)|ego-return):/;

/**
 * A registered follow-up action. The registry is what makes a re-generated model plan
 * idempotent: recovery looks the action up by (event, kind) and reuses it instead of creating a
 * second delegation for the same event.
 */
export interface RelayAction {
  readonly payload?: unknown;
  readonly actionId: string;
  readonly eventId: string;
  readonly kind: string;
  /** `registered` until the follow-up actually completes; recovery drives this transition. */
  readonly state: string;
  readonly evidence: string | null;
  readonly createdAt: number;
}

export class RelayInbox {
  readonly #db: DatabaseSync;
  readonly #now: () => number;
  readonly #newToken: () => string;
  readonly #leaseMs: number;
  readonly #handlingMs: number;
  readonly #retryBackoffMs: number;
  readonly #maxAttempts: number;
  readonly #onLog: (message: string, error?: unknown) => void;

  constructor(path: string, options: RelayInboxOptions = {}) {
    this.#db = new DatabaseSync(path);
    this.#now = options.now ?? (() => Date.now());
    this.#newToken = options.newToken ?? (() => randomUUID());
    this.#leaseMs = Math.max(1_000, options.leaseMs ?? DEFAULT_LEASE_MS);
    this.#handlingMs = Math.max(1_000, options.handlingMs ?? DEFAULT_HANDLING_MS);
    this.#retryBackoffMs = Math.max(0, options.retryBackoffMs ?? RETRY_BACKOFF_MS);
    this.#maxAttempts = Math.max(1, options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS);
    this.#onLog = options.onLog ?? (() => {});
    this.#db.exec("PRAGMA busy_timeout = 5000; CREATE TABLE IF NOT EXISTS relay_inbox (" +
      "id TEXT PRIMARY KEY, kind TEXT NOT NULL, subject TEXT NOT NULL, run_id TEXT NOT NULL DEFAULT ''," +
      "revision TEXT NOT NULL DEFAULT '', state TEXT NOT NULL DEFAULT 'pending', token TEXT," +
      "lease_until INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL DEFAULT 0, generation TEXT," +
      "owner_json TEXT, attempts INTEGER NOT NULL DEFAULT 0, recovery_count INTEGER NOT NULL DEFAULT 0," +
      "origin_channel TEXT NOT NULL DEFAULT 'telegram', origin_target_json TEXT," +
      "consumed_json TEXT, disposition_json TEXT," +
      "attention TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);" +
      "CREATE INDEX IF NOT EXISTS relay_inbox_state_idx ON relay_inbox(state, next_at);" +
      "CREATE TABLE IF NOT EXISTS relay_actions (" +
      "action_id TEXT PRIMARY KEY, event_id TEXT NOT NULL, kind TEXT NOT NULL," +
      "owner_generation TEXT, payload_json TEXT NOT NULL DEFAULT '{}', state TEXT NOT NULL DEFAULT 'registered'," +
      "created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);" +
      "CREATE UNIQUE INDEX IF NOT EXISTS relay_actions_event_kind ON relay_actions(event_id, kind);");
    this.#migrateColumns();
  }

  /** 无损补齐历史库缺失列与多渠道索引，避免升级后破坏已有事件队列。 */
  #migrateColumns(): void {
    const actionColumns = this.#db.prepare("PRAGMA table_info(relay_actions)").all() as unknown as Array<{ name: string }>;
    if (!actionColumns.some((column) => column.name === "evidence")) {
      this.#db.exec("ALTER TABLE relay_actions ADD COLUMN evidence TEXT");
    }
    const inboxColumns = this.#db.prepare("PRAGMA table_info(relay_inbox)").all() as unknown as Array<{ name: string }>;
    const hasInboxColumn = (name: string) => inboxColumns.some((column) => column.name === name);
    if (!hasInboxColumn("recovery_count")) {
      this.#db.exec("ALTER TABLE relay_inbox ADD COLUMN recovery_count INTEGER NOT NULL DEFAULT 0");
    }
    if (!hasInboxColumn("origin_channel")) {
      this.#db.exec("ALTER TABLE relay_inbox ADD COLUMN origin_channel TEXT NOT NULL DEFAULT 'telegram'");
    }
    if (!hasInboxColumn("origin_target_json")) {
      this.#db.exec("ALTER TABLE relay_inbox ADD COLUMN origin_target_json TEXT");
    }
    this.#db.exec(
      "CREATE INDEX IF NOT EXISTS relay_inbox_channel_pending_idx ON relay_inbox(origin_channel, state, next_at, created_at);" +
      "CREATE INDEX IF NOT EXISTS relay_inbox_subject_state_idx ON relay_inbox(subject, state);",
    );
  }

  /**
   * Raises an event. The id is a deterministic function of the draft, so the same outcome
   * published twice converges on one row instead of waking the main Pi twice.
   */
  enqueue(draft: RelayDraft): string {
    const id = JSON.stringify([draft.kind, draft.subject, draft.runId ?? "", draft.revision ?? ""]);
    const now = this.#now();
    const originChannel = normalizeOriginChannel(draft.originChannel);
    const originTargetJson = draft.originTarget !== undefined ? JSON.stringify(draft.originTarget) : null;
    this.#db.prepare(
      "INSERT OR IGNORE INTO relay_inbox(id,kind,subject,run_id,revision,state,origin_channel,origin_target_json,created_at,updated_at) VALUES(?,?,?,?,?,'pending',?,?,?,?)",
    ).run(id, draft.kind, draft.subject, draft.runId ?? "", draft.revision ?? "", originChannel, originTargetJson, now, now);
    return id;
  }

  get(id: string): RelayEvent | undefined {
    const row = this.#db.prepare("SELECT * FROM relay_inbox WHERE id=?").get(id) as Record<string, any> | undefined;
    return row ? mapEvent(row) : undefined;
  }

  /** Oldest claimable events first: one subject's outcomes are dealt with in the order raised. */
  listPending(limit = 5): RelayEvent[] {
    return (this.#db.prepare(
      "SELECT * FROM relay_inbox WHERE state='pending' AND next_at<=? ORDER BY created_at ASC, id ASC LIMIT ?",
    ).all(this.#now(), Math.max(1, Math.min(limit, 50))) as unknown as Array<Record<string, any>>).map(mapEvent);
  }

  /**
   * 仅按 SQL 层 `origin_channel IN (...)` 选取已就绪渠道的待处理事件：
   * 离线渠道事件保持 pending 且 attempts=0，彻底避免队头阻塞与提前停放。
   */
  listPendingForChannels(channels: readonly string[], limit = 5, now?: number): RelayEvent[] {
    const unique = Array.from(new Set(channels.filter((ch): ch is string => typeof ch === "string" && ch.length > 0)));
    if (unique.length === 0) return [];
    const placeholders = unique.map(() => "?").join(",");
    const capped = Math.max(1, Math.min(limit, 50));
    return (this.#db.prepare(
      `SELECT * FROM relay_inbox WHERE origin_channel IN (${placeholders}) AND state='pending' AND next_at<=? ORDER BY created_at ASC, id ASC LIMIT ?`,
    ).all(...unique, now ?? this.#now(), capped) as unknown as Array<Record<string, any>>).map(mapEvent);
  }

  /**
   * 按 subject 直接在 SQL 层批量失效所有未终结事件，避免按 `recent(50)` 扫描在大队列中漏清旧事件。
   */
  expireBySubject(subject: string, reason: string, now?: number): number {
    const result = this.#db.prepare(
      "UPDATE relay_inbox SET state='expired',attention=?,updated_at=? WHERE subject=? AND state IN ('pending','enqueued','consumed','needs_attention')",
    ).run(reason, now ?? this.#now(), subject);
    return Number(result.changes);
  }

  recent(limit = 10): RelayEvent[] {
    return (this.#db.prepare("SELECT * FROM relay_inbox ORDER BY updated_at DESC LIMIT ?")
      .all(Math.max(1, Math.min(limit, 50))) as unknown as Array<Record<string, any>>).map(mapEvent);
  }

  counts(): RelayCounts {
    const rows = this.#db.prepare("SELECT state, COUNT(*) AS n FROM relay_inbox GROUP BY state")
      .all() as unknown as Array<{ state: RelayState; n: number }>;
    const at = (state: RelayState): number => rows.find((row) => row.state === state)?.n ?? 0;
    return {
      pending: at("pending"), enqueued: at("enqueued"), consumed: at("consumed"),
      handled: at("handled"), expired: at("expired"), needsAttention: at("needs_attention"),
    };
  }

  /**
   * Takes the lease on one event. Only `pending` is claimable, and a lease already held blocks a
   * second claimer — that is what keeps two Pi generations from injecting the same event.
   */
  claim(id: string, owner: RelayOwner): RelayClaim | undefined {
    const now = this.#now();
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.#db.prepare("SELECT * FROM relay_inbox WHERE id=?").get(id) as Record<string, any> | undefined;
      if (!row || row.state !== "pending" || row.next_at > now) {
        this.#db.exec("COMMIT");
        return undefined;
      }
      const token = this.#newToken();
      const attempt = Number(row.attempts) + 1;
      this.#db.prepare(
        "UPDATE relay_inbox SET state='enqueued',token=?,lease_until=?,generation=?,owner_json=?,attempts=?,updated_at=? WHERE id=? AND state='pending'",
      ).run(token, now + this.#leaseMs, owner.generation, JSON.stringify(owner), attempt, now, id);
      this.#db.exec("COMMIT");
      return { event: mapEvent({ ...row, state: "enqueued", attempts: attempt }), token, attempt };
    } catch (error) {
      // Same shape as the other stores here: the ROLLBACK is best effort, and the caller must
      // see the original cause rather than a cleanup error replacing it.
      try { this.#db.exec("ROLLBACK"); } catch { /* keep the original error */ }
      throw error;
    }
  }

  /**
   * Records that the injection reached the session. This is the proof the relay appends right
   * after `sendMessage`, so a crash before it leaves the event merely `enqueued` and therefore
   * recoverable — never silently "handled".
   */
  consume(id: string, token: string, evidence: unknown): boolean {
    const result = this.#db.prepare(
      "UPDATE relay_inbox SET state='consumed',consumed_json=?,updated_at=?,lease_until=? WHERE id=? AND token=? AND state='enqueued' AND lease_until>?",
    ).run(JSON.stringify(evidence), this.#now(), this.#now() + this.#handlingMs, id, token, this.#now());
    return result.changes === 1;
  }

  /**
   * Ends an event with a durable disposition. A disposition needs evidence, and an `action`
   * disposition needs the registered follow-up — this is what stops "received" or "will handle
   * later" from ever being recorded as done.
   */
  complete(id: string, disposition: RelayDisposition, owner?: RelayOwner): boolean {
    if (!disposition.evidence.trim()) throw new Error("处置必须带有证据，不能用“收到/稍后处理”结束事件");
    if (disposition.kind === "action" && !disposition.actionId) throw new Error("action 处置必须引用已登记的 actionId");
    this.#db.exec('BEGIN IMMEDIATE');
    try {
    this.assertOwner(id, owner);
    if (disposition.kind === 'action') {
      const action = this.#db.prepare('SELECT event_id,state FROM relay_actions WHERE action_id=?').get(disposition.actionId!) as {event_id: string; state: string} | undefined;
      if (!action || action.event_id !== id || action.state !== 'completed') throw Error('必须引用本事件已经完成的动作');
    }
    const result = this.#db.prepare(
      "UPDATE relay_inbox SET state='handled',disposition_json=?,updated_at=? WHERE id=? AND state='consumed'",
    ).run(JSON.stringify(disposition), this.#now(), id);
    this.#db.exec('COMMIT'); return result.changes === 1;
    } catch (error) { try { this.#db.exec('ROLLBACK'); } catch {} throw error; }
  }

  /** The caller cannot assert its own current generation: consult the durable claim. */
  assertOwner(id: string, owner?: RelayOwner): void {
    const row = this.#db.prepare('SELECT state,token,lease_until,owner_json FROM relay_inbox WHERE id=?').get(id) as Record<string, any> | undefined;
    const stored = row?.owner_json ? JSON.parse(row.owner_json) as RelayOwner : undefined;
    if (!owner?.token || !row || row.state !== 'consumed' || row.lease_until <= this.#now() ||
      row.token !== owner.token || stored?.generation !== owner.generation || stored.sessionId !== owner.sessionId || stored.pid !== owner.pid) {
      throw Error('事件不存在或领取者租约已失效，不能推进动作');
    }
  }

  /**
   * 核对持久行仍记录着同一消费凭据（token + owner 身份），但不要求事件仍为 consumed。
   * 处置工具（如 task_finish）会让事件按 subject 失效或进入 handled，凭据字段保持原值；
   * 本方法只用于已消费控制回合内维持回合授权，事件是否仍可推进仍由 assertOwner 判定。
   */
  matchesConsumedOwner(id: string, owner?: RelayOwner): boolean {
    if (!owner?.token) return false;
    const row = this.#db.prepare('SELECT token,owner_json FROM relay_inbox WHERE id=?').get(id) as
      | { token: string | null; owner_json: string | null }
      | undefined;
    if (!row?.token || row.token !== owner.token || !row.owner_json) return false;
    try {
      const stored = JSON.parse(row.owner_json) as RelayOwner;
      return stored.generation === owner.generation && stored.sessionId === owner.sessionId && stored.pid === owner.pid;
    } catch {
      return false;
    }
  }

  /**
   * Retires one event whose subject is no longer live, fenced by nothing but its current state:
   * used after a claim re-validates an event that has already moved on.
   */
  expire(id: string, reason: string): boolean {
    const result = this.#db.prepare(
      "UPDATE relay_inbox SET state='expired',attention=?,updated_at=? WHERE id=? AND state IN ('pending','enqueued','consumed')",
    ).run(reason, this.#now(), id);
    return result.changes === 1;
  }

  /**
   * Gives a claim back without consuming it. Only valid while the caller still holds the token,
   * so a replaced owner cannot release a lease it no longer has.
   */
  release(id: string, token: string): boolean {
    const result = this.#db.prepare(
      "UPDATE relay_inbox SET state='pending',token=NULL,lease_until=0,updated_at=? WHERE id=? AND token=? AND state='enqueued'",
    ).run(this.#now(), id, token);
    return result.changes === 1;
  }

  /** 异步领取复核返回后，只能注入仍由原 token 持有、未消费且未过期的同版本事件。 */
  ownsUnconsumedClaim(event:RelayEvent,token:string,owner:RelayOwner):boolean {
    const row=this.#db.prepare('SELECT * FROM relay_inbox WHERE id=?').get(event.id) as Record<string,any>|undefined;
    if(!row || row.state!=='enqueued' || row.token!==token || row.lease_until<=this.#now())return false;
    const current=mapEvent(row),stored=JSON.parse(row.owner_json) as RelayOwner;
    return current.runId===event.runId && current.revision===event.revision && current.subject===event.subject && current.kind===event.kind &&
      stored.pid===owner.pid && stored.sessionId===owner.sessionId && stored.generation===owner.generation;
  }

  /** 消息可能已入核心队列时只标记未知，不退回 pending；不得覆盖其他领取或已消费结果。 */
  injectionUnknown(id:string,token:string,reason:string):boolean {
    return this.#db.prepare("UPDATE relay_inbox SET state='needs_attention',attention=?,updated_at=? WHERE id=? AND token=? AND state='enqueued'")
      .run(`injection_unknown:${reason}`,this.#now(),id,token).changes===1;
  }

  /**
   * 提交前就被拒绝（所有权/准入未就绪）的事件退回 pending 并退避。
   * 与 `injectionUnknown` 的区别：正文从未进入会话，重试不会重复副作用。
   * 通道长期不可用时仍受 `maxAttempts` 约束，用完即停放，不能变成无限空转。
   */
  injectionDeferred(id:string,token:string,reason:string,deferMs:number):'deferred'|'parked'|'stale' {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const row=this.#db.prepare('SELECT state,token,attempts FROM relay_inbox WHERE id=?').get(id) as {state:string;token:string|null;attempts:number}|undefined;
      if(!row||row.state!=='enqueued'||row.token!==token){this.#db.exec('COMMIT');return 'stale';}
      const now=this.#now();
      if(Number(row.attempts)>=this.#maxAttempts){
        this.#db.prepare("UPDATE relay_inbox SET state='needs_attention',attention=?,token=NULL,lease_until=0,updated_at=? WHERE id=? AND token=? AND state='enqueued'")
          .run(`injection_deferred:${reason}`,now,id,token);
        this.#db.exec('COMMIT');
        return 'parked';
      }
      this.#db.prepare("UPDATE relay_inbox SET state='pending',token=NULL,lease_until=0,next_at=?,updated_at=? WHERE id=? AND token=? AND state='enqueued'")
        .run(now+Math.max(0,deferMs),now,id,token);
      this.#db.exec('COMMIT');
      return 'deferred';
    } catch (error) { try { this.#db.exec('ROLLBACK'); } catch { /* 保留原始异常 */ } throw error; }
  }

  expireClaim(id:string,token:string,reason:string):boolean {
    return this.#db.prepare("UPDATE relay_inbox SET state='expired',attention=?,updated_at=? WHERE id=? AND token=? AND state='enqueued'")
      .run(reason,this.#now(),id,token).changes===1;
  }

  /** Parks an event for a human. Never auto-retried, so uncertainty cannot become a loop. */
  needsAttention(id: string, reason: string): boolean {
    const result = this.#db.prepare(
      "UPDATE relay_inbox SET state='needs_attention',attention=?,updated_at=? WHERE id=? AND state NOT IN ('handled','expired')",
    ).run(reason, this.#now(), id);
    return result.changes === 1;
  }

  /**
   * Retires events whose subject is no longer live. Called before claiming: a run that was
   * replaced, or a task that was cancelled, must not advance on an event raised for its old
   * identity. `isValid` receives the event and answers whether it is still actionable.
   */
  expireStale(isValid: (event: RelayEvent) => boolean): number {
    const rows = this.#db.prepare("SELECT * FROM relay_inbox WHERE state IN ('pending','enqueued','consumed')")
      .all() as unknown as Array<Record<string, any>>;
    let expired = 0;
    for (const row of rows) {
      let valid: boolean;
      try { valid = isValid(mapEvent(row)); }
      catch (error) { this.#log(`relay: validity check failed for ${row.id}`, error); continue; }
      if (valid) continue;
      const result = this.#db.prepare(
        "UPDATE relay_inbox SET state='expired',attention=?,updated_at=? WHERE id=? AND state IN ('pending','enqueued','consumed')",
      ).run("主体已变更或已取消", this.#now(), row.id);
      expired += Number(result.changes);
    }
    return expired;
  }

  /** 等待系统探针时不持有事务；仅淘汰等待前仍属同一租约与状态的记录。 */
  async expireStaleAsync(isValid: (event: RelayEvent) => Promise<boolean | 'unknown'>): Promise<number> {
    const rows=this.#db.prepare("SELECT * FROM relay_inbox WHERE state IN ('pending','enqueued','consumed')").all() as Array<Record<string,any>>;
    let expired=0;
    for(const row of rows){
      let valid:boolean | 'unknown';
      try{valid=await isValid(mapEvent(row));}catch(error){this.#log(`relay: async validity check failed for ${row.id}`,error);continue;}
      // unknown 只表示这次读不到证据；保留待处理，等下一轮再核实。
      if(valid!==false)continue;
      expired+=Number(this.#db.prepare("UPDATE relay_inbox SET state='expired',attention=?,updated_at=? WHERE id=? AND state=? AND token IS ? AND updated_at=?")
        .run('主体已变更或已取消',this.#now(),row.id,row.state,row.token,row.updated_at).changes);
    }
    return expired;
  }

  /**
   * 失去租约的未消费事件有限重试；已消费但无处置的事件先按恢复语义重注入一次，
   * 仍无处置才交人工。普通事件仍直接停放，避免自动重放可能不可回滚的对外动作。
   */
  recoverExpired(): { retried: number; parked: number; recovered: number } {
    const now = this.#now();
    const rows = this.#db.prepare("SELECT * FROM relay_inbox WHERE state='enqueued' AND lease_until>0 AND lease_until<=?")
      .all(now) as unknown as Array<Record<string, any>>;
    let retried = 0; let parked = 0; let recovered = 0;
    // 同一条事件再次进入会话时必须让模型看到“恢复”语义：先核对已经做到哪一步，
    // 只补未完成部分。事件正文只做提醒，不执行动作；恢复次数用来限定只敲一次门。
    const stale = this.#db.prepare("SELECT id,subject,recovery_count FROM relay_inbox WHERE state='consumed' AND updated_at<=?")
      .all(now - this.#handlingMs) as unknown as Array<{ id: string; subject: string; recovery_count: number }>;
    for (const row of stale) {
      if (FORMAL_SUBJECTS.test(row.subject) && Number(row.recovery_count) === 0) {
        const result = this.#db.prepare(
          "UPDATE relay_inbox SET state='pending',token=NULL,lease_until=0,next_at=?,attempts=0," +
          "recovery_count=recovery_count+1,attention=NULL,updated_at=? WHERE id=? AND state='consumed'",
        ).run(now + this.#retryBackoffMs, now, row.id);
        recovered += Number(result.changes);
        continue;
      }
      const result = this.#db.prepare(
        "UPDATE relay_inbox SET state='needs_attention',attention=?,updated_at=? WHERE id=? AND state='consumed'",
      ).run(Number(row.recovery_count) > 0 ? "重注入后仍未在时限内处置" : "注入后未在时限内处置", now, row.id);
      parked += Number(result.changes);
    }
    for (const row of rows) {
      if (Number(row.attempts) >= this.#maxAttempts) {
        const result = this.#db.prepare(
          "UPDATE relay_inbox SET state='needs_attention',attention=?,token=NULL,lease_until=0,updated_at=? WHERE id=? AND state='enqueued'",
        ).run("注入后未确认消费，且重试次数已用尽", now, row.id);
        parked += Number(result.changes);
      } else {
        const result = this.#db.prepare(
          "UPDATE relay_inbox SET state='pending',token=NULL,lease_until=0,next_at=?,updated_at=? WHERE id=? AND state='enqueued'",
        ).run(now + this.#retryBackoffMs, now, row.id);
        retried += Number(result.changes);
      }
    }
    return { retried, parked, recovered };
  }

  /** Formal reviews are fenced by a separate durable review token and have no worker side
   * effect on re-injection. Ordinary delegation events retain their conservative recovery. */
  recoverGoalReview(id: string): void {
    this.#recoverFormal(id, 'goal-review:%');
  }
  /** 执行中断核查事件同样只做重新唤醒：真正的续作由协议唯一的续作意图消费。 */
  recoverRecoveryEvent(id: string): void {
    this.#recoverFormal(id, 'goal-recovery:%');
  }
  #recoverFormal(id: string, prefix: string): void {
    // 从已消费/待人工状态再次唤醒就是一次恢复：计数让渲染识别“第二次进入会话”。
    this.#db.prepare(`UPDATE relay_inbox SET state='pending',token=NULL,lease_until=0,next_at=?,
      recovery_count=recovery_count+1,updated_at=?
      WHERE id=? AND subject LIKE ? AND state IN ('consumed','needs_attention') AND lease_until<=? AND attempts<?
        AND (attention IS NULL OR attention NOT LIKE 'injection_unknown:%')`)
      .run(this.#now() + this.#retryBackoffMs, this.#now(), id, prefix, this.#now(), this.#maxAttempts);
  }
  /** 容量拒绝尚未领取验收 token，不是执行失败；原 owner 只能退回本次消费。 */
  deferGoalReviewCapacity(id:string,owner:RelayOwner):void {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      this.assertOwner(id,owner);
      if(this.actionsFor(id).length)throw Error('已有处置动作，不能退回为容量等待');
      const result=this.#db.prepare("UPDATE relay_inbox SET state='needs_attention',attention='等待执行容量',lease_until=0,attempts=MAX(0,attempts-1),updated_at=? WHERE id=? AND subject LIKE 'goal-review:%' AND state='consumed'").run(this.#now(),id);
      if(result.changes!==1)throw Error('当前验收事件不能退回容量等待');
      this.#db.exec('COMMIT');
    }catch(error){this.#db.exec('ROLLBACK');throw error;}
  }

  /** Only a code-backed formal protocol decision may retire an orphaned review event. */
  reconcileGoalReviews(subject: string, proof: (event: RelayEvent) => string | undefined): void {
    if (!subject.startsWith('goal-review:')) throw Error('仅正式验收事件可按协议对账');
    this.#reconcileFormal(subject, proof);
  }
  /** 中断核查记录本身就是处置证据；不需要模型再次声明“已处理”。 */
  reconcileRecoveryEvents(subject: string, proof: (event: RelayEvent) => string | undefined): void {
    if (!subject.startsWith('goal-recovery:')) throw Error('仅执行中断核查事件可按协议对账');
    this.#reconcileFormal(subject, proof);
  }
  #reconcileFormal(subject: string, proof: (event: RelayEvent) => string | undefined): void {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const rows = this.#db.prepare("SELECT * FROM relay_inbox WHERE subject=? AND state IN ('pending','enqueued','consumed','needs_attention')").all(subject) as Array<Record<string,any>>;
      for (const row of rows) {
        const evidence = proof(mapEvent(row));
        if (!evidence) continue;
        this.#db.prepare("UPDATE relay_inbox SET state='handled',disposition_json=?,updated_at=? WHERE id=?")
          .run(JSON.stringify({kind:'terminal',evidence,summary:'已有持久核查处置记录，恢复事件结束；业务状态由目标协议决定'}),this.#now(),String(row.id));
      }
      this.#db.exec('COMMIT');
    } catch(error) {this.#db.exec('ROLLBACK');throw error;}
  }

  /**
   * Registers the follow-up action an event produced. Runs in one transaction that re-checks the
   * live state, so a stale claimer cannot register a new delegation/acceptance/delivery after its
   * lease was replaced, and a cancelled subject cannot receive one at all. If an action already
   * exists for (event, kind) it is returned unchanged — recovery never creates a duplicate.
   */
  registerAction(input: {
    readonly eventId: string;
    readonly kind: string;
    readonly owner: RelayOwner;
    readonly payload?: unknown;
    /** The currently valid owner generation. A mismatch means the caller's lease was replaced. */
    readonly currentGeneration: string;
    /** Whether the subject is cancelled/terminal: a cancelled task takes no new action. */
    readonly cancelled?: boolean;
  }): RelayAction {
    const now = this.#now();
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      this.assertOwner(input.eventId, input.owner);
      const existing = this.#db.prepare(
        "SELECT * FROM relay_actions WHERE event_id=? AND kind=?",
      ).get(input.eventId, input.kind) as Record<string, any> | undefined;
      if (existing) {
        if (JSON.stringify(JSON.parse(existing.payload_json)) !== JSON.stringify(input.payload ?? {})) throw Error('同一动作的参数发生冲突');
        this.#db.exec("COMMIT");
        return mapAction(existing);
      }
      if (input.cancelled) throw new Error("任务已取消，不能登记新的后续动作");
      if (input.owner.generation !== input.currentGeneration) {
        throw new Error("领取者租约已被替换，不能登记新的后续动作");
      }
      const row = this.#db.prepare("SELECT state,generation FROM relay_inbox WHERE id=?").get(input.eventId) as
        | { state: RelayState; generation: string | null }
        | undefined;
      if (!row) throw new Error(`事件 ${input.eventId} 不存在`);
      if (row.state === "expired" || row.state === "handled") throw new Error(`事件 ${input.eventId} 已${row.state === "expired" ? "过期" : "处理完成"}`);
      if (row.generation !== input.owner.generation) throw new Error("事件不属于当前领取者，不能登记后续动作");
      const actionId = JSON.stringify([input.eventId, input.kind]);
      this.#db.prepare(
        "INSERT INTO relay_actions(action_id,event_id,kind,owner_generation,payload_json,state,created_at,updated_at) VALUES(?,?,?,?,?,'registered',?,?)",
      ).run(actionId, input.eventId, input.kind, input.owner.generation, JSON.stringify(input.payload ?? {}), now, now);
      this.#db.exec("COMMIT");
      return { actionId, eventId: input.eventId, kind: input.kind, state: "registered", evidence: null, createdAt: now };
    } catch (error) {
      try { this.#db.exec("ROLLBACK"); } catch { /* keep the original error */ }
      throw error;
    }
  }

  /** Recovery entry point: the action this event already produced, if any. */
  findAction(eventId: string, kind: string): RelayAction | undefined {
    const row = this.#db.prepare("SELECT * FROM relay_actions WHERE event_id=? AND kind=?")
      .get(eventId, kind) as Record<string, any> | undefined;
    return row ? mapAction(row) : undefined;
  }

  getAction(actionId: string): RelayAction | undefined {
    const row = this.#db.prepare('SELECT * FROM relay_actions WHERE action_id=?').get(actionId) as Record<string, any> | undefined;
    return row ? mapAction(row) : undefined;
  }

  registeredActions(): RelayAction[] {
    return (this.#db.prepare("SELECT * FROM relay_actions WHERE state='registered'").all() as Array<Record<string, any>>).map(mapAction);
  }

  /** Only a bounded local executor calls this; model text cannot attest side effects. */
  executeLocalAction(actionId: string, execute: (action: RelayAction, event: RelayEvent) => string): RelayAction {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.#db.prepare('SELECT * FROM relay_actions WHERE action_id=?').get(actionId) as Record<string, any> | undefined;
      if (!row) throw Error('动作不存在');
      const event = this.get(String(row.event_id));
      if (!event || event.state === 'expired') throw Error('动作所属事件已经失效');
      if (row.state !== 'completed') {
        const evidence = execute(mapAction(row), event);
        if (!evidence.trim()) throw Error('执行器未返回凭据');
        this.#db.prepare("UPDATE relay_actions SET state='completed',evidence=?,updated_at=? WHERE action_id=? AND state='registered'")
          .run(evidence, this.#now(), actionId);
      }
      const action = this.getAction(actionId)!;
      this.#db.exec('COMMIT'); return action;
    } catch (error) { try { this.#db.exec('ROLLBACK'); } catch {} throw error; }
  }

  /** Every action for one event, so a recovered session can see what is still outstanding. */
  actionsFor(eventId: string): RelayAction[] {
    return (this.#db.prepare("SELECT * FROM relay_actions WHERE event_id=? ORDER BY created_at")
      .all(eventId) as unknown as Array<Record<string, any>>).map(mapAction);
  }

  /**
   * Advances a registered action to completed. Registration alone is not progress — an action
   * that never completes is exactly the "registered then crashed" case, so this is the transition
   * recovery (or the live session) must be able to drive, and it is fenced by the owner
   * generation so a replaced lease holder cannot claim the completion.
   */
  completeAction(input: {
    readonly actionId: string;
    readonly evidence: string;
    readonly owner: RelayOwner;
    readonly currentGeneration: string;
  }): RelayAction {
    if (!input.evidence.trim()) throw new Error("动作完成必须有证据");
    if (input.owner.generation !== input.currentGeneration) throw new Error("领取者租约已被替换，不能完成该动作");
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.#db.prepare("SELECT * FROM relay_actions WHERE action_id=?").get(input.actionId) as
        | Record<string, any>
        | undefined;
      if (!row) throw new Error(`动作 ${input.actionId} 不存在`);
      this.assertOwner(String(row.event_id), input.owner);
      // Idempotent: completing an already-completed action is a no-op, not an error.
      if (row.state === "completed") { this.#db.exec("COMMIT"); return mapAction(row); }
      // Authorization is "the caller holds the live generation" (checked above), NOT "the caller
      // is the generation that registered it": the registering session may have died, and a
      // registered action that a restart cannot complete is exactly the failure this guards.
      // `owner_generation` is kept as provenance of who registered it.
      this.#db.prepare("UPDATE relay_actions SET state='completed',evidence=?,updated_at=? WHERE action_id=? AND state='registered'")
        .run(input.evidence, this.#now(), input.actionId);
      const updated = this.#db.prepare("SELECT * FROM relay_actions WHERE action_id=?").get(input.actionId) as Record<string, any>;
      this.#db.exec("COMMIT");
      return mapAction(updated);
    } catch (error) {
      try { this.#db.exec("ROLLBACK"); } catch { /* keep the original error */ }
      throw error;
    }
  }

  close(): void { this.#db.close(); }

  #log(message: string, error?: unknown): void {
    try { this.#onLog(message, error); } catch { /* logging is never a failure path */ }
  }
}

function normalizeOriginChannel(value: unknown): RelayChannelId {
  return value === "feishu" || value === "local" || value === "telegram" ? value : "telegram";
}

function parseOriginTarget(raw: unknown): ChannelOrigin["target"] | undefined {
  if (typeof raw !== "string" || !raw) return undefined;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as ChannelOrigin["target"]
      : undefined;
  } catch {
    return undefined;
  }
}

function mapEvent(row: Record<string, any>): RelayEvent {
  const originTarget = parseOriginTarget(row.origin_target_json);
  return {
    id: String(row.id), kind: row.kind as RelayKind, subject: String(row.subject),
    runId: String(row.run_id ?? ""), revision: String(row.revision ?? ""),
    state: row.state as RelayState, attempts: Number(row.attempts ?? 0),
    recoveryCount: Number(row.recovery_count ?? 0),
    originChannel: normalizeOriginChannel(row.origin_channel),
    ...(originTarget !== undefined ? { originTarget } : {}),
    createdAt: Number(row.created_at), updatedAt: Number(row.updated_at),
  };
}

function mapAction(row: Record<string, any>): RelayAction {
  return {
    actionId: String(row.action_id), eventId: String(row.event_id), kind: String(row.kind),
    state: String(row.state), evidence: row.evidence ?? null, createdAt: Number(row.created_at), payload: JSON.parse(row.payload_json ?? '{}'),
  };
}
