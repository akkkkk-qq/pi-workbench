import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ExternalEventStore } from './external-events.ts';
import { WEBHOOK_HEADERS, WORKBENCH_PUBLICATION_SOURCE, verifyWebhookSignature } from './webhook-signature.ts';

/**
 * 本机 Webhook 入口。
 *
 * 边界：
 * - 默认只监听回环地址；公网暴露必须由调用方显式放行，并自行在反向代理层终止 TLS。
 * - 只接受 POST /webhook，正文必须是 JSON 对象，默认上限 64 KiB。
 * - 先校验时间窗和 HMAC，再解析正文；签名不使用解析后的对象。
 * - 事件类型必须在允许列表内；来源可通过可选列表进一步收窄。
 * - 这里只负责“验签 + 入库”，不执行任何业务动作。入库后由 dispatcher 处理。
 *
 * 返回码：
 *   202 新事件已接收
 *   200 幂等重复，返回已有事件
 *   409 同一幂等键但正文不同
 *   401 时间戳过期或签名错误
 *   413 正文过大
 *   415 非 JSON
 *   429 触发本机速率限制
 */
export interface WebhookIngressOptions {
  store: ExternalEventStore;
  /** 至少 32 字符；只从环境变量读取，不写入配置文件。 */
  secret: string;
  /** 主 Pi 临时生成的独立密钥；不配置时仍保留来源名，但不接受此来源。 */
  localPublicationSecret?: string;
  host?: string;
  port?: number;
  allowedTypes: readonly string[];
  allowedSources?: readonly string[];
  maxBodyBytes?: number;
  maxSkewSeconds?: number;
  rateLimitPerMinute?: number;
  allowNonLoopback?: boolean;
  logger?: (line: string) => void;
  now?: () => number;
}

export interface WebhookIngressStatus {
  host: string;
  port: number;
  startedAt: string;
  received: number;
  accepted: number;
  duplicates: number;
  conflicts: number;
  rejected: number;
  lastRequestAt: string | null;
}

export interface WebhookIngressHandle {
  readonly host: string;
  readonly port: number;
  readonly loopbackHost?: '127.0.0.1' | '::1';
  status(): WebhookIngressStatus;
  close(): Promise<void>;
}

interface NormalizedConfig {
  store: ExternalEventStore;
  secret: string;
  localPublicationSecret?: string;
  host: string;
  port: number;
  allowedTypes: readonly string[];
  allowedSources: readonly string[];
  maxBodyBytes: number;
  maxSkewSeconds: number;
  rateLimitPerMinute: number;
  allowNonLoopback: boolean;
  logger: (line: string) => void;
  now: () => number;
}

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 8787;
const DEFAULT_MAX_BODY = 64 * 1024;
const DEFAULT_MAX_SKEW = 300;
const DEFAULT_RATE_LIMIT = 120;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);
const SOURCE_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const EVENT_TYPE_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export async function startWebhookIngress(options: WebhookIngressOptions): Promise<WebhookIngressHandle> {
  const config = normalizeOptions(options);
  const startedAt = new Date(config.now()).toISOString();
  const stats = { received: 0, accepted: 0, duplicates: 0, conflicts: 0, rejected: 0, lastRequestAt: null as number | null };
  const rateBuckets: number[] = [];

  const server = createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, (request, response) => {
    void handleRequest(request, response).catch(error => {
      config.logger(`webhook 处理异常：${errorText(error)}`);
      if (!response.headersSent) {
        response.writeHead(500, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        response.end(JSON.stringify({ error: 'internal_error' }));
      } else if (!response.writableEnded) {
        response.end();
      }
    });
  });
  server.maxHeadersCount = 64;
  server.on('clientError', (_error, socket) => {
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => reject(error);
    server.once('error', onError);
    server.listen(config.port, config.host, () => {
      server.off('error', onError);
      resolve();
    });
  });

  // 监听成功后仍保留 error 监听，避免运行时错误变成未处理事件而终止进程。
  server.on('error', error => config.logger(`webhook 服务错误：${errorText(error)}`));
  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw Error('Webhook 监听地址不可用');
  }
  const boundPort = (address as AddressInfo).port;
  const loopbackHost = address.address === '127.0.0.1' || address.address === '::1' ? address.address : undefined;
  config.logger(`webhook 已监听 http://${config.host}:${boundPort}/webhook（来源：${config.allowedSources.length ? config.allowedSources.join(',') : '任意签名来源'}）`);

  return {
    host: config.host,
    port: boundPort,
    loopbackHost,
    status: () => ({
      host: config.host,
      port: boundPort,
      startedAt,
      received: stats.received,
      accepted: stats.accepted,
      duplicates: stats.duplicates,
      conflicts: stats.conflicts,
      rejected: stats.rejected,
      lastRequestAt: stats.lastRequestAt === null ? null : new Date(stats.lastRequestAt).toISOString(),
    }),
    close: async () => {
      if (!server.listening) return;
      await new Promise<void>(resolve => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };

  async function handleRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
    stats.received += 1;
    const now = config.now();
    stats.lastRequestAt = now;

    const url = new URL(request.url ?? '/', 'http://localhost');
    if (request.method === 'GET' && url.pathname === '/healthz') {
      return sendJson(response, 200, { ok: true });
    }
    if (url.pathname !== '/webhook') return reject(404, 'not_found');
    if (request.method !== 'POST') {
      response.setHeader('Allow', 'POST');
      return reject(405, 'method_not_allowed');
    }
    if (!takeRateLimit(rateBuckets, now, config.rateLimitPerMinute)) {
      response.setHeader('Retry-After', '60');
      return reject(429, 'rate_limited');
    }

    const contentType = headerValue(request, 'content-type')?.toLowerCase() ?? '';
    if (!contentType.startsWith('application/json')) return reject(415, 'unsupported_media_type');

    const source = headerValue(request, WEBHOOK_HEADERS.source);
    if (!source || !SOURCE_PATTERN.test(source)) return reject(400, 'invalid_source');
    const localPublication = source === WORKBENCH_PUBLICATION_SOURCE;
    const signingSecret = localPublication ? config.localPublicationSecret : config.secret;
    if (!signingSecret || (localPublication
      ? !loopbackHost || request.socket.remoteAddress !== loopbackHost
      : config.allowedSources.length > 0 && !config.allowedSources.includes(source))) {
      return reject(403, 'source_not_allowed');
    }

    const eventType = headerValue(request, WEBHOOK_HEADERS.event);
    if (!eventType || !EVENT_TYPE_PATTERN.test(eventType) || !config.allowedTypes.includes(eventType) ||
        (localPublication && eventType !== 'content.published')) {
      return reject(400, 'unsupported_event_type');
    }

    const idempotencyKey = headerValue(request, WEBHOOK_HEADERS.idempotency);
    if (!idempotencyKey || idempotencyKey.length > 200 || /[\u0000-\u001f\u007f]/.test(idempotencyKey)) {
      return reject(400, 'invalid_idempotency_key');
    }

    const timestampHeader = headerValue(request, WEBHOOK_HEADERS.timestamp);
    if (!timestampHeader || !/^\d{1,12}$/.test(timestampHeader)) return reject(401, 'invalid_timestamp');
    const signatureTs = Number(timestampHeader);
    if (!Number.isSafeInteger(signatureTs) || Math.abs(Math.floor(now / 1000) - signatureTs) > config.maxSkewSeconds) {
      return reject(401, 'stale_timestamp');
    }

    const signature = headerValue(request, WEBHOOK_HEADERS.signature);
    if (!signature) return reject(401, 'missing_signature');

    const declaredLength = Number(headerValue(request, 'content-length') ?? 0);
    if (Number.isFinite(declaredLength) && declaredLength > config.maxBodyBytes) {
      request.resume();
      return reject(413, 'body_too_large');
    }

    const body = await readBody(request, config.maxBodyBytes);
    if (!body.ok) return reject(body.tooLarge ? 413 : 400, body.tooLarge ? 'body_too_large' : 'body_read_failed');

    // 必须先验签再解析；解析失败本身不能改变鉴权结论。
    // 事件类型和幂等键也参与签名，避免一次有效签名被改道或改键。
    if (!verifyWebhookSignature({
      secret: signingSecret,
      timestamp: timestampHeader,
      source,
      eventType,
      idempotencyKey,
      signature,
      body: body.value,
    })) {
      return reject(401, 'invalid_signature');
    }

    let payload: unknown;
    try {
      payload = JSON.parse(body.value.toString('utf8'));
    } catch {
      return reject(400, 'invalid_json');
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return reject(400, 'payload_must_be_object');

    try {
      const payloadSha256 = createHash('sha256').update(body.value).digest('hex');
      const result = config.store.ingest({
        source,
        eventType,
        idempotencyKey,
        payloadSha256,
        payload,
        signatureTs,
      });
      if (result.kind === 'created') {
        stats.accepted += 1;
        return sendJson(response, 202, { status: 'accepted', id: result.event.id, eventType, state: result.event.state });
      }
      if (result.kind === 'duplicate') {
        stats.duplicates += 1;
        return sendJson(response, 200, { status: 'duplicate', id: result.event.id, state: result.event.state });
      }
      stats.conflicts += 1;
      return sendJson(response, 409, { status: 'idempotency_conflict', id: result.event.id });
    } catch (error) {
      config.logger(`webhook 入库失败：${errorText(error)}`);
      return reject(500, 'ingest_failed');
    }

    function reject(status: number, code: string): void {
      stats.rejected += 1;
      // 只记录结论，不记录正文、签名或请求头内容，避免把敏感材料写进日志。
      if (status === 401 || status === 409 || status === 413 || status === 429 || status === 500) {
        config.logger(`webhook 拒绝 ${status} ${code}`);
      }
      sendJson(response, status, { error: code });
    }
  }
}

function normalizeOptions(options: WebhookIngressOptions): NormalizedConfig {
  const secret = String(options.secret ?? '');
  if (secret.length < 32) throw Error('PI_AGENT_WEBHOOK_SECRET 至少需要 32 个字符');
  const localPublicationSecret = options.localPublicationSecret;
  if (localPublicationSecret !== undefined && (localPublicationSecret.length < 32 || localPublicationSecret === secret)) {
    throw Error('本机页面来源必须使用独立签名密钥');
  }
  const host = options.host?.trim() || DEFAULT_HOST;
  const allowNonLoopback = options.allowNonLoopback === true;
  if (!LOOPBACK_HOSTS.has(host) && !allowNonLoopback) {
    throw Error(`Webhook 拒绝监听非回环地址 ${host}；如确需暴露，请显式设置 PI_AGENT_WEBHOOK_ALLOW_NON_LOOPBACK=1 并在反向代理层终止 TLS`);
  }
  const port = clampInteger(options.port ?? DEFAULT_PORT, 0, 65535, 'PI_AGENT_WEBHOOK_PORT');
  const allowedTypes = uniqueStrings(options.allowedTypes, '允许的事件类型');
  if (allowedTypes.length === 0) throw Error('允许的事件类型不能为空');
  for (const type of allowedTypes) {
    if (!EVENT_TYPE_PATTERN.test(type)) throw Error(`事件类型不合法：${type}`);
  }
  const allowedSources = uniqueStrings(options.allowedSources ?? [], '允许的来源');
  for (const source of allowedSources) {
    if (!SOURCE_PATTERN.test(source)) throw Error(`来源不合法：${source}`);
  }
  return {
    store: options.store,
    secret,
    localPublicationSecret,
    host,
    port,
    allowedTypes,
    allowedSources,
    maxBodyBytes: clampInteger(options.maxBodyBytes ?? DEFAULT_MAX_BODY, 1024, 1024 * 1024, 'PI_AGENT_WEBHOOK_MAX_BODY_BYTES'),
    maxSkewSeconds: clampInteger(options.maxSkewSeconds ?? DEFAULT_MAX_SKEW, 30, 3600, 'PI_AGENT_WEBHOOK_MAX_SKEW_SECONDS'),
    rateLimitPerMinute: clampInteger(options.rateLimitPerMinute ?? DEFAULT_RATE_LIMIT, 1, 10_000, 'PI_AGENT_WEBHOOK_RATE_PER_MINUTE'),
    allowNonLoopback,
    logger: options.logger ?? (line => console.warn(line)),
    now: options.now ?? (() => Date.now()),
  };
}

type BodyResult = { ok: true; value: Buffer } | { ok: false; tooLarge: boolean };

function readBody(request: IncomingMessage, maxBytes: number): Promise<BodyResult> {
  return new Promise(resolve => {
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    let settled = false;
    const finish = (result: BodyResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    request.on('data', (chunk: Buffer | string) => {
      if (tooLarge) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buffer.length;
      if (size > maxBytes) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(buffer);
    });
    request.on('end', () => finish(tooLarge ? { ok: false, tooLarge: true } : { ok: true, value: Buffer.concat(chunks) }));
    request.on('aborted', () => finish({ ok: false, tooLarge: false }));
    request.on('error', () => finish({ ok: false, tooLarge: false }));
  });
}

function sendJson(response: ServerResponse, status: number, value: unknown): void {
  if (response.writableEnded || response.destroyed) return;
  const body = JSON.stringify(value);
  if (!response.headersSent) {
    response.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': Buffer.byteLength(body),
    });
  }
  response.end(body);
}

function headerValue(request: IncomingMessage, name: string): string | undefined {
  const value = request.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

function takeRateLimit(buckets: number[], now: number, limit: number): boolean {
  const cutoff = now - 60_000;
  while (buckets.length > 0 && buckets[0] <= cutoff) buckets.shift();
  if (buckets.length >= limit) return false;
  buckets.push(now);
  return true;
}

function uniqueStrings(values: readonly string[], name: string): string[] {
  const out: string[] = [];
  for (const value of values) {
    const text = String(value ?? '').trim();
    if (!text) throw Error(`${name}不能包含空值`);
    if (!out.includes(text)) out.push(text);
  }
  return out;
}

function clampInteger(value: number, min: number, max: number, name: string): number {
  if (!Number.isInteger(value) || value < min || value > max) throw Error(`${name} 必须是 ${min}–${max} 的整数`);
  return value;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
