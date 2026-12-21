import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Webhook 签名规则：
 *   HMAC-SHA256(secret, `${timestamp}.${source}.${eventType}.${idempotencyKey}.${rawBody}`)
 *
 * 时间戳、来源、事件类型、幂等键和正文都进入签名：
 * 只签正文会让持有一次有效签名的攻击者改掉事件路由或幂等键。
 * 正文必须使用原始字节，不能先解析成对象再序列化，否则空白和键顺序变化会让签名失效。
 */
export const WEBHOOK_HEADERS = {
  timestamp: 'x-work-pi-timestamp',
  source: 'x-work-pi-source',
  signature: 'x-work-pi-signature',
  event: 'x-work-pi-event',
  idempotency: 'idempotency-key',
} as const;

/** 此来源只接受主 Pi 的进程内签名，不由通用 Webhook 密钥授权。 */
export const WORKBENCH_PUBLICATION_SOURCE = 'workbench-page-publication';

export interface WebhookSignatureInput {
  secret: string;
  timestamp: string | number;
  source: string;
  eventType: string;
  idempotencyKey: string;
  body: string | Buffer;
}

export function signWebhookPayload(input: WebhookSignatureInput): string {
  const timestamp = String(input.timestamp);
  return createHmac('sha256', input.secret)
    .update(`${timestamp}.${input.source}.${input.eventType}.${input.idempotencyKey}.`)
    .update(input.body)
    .digest('hex');
}

/**
 * 允许 `sha256=<hex>` 前缀，实际比较前统一成小写十六进制。
 * 长度或字符不合法时直接返回 false，不进入 timingSafeEqual，避免长度泄漏之外的异常。
 */
export function verifyWebhookSignature(input: WebhookSignatureInput & { signature: string }): boolean {
  const provided = input.signature.replace(/^sha256=/i, '').trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(provided)) return false;
  const expected = signWebhookPayload(input);
  return timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(provided, 'hex'));
}
