import { existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { applicationApprovedSubject, isEmailContact } from './application-approval-relay.ts';

/**
 * 外部事件账本。
 *
 * 这里只负责“收到了什么、验证没有、处理到哪一步”，不负责执行任务、不授予任何权限。
 * Webhook 正文只是外部资料；处理器只能生成通知或待审记录，不能据此启动交付目标。
 *
 * 状态机：
 *   verified   — 签名已通过，等待处理
 *   processing — 已领取租约，正在处理
 *   handled    — 处理完成并留下结果
 *   failed     — 确定性失败，不自动重试
 *   unknown    — 可能已经产生外部副作用，结果不确定；不自动重试
 *   ignored    — 人工明确忽略
 *
 * 重试只发生在没有产生外部副作用的路径：临时网络错误会回到 verified 并带退避。
 * 处理中崩溃时，只有声明可安全重试的本地处理器才允许重新领取；会产生外部副作用的
 * 处理器一律落到 unknown，等待人工核对。这条边界与交付协议的 accepted/delivered
 * 分离一致：不能把“进程还在”当成“消息没发出”。
 */
export type ExternalEventState = 'verified' | 'processing' | 'handled' | 'failed' | 'unknown' | 'ignored';

export interface ExternalEvent {
  id: string;
  source: string;
  eventType: string;
  idempotencyKey: string;
  /** 原始请求正文的 SHA-256；用于同键不同正文的冲突检测，不保存正文原文。 */
  payloadSha256: string;
  /** 脱敏后的正文；密钥类字段在入库前替换成 [redacted]。 */
  payload: unknown;
  summary: string;
  state: ExternalEventState;
  handler: string | null;
  result: unknown;
  errorClass: string | null;
  lastError: string | null;
  /** 人工忽略的原因；与原始错误分开保存，便于审计。 */
  ignoredReason: string | null;
  attempts: number;
  maxAttempts: number;
  signatureTs: number;
  receivedAt: string;
  updatedAt: string;
}

export interface ExternalEventClaim {
  event: ExternalEvent;
  token: string;
  attempt: number;
}

export interface IngestInput {
  source: string;
  eventType: string;
  idempotencyKey: string;
  /** 原始请求正文的 SHA-256，由签名入口在解析前计算。 */
  payloadSha256: string;
  payload: unknown;
  signatureTs: number;
  maxAttempts?: number;
}

export type IngestResult =
  | { kind: 'created'; event: ExternalEvent }
  | { kind: 'duplicate'; event: ExternalEvent }
  | { kind: 'conflict'; event: ExternalEvent };

export interface ApplicationRecord {
  id: string;
  eventId: string;
  source: string;
  externalId: string;
  name: string;
  contact: string;
  request: string;
  sourceUrl: string | null;
  status: 'pending_review' | 'approved' | 'rejected';
  /** 待审通知的投递状态；unknown 表示可能已发出，不能盲目重发。 */
  noticeState: 'pending' | 'success' | 'unknown';
  noticeReceipt: unknown;
  notifiedAt: string | null;
  decisionReason: string | null;
  decisionEvidence: string | null;
  decidedAt: string | null;
  decidedBy: string | null;
  /** Telegram 批准后唤醒主 Agent 起草邮件草稿的队列状态；历史记录与普通决定保持 none。 */
  relayState: 'none' | 'pending' | 'queued';
  relayEventId: string | null;
  createdAt: string;
  updatedAt: string;
}

export type ServiceAccountState = 'active' | 'rotating' | 'revoked';

export interface ServiceAccountRecord {
  id: string;
  service: string;
  label: string;
  credentialRef: string;
  state: ServiceAccountState;
  createdAt: string;
  lastRotatedAt: string | null;
  expiresAt: string | null;
  notes: string | null;
  updatedAt: string;
}

export interface ServiceAccountHealth {
  /** 只检查引用是否存在或非空；不打印、不落盘、不返回凭据值。 */
  configured: 'yes' | 'no' | 'unknown';
  expired: boolean;
  expiresInDays: number | null;
  stalled: boolean;
}

export interface ServiceAccountView extends ServiceAccountRecord {
  health: ServiceAccountHealth;
}

export interface ExternalEventCounts {
  verified: number;
  processing: number;
  handled: number;
  failed: number;
  unknown: number;
  ignored: number;
}

/** 处理器可以显式区分“可以安全重试”“确定性失败”“结果未知”。 */
export type ExternalEventErrorKind = 'retryable' | 'permanent' | 'unknown';

export class ExternalEventError extends Error {
  readonly kind: ExternalEventErrorKind;
  readonly errorClass: string;

  constructor(message: string, kind: ExternalEventErrorKind, errorClass: string) {
    super(message);
    this.name = 'ExternalEventError';
    this.kind = kind;
    this.errorClass = errorClass;
  }
}

const EVENT_STATES: ExternalEventState[] = ['verified', 'processing', 'handled', 'failed', 'unknown', 'ignored'];
const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_LEASE_MS = 60_000;
const MAX_REDACTED_JSON = 48_000;

type Row = Record<string, unknown>;

export interface ExternalEventStoreOptions {
  /** 测试可缩短租约；生产默认 60 秒。 */
  leaseMs?: number;
  now?: () => number;
}

export class ExternalEventStore {
  readonly #db: DatabaseSync;
  readonly #leaseMs: number;
  readonly #now: () => number;
  #closed = false;

  constructor(path: string, options: ExternalEventStoreOptions = {}) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.#db = new DatabaseSync(path);
    this.#leaseMs = Math.max(1_000, options.leaseMs ?? DEFAULT_LEASE_MS);
    this.#now = options.now ?? (() => Date.now());
    this.#db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS external_events (
        id TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        event_type TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        payload_sha256 TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        state TEXT NOT NULL CHECK(state IN ('verified','processing','handled','failed','unknown','ignored')),
        handler TEXT,
        result_json TEXT,
        error_class TEXT,
        last_error TEXT,
        ignored_reason TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 3,
        lease_token TEXT,
        lease_until INTEGER NOT NULL DEFAULT 0,
        next_at INTEGER NOT NULL DEFAULT 0,
        signature_ts INTEGER NOT NULL,
        received_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(source, idempotency_key)
      );
      CREATE INDEX IF NOT EXISTS external_events_state_idx ON external_events(state, next_at, received_at);
      CREATE TABLE IF NOT EXISTS external_applications (
        id TEXT PRIMARY KEY,
        event_id TEXT NOT NULL UNIQUE REFERENCES external_events(id),
        source TEXT NOT NULL,
        external_id TEXT NOT NULL,
        name TEXT NOT NULL,
        contact TEXT NOT NULL,
        request TEXT NOT NULL,
        source_url TEXT,
        status TEXT NOT NULL CHECK(status IN ('pending_review','approved','rejected')),
        notice_state TEXT NOT NULL DEFAULT 'pending' CHECK(notice_state IN ('pending','success','unknown')),
        notice_receipt TEXT,
        notice_at INTEGER,
        decision_reason TEXT,
        decision_evidence TEXT,
        decided_at INTEGER,
        decided_by TEXT,
        relay_state TEXT NOT NULL DEFAULT 'none' CHECK(relay_state IN ('none','pending','queued')),
        relay_event_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(source, external_id)
      );
      CREATE INDEX IF NOT EXISTS external_applications_status_idx ON external_applications(status, created_at);
      CREATE TABLE IF NOT EXISTS external_service_accounts (
        id TEXT PRIMARY KEY,
        service TEXT NOT NULL,
        label TEXT NOT NULL,
        credential_ref TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('active','rotating','revoked')),
        created_at INTEGER NOT NULL,
        last_rotated_at INTEGER,
        expires_at INTEGER,
        notes TEXT,
        updated_at INTEGER NOT NULL,
        UNIQUE(service, label)
      );
    `);
    this.#migrate();
  }

  /** 只补新增列，不重写历史行；已存在的事件和申请保持原值。 */
  #migrate(): void {
    const eventColumns = new Set(
      (this.#db.prepare('PRAGMA table_info(external_events)').all() as unknown as Row[]).map(row => String(row.name)),
    );
    if (!eventColumns.has('ignored_reason')) this.#db.exec('ALTER TABLE external_events ADD COLUMN ignored_reason TEXT');
    const applicationColumns = new Set(
      (this.#db.prepare('PRAGMA table_info(external_applications)').all() as unknown as Row[]).map(row => String(row.name)),
    );
    if (!applicationColumns.has('notice_state')) {
      this.#db.exec("ALTER TABLE external_applications ADD COLUMN notice_state TEXT NOT NULL DEFAULT 'pending'");
    }
    if (!applicationColumns.has('notice_receipt')) this.#db.exec('ALTER TABLE external_applications ADD COLUMN notice_receipt TEXT');
    if (!applicationColumns.has('notice_at')) this.#db.exec('ALTER TABLE external_applications ADD COLUMN notice_at INTEGER');
    // 升级前已存在的申请默认保留 none，不回填触发历史起草事件。
    if (!applicationColumns.has('relay_state')) {
      this.#db.exec("ALTER TABLE external_applications ADD COLUMN relay_state TEXT NOT NULL DEFAULT 'none'");
    }
    if (!applicationColumns.has('relay_event_id')) this.#db.exec('ALTER TABLE external_applications ADD COLUMN relay_event_id TEXT');
  }

  // ---------------------------------------------------------------- 外部事件

  /**
   * 幂等入库：同一 (source, idempotency_key) 只保留一行。
   * 同键同正文返回 duplicate；同键不同正文返回 conflict，绝不覆盖已有事件。
   */
  ingest(input: IngestInput): IngestResult {
    this.#assertOpen();
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(input.source)) throw Error('来源不合法');
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(input.eventType)) throw Error('事件类型不合法');
    if (!input.idempotencyKey || input.idempotencyKey.length > 200 || /[\u0000-\u001f\u007f]/.test(input.idempotencyKey)) {
      throw Error('幂等键不合法');
    }
    if (!/^[0-9a-f]{64}$/.test(input.payloadSha256)) throw Error('正文摘要不合法');
    if (!Number.isSafeInteger(input.signatureTs) || input.signatureTs <= 0) throw Error('签名时间戳不合法');
    const now = this.#now();
    const existing = this.#findByKey(input.source, input.idempotencyKey);
    if (existing) return this.#sameOrConflict(existing, input.payloadSha256);
    const id = randomUUID();
    const redacted = redactPayload(input.payload);
    try {
      this.#db.prepare(`
        INSERT INTO external_events(
          id, source, event_type, idempotency_key, payload_sha256, payload_json, summary,
          state, handler, result_json, error_class, last_error, ignored_reason, attempts, max_attempts,
          lease_token, lease_until, next_at, signature_ts, received_at, updated_at
        ) VALUES(?,?,?,?,?,?,'','verified',NULL,NULL,NULL,NULL,NULL,0,?,NULL,0,?,?,?,?)
      `).run(
        id, input.source, input.eventType, input.idempotencyKey, input.payloadSha256,
        redacted, Math.max(1, Math.min(10, input.maxAttempts ?? DEFAULT_MAX_ATTEMPTS)),
        now, input.signatureTs, now, now,
      );
    } catch (error) {
      // 两个请求同时插入时，唯一约束会先让其中一个失败；重新读取后按幂等规则返回。
      const raced = this.#findByKey(input.source, input.idempotencyKey);
      if (raced) return this.#sameOrConflict(raced, input.payloadSha256);
      throw error;
    }
    const created = this.getEvent(id);
    if (!created) throw Error('外部事件写入后不可读');
    return { kind: 'created', event: created };
  }

  getEvent(id: string): ExternalEvent | undefined {
    this.#assertOpen();
    const row = this.#db.prepare('SELECT * FROM external_events WHERE id=?').get(id) as Row | undefined;
    return row ? mapEvent(row, true) : undefined;
  }

  /** 列表不返回正文，避免把外部内容整批塞进模型上下文。 */
  listEvents(input: { state?: ExternalEventState; limit?: number } = {}): ExternalEvent[] {
    this.#assertOpen();
    const limit = clamp(input.limit ?? 20, 1, 50);
    const rows = input.state
      ? this.#db.prepare('SELECT * FROM external_events WHERE state=? ORDER BY received_at DESC, id DESC LIMIT ?').all(input.state, limit)
      : this.#db.prepare('SELECT * FROM external_events ORDER BY received_at DESC, id DESC LIMIT ?').all(limit);
    return (rows as unknown as Row[]).map(row => mapEvent(row, false));
  }

  counts(): ExternalEventCounts {
    this.#assertOpen();
    const rows = this.#db.prepare('SELECT state, COUNT(*) AS n FROM external_events GROUP BY state').all() as unknown as Array<{ state: ExternalEventState; n: number }>;
    const counts: ExternalEventCounts = { verified: 0, processing: 0, handled: 0, failed: 0, unknown: 0, ignored: 0 };
    for (const row of rows) if (EVENT_STATES.includes(row.state)) counts[row.state] = Number(row.n);
    return counts;
  }

  /** 领取一条 verified 事件；租约令牌保证同一事件不会被两个进程同时处理。 */
  claimNext(now = this.#now()): ExternalEventClaim | undefined {
    this.#assertOpen();
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.#db.prepare(
        "SELECT * FROM external_events WHERE state='verified' AND next_at<=? ORDER BY received_at ASC, id ASC LIMIT 1",
      ).get(now) as Row | undefined;
      if (!row) {
        this.#db.exec('COMMIT');
        return undefined;
      }
      const token = randomUUID();
      const attempt = Number(row.attempts) + 1;
      const leaseUntil = now + this.#leaseMs;
      const changed = this.#db.prepare(
        "UPDATE external_events SET state='processing', lease_token=?, lease_until=?, attempts=?, updated_at=? WHERE id=? AND state='verified'",
      ).run(token, leaseUntil, attempt, now, String(row.id)).changes;
      if (changed !== 1) {
        this.#db.exec('ROLLBACK');
        return undefined;
      }
      this.#db.exec('COMMIT');
      return {
        event: mapEvent({ ...row, state: 'processing', attempts: attempt, lease_token: token, lease_until: leaseUntil, updated_at: now }, true),
        token,
        attempt,
      };
    } catch (error) {
      try { this.#db.exec('ROLLBACK'); } catch { /* 保留原始错误 */ }
      throw error;
    }
  }

  /** 处理完成。token 不匹配说明租约已被替换，返回 false，调用方不得覆盖别人的结果。 */
  complete(id: string, token: string, outcome: {
    state: 'handled' | 'failed' | 'unknown';
    result?: unknown;
    summary?: string;
    errorClass?: string;
    lastError?: string;
  }): boolean {
    this.#assertOpen();
    const now = this.#now();
    const summary = outcome.summary === undefined ? null : truncate(outcome.summary, 500);
    const changed = this.#db.prepare(`
      UPDATE external_events
      SET state=?, result_json=?, summary=COALESCE(?, summary), error_class=?, last_error=?,
          lease_token=NULL, lease_until=0, updated_at=?
      WHERE id=? AND lease_token=? AND state='processing'
    `).run(
      outcome.state,
      outcome.result === undefined ? null : safeJson(outcome.result),
      summary,
      outcome.errorClass ?? null,
      outcome.lastError === undefined ? null : truncate(outcome.lastError, 1000),
      now, id, token,
    ).changes;
    return changed === 1;
  }

  /** 记录本次领取由哪个处理器负责；用于事后核对，不参与授权。 */
  setEventHandler(id: string, token: string, handler: string): boolean {
    this.#assertOpen();
    return this.#db.prepare(`
      UPDATE external_events SET handler=?, updated_at=?
      WHERE id=? AND lease_token=? AND state='processing'
    `).run(handler, this.#now(), id, token).changes === 1;
  }

  /** 可安全重试的错误回到 verified；退避由调用方计算。 */
  retry(id: string, token: string, input: { nextAt: number; errorClass: string; lastError: string }): boolean {
    this.#assertOpen();
    const changed = this.#db.prepare(`
      UPDATE external_events
      SET state='verified', next_at=?, error_class=?, last_error=?, lease_token=NULL, lease_until=0, updated_at=?
      WHERE id=? AND lease_token=? AND state='processing'
    `).run(input.nextAt, input.errorClass, truncate(input.lastError, 1000), this.#now(), id, token).changes;
    return changed === 1;
  }

  /**
   * 重启恢复：处理中的事件租约过期后，只有声明可安全重试的处理器才回到 verified。
   * 其余一律 unknown，因为崩溃前可能已经发出通知或完成外部副作用。
   */
  recoverExpired(retrySafe: (eventType: string, source: string) => boolean, now = this.#now()): { retried: number; unknown: number } {
    this.#assertOpen();
    const rows = this.#db.prepare(
      "SELECT * FROM external_events WHERE state='processing' AND lease_until>0 AND lease_until<=?",
    ).all(now) as unknown as Row[];
    let retried = 0;
    let unknown = 0;
    for (const row of rows) {
      const attempts = Number(row.attempts);
      const maxAttempts = Number(row.max_attempts);
      const leaseToken = row.lease_token === null || row.lease_token === undefined ? '' : String(row.lease_token);
      const safe = retrySafe(String(row.event_type), String(row.source)) && attempts < maxAttempts;
      if (safe) {
        const changed = this.#db.prepare(`
          UPDATE external_events SET state='verified', next_at=?, error_class='lease_expired',
            last_error='处理租约过期，按可安全重试重新排队', lease_token=NULL, lease_until=0, updated_at=?
          WHERE id=? AND state='processing' AND lease_token=?
        `).run(now, now, String(row.id), leaseToken).changes;
        if (changed === 1) retried += 1;
      } else {
        const changed = this.#db.prepare(`
          UPDATE external_events SET state='unknown', error_class='lease_expired',
            last_error='处理租约过期；可能已产生外部副作用，不自动重试', lease_token=NULL, lease_until=0, updated_at=?
          WHERE id=? AND state='processing' AND lease_token=?
        `).run(now, String(row.id), leaseToken).changes;
        if (changed === 1) unknown += 1;
      }
    }
    return { retried, unknown };
  }

  /** 人工忽略。只允许关闭未在处理中的事件；保留原始错误和结果。 */
  ignoreEvent(id: string, reason: string): ExternalEvent {
    this.#assertOpen();
    const changed = this.#db.prepare(`
      UPDATE external_events SET state='ignored', ignored_reason=?, updated_at=?
      WHERE id=? AND state IN ('verified','failed','unknown')
    `).run(truncate(reason, 500), this.#now(), id).changes;
    const event = this.getEvent(id);
    if (!event) throw Error('外部事件不存在');
    if (changed !== 1) throw Error(`事件当前状态为 ${event.state}，不能忽略`);
    return event;
  }

  // ---------------------------------------------------------------- 申请

  /**
   * 申请入库。外部事件只生成待审记录，不自动批准、不自动回信。
   * 同一 (source, external_id) 幂等；重复投递返回已有记录。
   */
  submitApplication(input: {
    eventId: string;
    source: string;
    externalId: string;
    name: string;
    contact: string;
    request: string;
    sourceUrl?: string | null;
  }): { application: ApplicationRecord; created: boolean } {
    this.#assertOpen();
    const now = this.#now();
    const eventId = assertText(input.eventId, 'eventId', 200);
    const source = assertText(input.source, 'source', 64);
    const externalId = assertText(input.externalId, 'externalId', 200);
    const name = assertText(input.name, '申请人', 200);
    const contact = assertText(input.contact, '联系方式', 300);
    const request = assertText(input.request, '申请事项', 4000);
    const sourceUrl = input.sourceUrl ? assertHttpsUrl(input.sourceUrl) : null;
    const id = randomUUID();
    const inserted = this.#db.prepare(`
      INSERT OR IGNORE INTO external_applications(
        id, event_id, source, external_id, name, contact, request, source_url,
        status, created_at, updated_at
      ) VALUES(?,?,?,?,?,?,?,?, 'pending_review', ?, ?)
    `).run(id, eventId, source, externalId, name, contact, request, sourceUrl, now, now).changes;
    if (inserted !== 1) {
      // event_id 也有唯一约束；同一事件重复投递时按事件返回已有记录，避免误报“不可读”。
      const byEvent = this.#db.prepare('SELECT * FROM external_applications WHERE event_id=?').get(eventId) as Row | undefined;
      if (byEvent) return { application: mapApplication(byEvent), created: false };
    }
    const row = this.#db.prepare('SELECT * FROM external_applications WHERE source=? AND external_id=?').get(source, externalId) as Row | undefined;
    if (!row) throw Error('申请写入后不可读');
    return { application: mapApplication(row), created: inserted === 1 };
  }

  /**
   * 发送待审通知前先把 pending 改成 unknown。
   * 这样进程在发送途中崩溃时只会留下“结果未知”，不会在重启后把同一条申请再通知一遍。
   */
  beginApplicationNotice(id: string): boolean {
    this.#assertOpen();
    return this.#db.prepare(`
      UPDATE external_applications SET notice_state='unknown', updated_at=?
      WHERE id=? AND notice_state='pending'
    `).run(this.#now(), id).changes === 1;
  }

  markApplicationNotified(id: string, receipt: unknown): void {
    this.#assertOpen();
    const now = this.#now();
    const changed = this.#db.prepare(`
      UPDATE external_applications SET notice_state='success', notice_receipt=?, notice_at=?, updated_at=?
      WHERE id=? AND notice_state='unknown'
    `).run(safeJson(receipt), now, now, id).changes;
    if (changed === 1) return;
    const application = this.getApplication(id);
    if (!application) throw Error('申请不存在');
    if (application.noticeState === 'success') return;
    throw Error(`待审通知状态为 ${application.noticeState}，不能标记为成功`);
  }

  applicationForEvent(eventId: string): ApplicationRecord | undefined {
    this.#assertOpen();
    const row = this.#db.prepare('SELECT * FROM external_applications WHERE event_id=?').get(eventId) as Row | undefined;
    return row ? mapApplication(row) : undefined;
  }

  getApplication(id: string): ApplicationRecord | undefined {
    this.#assertOpen();
    const row = this.#db.prepare('SELECT * FROM external_applications WHERE id=?').get(id) as Row | undefined;
    return row ? mapApplication(row) : undefined;
  }

  listApplications(input: { status?: ApplicationRecord['status']; limit?: number } = {}): ApplicationRecord[] {
    this.#assertOpen();
    const limit = clamp(input.limit ?? 20, 1, 50);
    const rows = input.status
      ? this.#db.prepare('SELECT * FROM external_applications WHERE status=? ORDER BY created_at DESC LIMIT ?').all(input.status, limit)
      : this.#db.prepare('SELECT * FROM external_applications ORDER BY created_at DESC LIMIT ?').all(limit);
    return (rows as unknown as Row[]).map(mapApplication);
  }

  countApplications(status?: ApplicationRecord['status']): number {
    this.#assertOpen();
    const row = (status
      ? this.#db.prepare('SELECT COUNT(*) AS n FROM external_applications WHERE status=?').get(status)
      : this.#db.prepare('SELECT COUNT(*) AS n FROM external_applications').get()) as Row | undefined;
    return Number(row?.n ?? 0);
  }

  /**
   * 记录用户决定。只写本地账本，不发送邮件、不调用外部服务。
   * evidence 必须是用户原话或准确摘要；没有明确决定时调用方不应调用此方法。
   */
  decideApplication(id: string, decision: 'approved' | 'rejected', input: {
    evidence: string;
    reason?: string | null;
    decidedBy: string;
    /** 仅在绕过模型的 Telegram 命令批准时开启，同事务登记待唤醒起草状态。 */
    queueApprovalRelay?: boolean;
  }): ApplicationRecord {
    this.#assertOpen();
    if (decision !== 'approved' && decision !== 'rejected') throw Error('决定必须是 approved 或 rejected');
    const evidence = assertText(input.evidence, '决定依据', 2000);
    const reason = input.reason ? truncate(input.reason, 500) : null;
    const decidedBy = assertText(input.decidedBy, '决定来源', 100);
    const current = this.getApplication(id);
    if (!current) throw Error('申请不存在');
    const relayState = decision === 'approved' && input.queueApprovalRelay === true && isEmailContact(current.contact)
      ? 'pending'
      : 'none';
    const now = this.#now();
    const changed = this.#db.prepare(`
      UPDATE external_applications
      SET status=?, decision_reason=?, decision_evidence=?, decided_at=?, decided_by=?, relay_state=?, updated_at=?
      WHERE id=? AND status='pending_review'
    `).run(decision, reason, evidence, now, decidedBy, relayState, now, id).changes;
    const application = this.getApplication(id);
    if (!application) throw Error('申请不存在');
    if (changed !== 1) throw Error(`申请当前状态为 ${application.status}，不能重复决定`);
    return application;
  }

  /**
   * 将已登记为 pending 的批准事件推入持久 Relay。
   * 决定写入后若在入队前崩溃，下次会话启动再次调用即可按同一决定时间幂等补入。
   */
  flushApprovalRelays(enqueue: (draft: { kind: 'result'; subject: string; revision: string }) => string): number {
    this.#assertOpen();
    const rows = this.#db.prepare(`
      SELECT * FROM external_applications
      WHERE status='approved' AND relay_state='pending' AND decided_at IS NOT NULL
      ORDER BY decided_at ASC, id ASC
    `).all() as unknown as Row[];
    let queued = 0;
    for (const row of rows) {
      const record = mapApplication(row);
      if (!record.decidedAt || !isEmailContact(record.contact)) continue;
      const eventId = enqueue({
        kind: 'result',
        subject: applicationApprovedSubject(record.id),
        revision: record.decidedAt,
      });
      const changed = this.#db.prepare(`
        UPDATE external_applications
        SET relay_state='queued', relay_event_id=?, updated_at=?
        WHERE id=? AND relay_state='pending'
      `).run(eventId, this.#now(), record.id).changes;
      if (changed === 1) queued++;
    }
    return queued;
  }

  // ---------------------------------------------------------------- 服务账号

  /**
   * 只登记凭据“在哪里”，不保存凭据值。
   * credential_ref 支持 env:NAME、file:ABS_PATH、dpapi:ABS_PATH、none。
   */
  registerServiceAccount(input: {
    service: string;
    label: string;
    credentialRef: string;
    expiresAt?: string | null;
    notes?: string | null;
  }): ServiceAccountView {
    this.#assertOpen();
    const service = assertText(input.service, '服务名', 64);
    if (!/^[a-z0-9._-]+$/i.test(service)) throw Error('服务名只能包含字母、数字、点、下划线和短横线');
    const label = assertText(input.label, '标签', 100);
    const credentialRef = assertCredentialRef(input.credentialRef);
    const expiresAt = input.expiresAt ? assertIso(input.expiresAt, '过期时间') : null;
    const notes = input.notes ? assertNoSecretMaterial(input.notes, '备注', 500) : null;
    const now = this.#now();
    const id = randomUUID();
    this.#db.prepare(`
      INSERT INTO external_service_accounts(id, service, label, credential_ref, state, created_at, last_rotated_at, expires_at, notes, updated_at)
      VALUES(?,?,?,?, 'active', ?, NULL, ?, ?, ?)
      ON CONFLICT(service, label) DO UPDATE SET
        credential_ref=excluded.credential_ref,
        expires_at=excluded.expires_at,
        notes=excluded.notes,
        updated_at=excluded.updated_at
    `).run(id, service, label, credentialRef, now, expiresAt, notes, now);
    const row = this.#db.prepare('SELECT * FROM external_service_accounts WHERE service=? AND label=?').get(service, label) as Row | undefined;
    if (!row) throw Error('服务账号写入后不可读');
    return withHealth(mapServiceAccount(row), now);
  }

  listServiceAccounts(): ServiceAccountView[] {
    this.#assertOpen();
    const now = this.#now();
    const rows = this.#db.prepare('SELECT * FROM external_service_accounts ORDER BY service ASC, label ASC').all() as unknown as Row[];
    return rows.map(row => withHealth(mapServiceAccount(row), now));
  }

  getServiceAccount(id: string): ServiceAccountView | undefined {
    this.#assertOpen();
    const row = this.#db.prepare('SELECT * FROM external_service_accounts WHERE id=?').get(id) as Row | undefined;
    return row ? withHealth(mapServiceAccount(row), this.#now()) : undefined;
  }

  rotateServiceAccount(id: string, rotatedAt?: string): ServiceAccountView {
    this.#assertOpen();
    const at = rotatedAt ? assertIso(rotatedAt, '轮换时间') : this.#now();
    const changed = this.#db.prepare(`
      UPDATE external_service_accounts SET state='active', last_rotated_at=?, updated_at=?
      WHERE id=? AND state!='revoked'
    `).run(at, this.#now(), id).changes;
    const view = this.getServiceAccount(id);
    if (!view) throw Error('服务账号不存在');
    if (changed !== 1) throw Error('已撤销的服务账号不能通过轮换重新启用');
    return view;
  }

  revokeServiceAccount(id: string, reason?: string | null): ServiceAccountView {
    this.#assertOpen();
    const note = reason ? assertNoSecretMaterial(reason, '撤销原因', 500) : null;
    const changed = this.#db.prepare(`
      UPDATE external_service_accounts
      SET state='revoked', notes=COALESCE(?, notes), updated_at=?
      WHERE id=?
    `).run(note, this.#now(), id).changes;
    const view = this.getServiceAccount(id);
    if (!view) throw Error('服务账号不存在');
    if (changed !== 1) throw Error('服务账号撤销失败');
    return view;
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#db.close();
  }

  #findByKey(source: string, key: string): Row | undefined {
    return this.#db.prepare('SELECT * FROM external_events WHERE source=? AND idempotency_key=?').get(source, key) as Row | undefined;
  }

  #sameOrConflict(row: Row, payloadSha256: string): IngestResult {
    // 同键不同正文属于冲突，不能覆盖原事件，也不能让后来者悄悄改变处理目标。
    return String(row.payload_sha256) === payloadSha256
      ? { kind: 'duplicate', event: mapEvent(row, true) }
      : { kind: 'conflict', event: mapEvent(row, true) };
  }

  #assertOpen(): void {
    if (this.#closed) throw Error('外部事件库已关闭');
  }
}

// ------------------------------------------------------------------ 映射与校验

function mapEvent(row: Row, includePayload: boolean): ExternalEvent {
  return {
    id: String(row.id),
    source: String(row.source),
    eventType: String(row.event_type),
    idempotencyKey: String(row.idempotency_key),
    payloadSha256: String(row.payload_sha256),
    payload: includePayload ? parseJson(String(row.payload_json)) : null,
    summary: String(row.summary ?? ''),
    state: String(row.state) as ExternalEventState,
    handler: row.handler === null || row.handler === undefined ? null : String(row.handler),
    result: row.result_json === null || row.result_json === undefined ? null : parseJson(String(row.result_json)),
    errorClass: row.error_class === null || row.error_class === undefined ? null : String(row.error_class),
    lastError: row.last_error === null || row.last_error === undefined ? null : String(row.last_error),
    ignoredReason: row.ignored_reason === null || row.ignored_reason === undefined ? null : String(row.ignored_reason),
    attempts: Number(row.attempts),
    maxAttempts: Number(row.max_attempts),
    signatureTs: Number(row.signature_ts),
    receivedAt: new Date(Number(row.received_at)).toISOString(),
    updatedAt: new Date(Number(row.updated_at)).toISOString(),
  };
}

function mapApplication(row: Row): ApplicationRecord {
  return {
    id: String(row.id),
    eventId: String(row.event_id),
    source: String(row.source),
    externalId: String(row.external_id),
    name: String(row.name),
    contact: String(row.contact),
    request: String(row.request),
    sourceUrl: row.source_url === null || row.source_url === undefined ? null : String(row.source_url),
    status: String(row.status) as ApplicationRecord['status'],
    noticeState: String(row.notice_state ?? 'pending') as ApplicationRecord['noticeState'],
    noticeReceipt: row.notice_receipt === null || row.notice_receipt === undefined ? null : parseJson(String(row.notice_receipt)),
    notifiedAt: row.notice_at === null || row.notice_at === undefined ? null : new Date(Number(row.notice_at)).toISOString(),
    decisionReason: row.decision_reason === null || row.decision_reason === undefined ? null : String(row.decision_reason),
    decisionEvidence: row.decision_evidence === null || row.decision_evidence === undefined ? null : String(row.decision_evidence),
    decidedAt: row.decided_at === null || row.decided_at === undefined ? null : new Date(Number(row.decided_at)).toISOString(),
    decidedBy: row.decided_by === null || row.decided_by === undefined ? null : String(row.decided_by),
    relayState: String(row.relay_state ?? 'none') as ApplicationRecord['relayState'],
    relayEventId: row.relay_event_id === null || row.relay_event_id === undefined ? null : String(row.relay_event_id),
    createdAt: new Date(Number(row.created_at)).toISOString(),
    updatedAt: new Date(Number(row.updated_at)).toISOString(),
  };
}

function mapServiceAccount(row: Row): ServiceAccountRecord {
  return {
    id: String(row.id),
    service: String(row.service),
    label: String(row.label),
    credentialRef: String(row.credential_ref),
    state: String(row.state) as ServiceAccountState,
    createdAt: new Date(Number(row.created_at)).toISOString(),
    lastRotatedAt: row.last_rotated_at === null || row.last_rotated_at === undefined ? null : new Date(Number(row.last_rotated_at)).toISOString(),
    expiresAt: row.expires_at === null || row.expires_at === undefined ? null : new Date(Number(row.expires_at)).toISOString(),
    notes: row.notes === null || row.notes === undefined ? null : String(row.notes),
    updatedAt: new Date(Number(row.updated_at)).toISOString(),
  };
}

function withHealth(record: ServiceAccountRecord, now: number): ServiceAccountView {
  const expiresAt = record.expiresAt ? Date.parse(record.expiresAt) : null;
  const updatedAt = Date.parse(record.updatedAt);
  return {
    ...record,
    health: {
      configured: credentialConfigured(record.credentialRef),
      expired: expiresAt !== null && Number.isFinite(expiresAt) && expiresAt <= now,
      expiresInDays: expiresAt === null || !Number.isFinite(expiresAt)
        ? null
        : Math.ceil((expiresAt - now) / 86_400_000),
      stalled: record.state === 'rotating' && Number.isFinite(updatedAt) && now - updatedAt > 86_400_000,
    },
  };
}

/** 只检查引用是否存在；任何分支都不读取凭据值。 */
function credentialConfigured(ref: string): ServiceAccountHealth['configured'] {
  if (ref.startsWith('env:')) {
    const name = ref.slice(4);
    const value = process.env[name];
    return value !== undefined && value.trim() !== '' ? 'yes' : 'no';
  }
  if (ref.startsWith('file:') || ref.startsWith('dpapi:')) return existsSync(ref.slice(ref.indexOf(':') + 1)) ? 'yes' : 'no';
  return 'unknown';
}

function assertCredentialRef(value: string): string {
  const ref = assertText(value, '凭据引用', 500);
  if (ref === 'none') return ref;
  if (/^env:[A-Z_][A-Z0-9_]*$/i.test(ref)) return ref;
  if (/^(file|dpapi):(?:[A-Za-z]:[\\/]|\/)/.test(ref)) return ref;
  throw Error('凭据引用必须是 env:NAME、file:绝对路径、dpapi:绝对路径或 none；不要填写凭据值');
}

const SECRET_LIKE = /(sk-[A-Za-z0-9_-]{16,}|pk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|-----BEGIN [A-Z ]+PRIVATE KEY-----|Bearer\s+[A-Za-z0-9._-]{20,})/;

function assertNoSecretMaterial(value: string, name: string, max: number): string {
  const text = assertText(value, name, max);
  if (SECRET_LIKE.test(text)) throw Error(`${name}看起来包含凭据值；这里只能记录引用和说明`);
  return text;
}

function assertText(value: string, name: string, max: number): string {
  const text = String(value ?? '').trim();
  if (!text) throw Error(`${name}不能为空`);
  if (text.length > max) throw Error(`${name}超过 ${max} 字符`);
  return text;
}

function assertIso(value: string, name: string): number {
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) throw Error(`${name}必须是带时区的 ISO 时间`);
  return ms;
}

function assertHttpsUrl(value: string): string {
  let url: URL;
  try { url = new URL(value); } catch { throw Error('来源地址不是合法 URL'); }
  if (url.protocol !== 'https:' || url.username || url.password) throw Error('来源地址必须是无凭据的 HTTPS 地址');
  return url.href;
}

function parseJson(text: string): unknown {
  try { return JSON.parse(text); } catch { return null; }
}

function safeJson(value: unknown): string {
  try {
    const text = JSON.stringify(value);
    return text.length > MAX_REDACTED_JSON ? JSON.stringify({ _truncated: true }) : text;
  } catch {
    return JSON.stringify({ _unserializable: true });
  }
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.floor(Number.isFinite(value) ? value : min)));
}

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

/**
 * 入库前脱敏。键名命中常见凭据字段时整体替换；字符串截断，数组和对象限制深度。
 * 这不是内容审核，PII（如联系邮箱）仍会保留，因为申请处理需要它。
 */
export function redactPayload(value: unknown, depth = 0): string {
  const redacted = redactValue(value, depth);
  const text = safeJson(redacted);
  return text.length > MAX_REDACTED_JSON ? JSON.stringify({ _truncated: true }) : text;
}

const SECRET_KEY = /(pass(word)?|secret|token|authorization|cookie|api[-_]?key|private[-_]?key|credential|card|cvv|ssn)/i;

function redactValue(value: unknown, depth: number): unknown {
  if (depth > 6) return '[truncated]';
  if (typeof value === 'string') return value.length > 4000 ? `${value.slice(0, 4000)}…` : value;
  if (Array.isArray(value)) return value.slice(0, 50).map(item => redactValue(item, depth + 1));
  if (value && typeof value === 'object') {
    // 用 Object.fromEntries 而不是逐键赋值，避免 "__proto__" 键触发原型 setter。
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, item]) => [
      key,
      SECRET_KEY.test(key) ? '[redacted]' : redactValue(item, depth + 1),
    ]));
  }
  return value;
}
