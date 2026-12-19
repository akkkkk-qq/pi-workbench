import { request } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import type { RecordPagePublication } from './page-publication.ts';
import { WEBHOOK_HEADERS, WORKBENCH_PUBLICATION_SOURCE, signWebhookPayload } from './webhook-signature.ts';

type Loopback = { host: '127.0.0.1' | '::1'; port: number };
type Submission = { eventId: string; status: 200 | 202 } | { code: string; retryMs?: number };
interface Report { publication_id: string; body: string; attempts: number }

const REQUEST_TIMEOUT_MS = 4_000;
const CLAIM_WINDOW_MS = 10_000;
const MAX_REPLY_BYTES = 2_048;

/** 与首份公开页面核验证据同事务登记。正文与幂等键以后不再重算。 */
export const recordPagePublication: RecordPagePublication = (db, publication, title) => {
  const body = JSON.stringify({
    title: title.trim().slice(0, 300) || '已核验报告页面', url: publication.url,
    publicationId: publication.id, verificationId: publication.verification_id,
    sha256: publication.sha256, size: publication.size,
  });
  db.prepare(`INSERT INTO page_publication_webhooks(publication_id, body) VALUES(?, ?)
    ON CONFLICT(publication_id) DO NOTHING`).run(publication.id, body);
};

/** 只连接本进程监听的回环端口，不读取代理设置、不跟随重定向。 */
export async function postPagePublication(target: Loopback, secret: string, timestamp: number, key: string, body: string): Promise<Submission> {
  if (target.host !== '127.0.0.1' && target.host !== '::1') throw Error('页面事件只能发往回环地址');
  const source = WORKBENCH_PUBLICATION_SOURCE, eventType = 'content.published';
  const signature = signWebhookPayload({ secret, timestamp, source, eventType, idempotencyKey: key, body });
  const reply = await new Promise<{ status: number; text: string }>((resolve, reject) => {
    const req = request({
      hostname: target.host, port: target.port, path: '/webhook', method: 'POST', agent: false,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: {
        'content-type': 'application/json', 'content-length': Buffer.byteLength(body),
        [WEBHOOK_HEADERS.timestamp]: String(timestamp), [WEBHOOK_HEADERS.source]: source,
        [WEBHOOK_HEADERS.event]: eventType, [WEBHOOK_HEADERS.idempotency]: key,
        [WEBHOOK_HEADERS.signature]: signature,
      },
    }, res => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('error', reject);
      res.on('aborted', () => reject(Error('Webhook 回执中断')));
      res.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size <= MAX_REPLY_BYTES) chunks.push(chunk);
        else { reject(Error('Webhook 回执过大')); res.destroy(); }
      });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(body);
  });
  const { status } = reply;
  if (status === 200 || status === 202) {
    const receipt = JSON.parse(reply.text) as { id?: unknown; status?: unknown } | null;
    if (typeof receipt?.id !== 'string' || !/^[0-9a-f-]{36}$/i.test(receipt.id) ||
        receipt.status !== (status === 202 ? 'accepted' : 'duplicate')) throw Error('Webhook 缺少可核对的入库回执');
    return { eventId: receipt.id, status };
  }
  const code = `http_${status}`;
  if (status === 429) return { code, retryMs: 60_000 };
  if (status === 408 || status >= 500) return { code, retryMs: 0 };
  return { code };
}

interface PagePublicationWebhookOptions {
  secret: string;
  logger?: (line: string) => void;
  now?: () => number;
  post?: typeof postPagePublication;
}

export class PagePublicationWebhook {
  readonly #db: DatabaseSync;
  readonly #now: () => number;
  readonly #post: typeof postPagePublication;
  readonly #options: PagePublicationWebhookOptions;
  #timer?: NodeJS.Timeout;
  #job?: Promise<void>;

  constructor(path: string, options: PagePublicationWebhookOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
    this.#post = options.post ?? postPagePublication;
    this.#db = new DatabaseSync(path);
    try {
      this.#db.exec(`PRAGMA busy_timeout=5000;
        CREATE TABLE IF NOT EXISTS page_publication_webhooks (
          publication_id TEXT PRIMARY KEY,
          body TEXT NOT NULL,
          state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','submitted','blocked')),
          attempts INTEGER NOT NULL DEFAULT 0,
          next_at INTEGER NOT NULL DEFAULT 0,
          event_id TEXT,
          http_status INTEGER,
          last_error TEXT
        );
        CREATE INDEX IF NOT EXISTS page_publication_webhook_due ON page_publication_webhooks(state, next_at);`);
    } catch (error) { this.#db.close(); throw error; }
  }

  start(target: Loopback): void {
    if (this.#timer) return;
    this.#timer = setInterval(() => { void this.runOnce(target); }, 1_000);
    this.#timer.unref();
    void this.runOnce(target);
  }

  async stop(): Promise<void> {
    clearInterval(this.#timer);
    this.#timer = undefined;
    await this.#job;
  }

  close(): void { this.#db.close(); }

  status() {
    const counts = { pending: 0, submitted: 0, blocked: 0 };
    for (const row of this.#db.prepare('SELECT state,COUNT(*) AS n FROM page_publication_webhooks GROUP BY state').all()) {
      counts[row.state as keyof typeof counts] = Number(row.n);
    }
    const issue = this.#db.prepare(`SELECT publication_id AS publicationId, last_error AS reason
      FROM page_publication_webhooks WHERE last_error IS NOT NULL ORDER BY rowid DESC LIMIT 1`).get();
    return { running: Boolean(this.#timer), ...counts, issue: issue ?? null };
  }

  runOnce(target: Loopback): Promise<void> {
    return this.#job ??= this.#submitNext(target).catch(() => {
      this.#options.logger?.('页面事件上报的账本读写失败，未确认入账');
    }).finally(() => { this.#job = undefined; });
  }

  async #submitNext(target: Loopback): Promise<void> {
    const now = this.#now();
    // 先推进领取窗口再发送；崩溃后可用原键和正文重投。同次尝试以 attempts 做 CAS，迟到结果不覆盖新尝试。
    const row = this.#db.prepare(`UPDATE page_publication_webhooks SET attempts=attempts+1, next_at=?
      WHERE publication_id=(SELECT publication_id FROM page_publication_webhooks
        WHERE state='pending' AND next_at<=? ORDER BY next_at, rowid LIMIT 1)
      RETURNING publication_id, body, attempts`).get(now + CLAIM_WINDOW_MS, now) as unknown as Report | undefined;
    if (!row) return;
    let result: Submission;
    try { result = await this.#post(target, this.#options.secret, Math.floor(now / 1_000), row.publication_id, row.body); }
    catch { result = { code: 'webhook_receipt_unknown', retryMs: 0 }; }
    if ('eventId' in result) {
      this.#db.prepare(`UPDATE page_publication_webhooks SET state='submitted', event_id=?, http_status=?, last_error=NULL
        WHERE publication_id=? AND state='pending' AND attempts=?`).run(result.eventId, result.status, row.publication_id, row.attempts);
    } else if (result.retryMs !== undefined) {
      const backoff = Math.min(60_000, 1_000 * 2 ** Math.min(6, row.attempts - 1));
      this.#db.prepare(`UPDATE page_publication_webhooks SET next_at=?, last_error=?
        WHERE publication_id=? AND state='pending' AND attempts=?`)
        .run(this.#now() + Math.max(backoff, result.retryMs), result.code, row.publication_id, row.attempts);
    } else {
      this.#db.prepare(`UPDATE page_publication_webhooks SET state='blocked', last_error=?
        WHERE publication_id=? AND state='pending' AND attempts=?`).run(result.code, row.publication_id, row.attempts);
    }
  }
}
