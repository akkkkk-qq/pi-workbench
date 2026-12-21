import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { DeliveryNotSentError } from './delivery-contract.mjs';

/**
 * The outbox state for one failed delivery attempt. Only a failure that provably never
 * reached Telegram (`DeliveryNotSentError`) becomes `failed`, and only such a record may be
 * re-attempted on an explicit user action; every other outcome stays `unknown` and is never
 * resent, because a resend could duplicate a message that in fact arrived.
 */
export function deliveryFailureState(error: unknown): 'failed' | 'unknown' {
  return error instanceof DeliveryNotSentError ? 'failed' : 'unknown';
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

export interface GoalEvent { id: string; goalId: string; runId: string; status: string; kind: 'reconcile' | 'attention' | 'delivery'; token: string }
export class GoalEvents {
  readonly db: DatabaseSync;
  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS goal_outbox (
      id TEXT PRIMARY KEY, goal_id TEXT NOT NULL, run_id TEXT NOT NULL, goal_status TEXT NOT NULL,
      kind TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending', token TEXT, lease_until INTEGER DEFAULT 0,
      next_at INTEGER DEFAULT 0, attempts INTEGER DEFAULT 0, receipt TEXT);`);
  }
  enqueue(goalId: string, runId: string, status: string, kind: GoalEvent['kind'], revision = ''): string {
    const id = JSON.stringify([goalId, runId, kind, revision]);
    this.db.prepare('INSERT OR IGNORE INTO goal_outbox(id,goal_id,run_id,goal_status,kind) VALUES(?,?,?,?,?)').run(id, goalId, runId, status, kind);
    return id;
  }

  /**
   * Atomically reuses or claims one attention notice across the current stable identity and
   * legacy 30-minute bucket identities. This transaction is the compatibility boundary: a
   * concurrent monitor cannot insert a v2 row after another monitor found an old `sending`
   * row, and an expired physical send becomes `unknown` exactly as `claim()` requires.
   */
  claimAttention(goalId: string, runId: string, status: string, issue: string,
    legacyTags: string[] = [], now = Date.now()): GoalEvent | undefined {
    const revision = `v2:${status}:${issue}`;
    const canonicalId = JSON.stringify([goalId, runId, 'attention', revision]);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const rows = this.db.prepare(`SELECT rowid,* FROM goal_outbox
        WHERE goal_id=? AND run_id=? AND goal_status=? AND kind='attention' ORDER BY rowid`)
        .all(goalId, runId, status) as Array<Record<string, any>>;
      const related = rows.filter(row => {
        if (row.id === canonicalId) return true;
        let oldRevision = '';
        try {
          const parsed = JSON.parse(row.id) as unknown[];
          oldRevision = typeof parsed[3] === 'string' ? parsed[3] : '';
        } catch { return false; }
        if (legacyTags.some(tag => new RegExp(`^(?:exception:)?${escapeRegExp(status)}:.*:${escapeRegExp(tag)}$`, 'u').test(oldRevision))) return true;
        // `attention()` used the full changing reason in this old shape. For cancellation the
        // facts were not encoded separately, so any old convergence notice for the same
        // goal/run/status is the conservative evidence that this anomaly was already raised.
        return status === 'cancelling' && oldRevision.startsWith('convergence:cancelling:');
      });

      if (related.some(row => row.state === 'success' || row.state === 'unknown')) {
        this.db.exec('COMMIT');
        return undefined;
      }
      const sending = related.filter(row => row.state === 'sending');
      if (sending.length) {
        for (const row of sending) {
          if (Number(row.lease_until) <= now) {
            this.db.prepare("UPDATE goal_outbox SET state='unknown',lease_until=0 WHERE id=? AND state='sending'").run(row.id);
          }
        }
        this.db.exec('COMMIT');
        return undefined;
      }

      let row = related.find(item => item.state === 'pending');
      if (!row && related.length) {
        // A superseded old identity remains an audit record and is not silently resurrected.
        this.db.exec('COMMIT');
        return undefined;
      }
      if (!row) {
        this.db.prepare('INSERT OR IGNORE INTO goal_outbox(id,goal_id,run_id,goal_status,kind) VALUES(?,?,?,?,?)')
          .run(canonicalId, goalId, runId, status, 'attention');
        row = this.db.prepare('SELECT rowid,* FROM goal_outbox WHERE id=?').get(canonicalId) as Record<string, any>;
      }
      if (row.next_at > now || row.lease_until > now) {
        this.db.exec('COMMIT');
        return undefined;
      }
      const token = randomUUID();
      this.db.prepare("UPDATE goal_outbox SET state='sending',token=?,lease_until=?,attempts=attempts+1 WHERE id=? AND state='pending'")
        .run(token, now + 60000, row.id);
      // Multiple old bucket rows can be pending after an upgrade. Keep them for audit, but make
      // only the claimed representative sendable.
      for (const duplicate of related) {
        if (duplicate.id !== row.id && duplicate.state === 'pending') {
          this.db.prepare("UPDATE goal_outbox SET state='superseded' WHERE id=? AND state='pending'").run(duplicate.id);
        }
      }
      this.db.exec('COMMIT');
      return { id: row.id, goalId, runId, status, kind: 'attention', token };
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* keep the original error */ }
      throw error;
    }
  }
  claim(id: string, now = Date.now()): GoalEvent | undefined {
    // Same shape as DeliveryProtocol.#transaction: the failure path rolls back explicitly.
    // A `finally { COMMIT }` looks equivalent but is not — if COMMIT itself fails (SQLITE_BUSY
    // on commit is real in rollback-journal mode while a reader holds a shared lock), SQLite
    // leaves the transaction open. Every later BEGIN on this connection would then fail with
    // "cannot start a transaction within a transaction", and writes such as enqueue would land
    // in a transaction that is never committed: the process would stop emitting any notice, and
    // it would do so silently.
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db.prepare('SELECT * FROM goal_outbox WHERE id=?').get(id) as Record<string, any> | undefined;
      if (!row || !['pending', 'sending'].includes(row.state) || row.next_at > now || row.lease_until > now) {
        this.db.exec('COMMIT');
        return undefined;
      }
      if (row.state === 'sending' && row.kind !== 'reconcile') {
        this.db.prepare("UPDATE goal_outbox SET state='unknown',lease_until=0 WHERE id=?").run(id);
        this.db.exec('COMMIT');
        return undefined;
      }
      const token = randomUUID();
      this.db.prepare("UPDATE goal_outbox SET state='sending',token=?,lease_until=?,attempts=attempts+1 WHERE id=?").run(token, now + 60000, id);
      this.db.exec('COMMIT');
      return { id, goalId: row.goal_id, runId: row.run_id, status: row.goal_status, kind: row.kind, token };
    } catch (error) {
      // Best effort: the ROLLBACK may itself fail if the connection is already unusable, and the
      // caller must still see the original cause rather than the cleanup error.
      try { this.db.exec('ROLLBACK'); } catch { /* keep the original error */ }
      throw error;
    }
  }
  finish(event: GoalEvent, state: 'success' | 'pending' | 'unknown' | 'failed' | 'superseded', receipt: unknown, now = Date.now()): void {
    this.db.prepare("UPDATE goal_outbox SET state=?,receipt=?,lease_until=0,next_at=? WHERE id=? AND token=? AND state='sending'")
      .run(state, JSON.stringify(receipt), state === 'pending' ? now + 30000 : 0, event.id, event.token);
  }
  /**
   * 仅在进入发送前预检/页面发布阶段之前检查当前交付是否可尝试执行：
   * - 不把记录提前置为 `sending`（避免页面上传期间崩溃把未发 Telegram 的记录锁成 `unknown`）；
   * - 若已存在过期的 `sending` 租约，与 `claim()` 保持一致将其收敛为 `unknown` 并拒绝执行。
   */
  isDeliveryRunnable(id: string, now = Date.now()): boolean {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db.prepare("SELECT * FROM goal_outbox WHERE id=? AND kind='delivery'").get(id) as Record<string, any> | undefined;
      if (!row) {
        this.db.exec('COMMIT');
        return false;
      }
      if (row.state === 'sending') {
        if (Number(row.lease_until) <= now) {
          this.db.prepare("UPDATE goal_outbox SET state='unknown',lease_until=0 WHERE id=? AND state='sending'").run(id);
        }
        this.db.exec('COMMIT');
        return false;
      }
      const runnable = row.state === 'pending' && Number(row.next_at) <= now && Number(row.lease_until) <= now;
      this.db.exec('COMMIT');
      return runnable;
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* keep the original error */ }
      throw error;
    }
  }
  /**
   * 仅在尚未进入 Telegram `sending` 阶段（`state='pending'`）时持久化明确未发出的预检/发布失败，
   * 阻止后续自动重试且绝不覆盖并发进入 `sending`/`unknown`/`success` 的记录。
   */
  failPendingDelivery(id: string, receipt: unknown): boolean {
    return this.db.prepare(
      "UPDATE goal_outbox SET state='failed',receipt=?,lease_until=0,next_at=0 WHERE id=? AND kind='delivery' AND state='pending'",
    ).run(JSON.stringify(receipt), id).changes === 1;
  }
  /** 发送前发现目标已变化时，仅把仍处于 `pending` 的交付槽位标为 `superseded`。 */
  supersedePendingDelivery(id: string): boolean {
    return this.db.prepare(
      "UPDATE goal_outbox SET state='superseded',lease_until=0,next_at=0 WHERE id=? AND kind='delivery' AND state='pending'",
    ).run(id).changes === 1;
  }
  /**
   * 仅在 `DeliveryProtocol.confirmDelivery*()` 已将真实 Telegram 回执落库（目标状态为 `delivered`）后调用：
   * 若发网期间租约恰好到期并被并发探测转为 `unknown`，由于 `claim.token` 在过期时被保留且唯一属于本次发网，
   * 凭 `(id, token)` 将 `unknown` 安全收敛为 `success`，消除两套持久化状态矛盾。
   */
  finishDelivered(event: GoalEvent, receipt: unknown): boolean {
    return this.db.prepare(
      "UPDATE goal_outbox SET state='success',receipt=?,lease_until=0,next_at=0 WHERE id=? AND token=? AND kind='delivery' AND state IN ('sending','unknown')",
    ).run(JSON.stringify(receipt), event.id, event.token).changes === 1;
  }
  /**
   * Re-attempt a delivery that is *provably not sent*: a `failed` record (nothing reached
   * Telegram) may be retried on an explicit user action — that is not a blind resend. An
   * `unknown` outcome may not, because resending could duplicate a message that did arrive.
   * The single legacy exception is the exact aggregate-target rejection older code wrote into
   * `unknown`; every other `unknown` receipt stays unknown and keeps requiring a human.
   */
  retryKnownUnsentDelivery(id: string): boolean {
    const row = this.db.prepare('SELECT kind,state,receipt FROM goal_outbox WHERE id=?').get(id) as
      {kind: string; state: string; receipt: string | null} | undefined;
    if (row?.kind !== 'delivery' || !row.receipt) return false;
    if (row.state === 'failed') {
      return this.db.prepare("UPDATE goal_outbox SET state='pending',token=NULL,lease_until=0,next_at=0 WHERE id=? AND kind='delivery' AND state='failed'")
        .run(id).changes === 1;
    }
    if (row.state !== 'unknown') return false;
    let error: unknown;
    try { error = JSON.parse(row.receipt)?.error; } catch { return false; }
    if (error !== 'Error: target-unavailable: Telegram delivery aggregate target is unavailable.') return false;
    return this.db.prepare("UPDATE goal_outbox SET state='pending',token=NULL,lease_until=0,next_at=0 WHERE id=? AND kind='delivery' AND state='unknown' AND receipt=?")
      .run(id, row.receipt).changes === 1;
  }
  close(): void { this.db.close(); }
  status(goalId: string): Array<{kind: string; state: string}> {
    return this.db.prepare("SELECT kind,state FROM goal_outbox WHERE goal_id=? AND kind!='reconcile' ORDER BY rowid DESC LIMIT 5").all(goalId) as Array<{kind:string;state:string}>;
  }
  discardStale(lookup: (id: string) => { activeRunId: string | null; status: string }): void {
    const rows = this.db.prepare("SELECT * FROM goal_outbox WHERE state='pending'").all() as Array<Record<string,any>>;
    for (const row of rows) {
      let goal;
      try { goal = lookup(row.goal_id); } catch { continue; }
      if (goal.activeRunId !== row.run_id || goal.status !== row.goal_status || ['delivered','cancelled','abandoned'].includes(goal.status)) {
        this.db.prepare("UPDATE goal_outbox SET state='superseded' WHERE id=? AND state='pending'").run(row.id);
      }
    }
  }
}
