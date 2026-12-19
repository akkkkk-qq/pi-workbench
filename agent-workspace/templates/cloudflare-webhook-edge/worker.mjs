/**
 * Cloudflare Worker 公网 Webhook 边缘转发模板。
 *
 * 作用：在不把本机监听地址暴露到公网的前提下，通过 Cloudflare Tunnel
 * 将外部公开表单（POST /apply）和部署发布钩子（POST /publish）
 * 转换为符合 work-pi 精确 HMAC-SHA256 签名规范的事件，转发到本机
 * `127.0.0.1:8787/webhook`（映射后的 Tunnel HTTPS 地址）。
 *
 * 仅使用 Web Standard API（crypto.subtle / fetch / Response），
 * 既可直接部署到 Cloudflare Workers，也可在 Node 22+ 隔离单测中直接导入验证。
 */

const encoder = new TextEncoder();

function toHex(buffer) {
  return Array.from(new Uint8Array(buffer), byte => byte.toString(16).padStart(2, '0')).join('');
}

function timingSafeEqualString(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/** 与 agent-workspace/src/webhook-signature.ts 保持完全一致的签名原文格式。 */
export async function signEdgeWebhook({ secret, timestamp, source, eventType, idempotencyKey, rawBody }) {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const canonical = `${timestamp}.${source}.${eventType}.${idempotencyKey}.${rawBody}`;
  const mac = await crypto.subtle.sign('HMAC', key, encoder.encode(canonical));
  return `sha256=${toHex(mac)}`;
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(text));
  return toHex(digest);
}

function jsonResponse(status, body, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...extraHeaders },
  });
}

function corsHeaders(env, request) {
  const allowedOrigin = env.ALLOWED_ORIGIN?.trim();
  const origin = request.headers.get('origin');
  if (!allowedOrigin || !origin || (allowedOrigin !== '*' && allowedOrigin !== origin)) return {};
  return {
    'access-control-allow-origin': allowedOrigin === '*' ? '*' : origin,
    'access-control-allow-methods': 'POST, OPTIONS',
    'access-control-allow-headers': 'content-type, authorization, idempotency-key',
  };
}

function cleanString(value, maxLen) {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, maxLen);
}

export function createEdgeWebhookHandler({ fetchImpl = fetch, nowSeconds = () => Math.floor(Date.now() / 1000) } = {}) {
  return async function handleRequest(request, env) {
    const url = new URL(request.url);
    const cors = corsHeaders(env, request);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors });
    }
    if (request.method === 'GET' && url.pathname === '/health') {
      return jsonResponse(200, { ok: true, service: 'work-pi-webhook-edge' });
    }
    if (request.method !== 'POST') {
      return jsonResponse(405, { error: 'method_not_allowed' }, cors);
    }

    const targetUrl = cleanString(env.TARGET_WEBHOOK_URL, 500);
    const webhookSecret = cleanString(env.WORK_PI_WEBHOOK_SECRET, 500);
    if (!targetUrl || webhookSecret.length < 32) {
      return jsonResponse(503, { error: 'edge_not_configured' }, cors);
    }

    let body;
    try {
      body = await request.json();
    } catch {
      return jsonResponse(400, { error: 'invalid_json' }, cors);
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return jsonResponse(400, { error: 'json_object_required' }, cors);
    }

    let eventType;
    let source;
    let payload;
    let idempotencyKey;

    if (url.pathname === '/apply') {
      // 蜜罐字段防机器人垃圾提交：非空时静默返回 202，不转发给本机。
      if (typeof body._hp === 'string' && body._hp.trim().length > 0) {
        return jsonResponse(202, { accepted: true, filtered: true }, cors);
      }
      const name = cleanString(body.name ?? body.applicantName, 200);
      const email = cleanString(body.email ?? body.contact, 300);
      const reqText = cleanString(body.request ?? body.message ?? body.details, 4000);
      const sourceUrl = cleanString(body.sourceUrl, 1000);
      if (!name || !email || !reqText) {
        return jsonResponse(400, { error: 'missing_required_fields', required: ['name', 'email', 'request'] }, cors);
      }
      const applicationId = cleanString(body.applicationId ?? body.id, 120) ||
        `app-${(await sha256Hex(`${name}|${email}|${reqText}`)).slice(0, 16)}`;
      eventType = 'application.submitted';
      source = cleanString(env.APPLY_SOURCE, 64) || 'edge-apply-form';
      payload = {
        applicationId,
        name,
        email,
        request: reqText,
        ...(sourceUrl ? { sourceUrl } : {}),
      };
      idempotencyKey = cleanString(request.headers.get('idempotency-key'), 200) || `apply:${applicationId}`;
    } else if (url.pathname === '/publish') {
      const expectedToken = cleanString(env.PUBLISH_BEARER_TOKEN, 500);
      const authHeader = request.headers.get('authorization') ?? '';
      const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      if (expectedToken.length < 16 || !timingSafeEqualString(token, expectedToken)) {
        return jsonResponse(401, { error: 'unauthorized' }, cors);
      }
      const title = cleanString(body.title ?? body.name, 200);
      const pageUrl = cleanString(body.url, 1000);
      const site = cleanString(body.site, 200);
      const publishedAt = cleanString(body.publishedAt, 64);
      if (!title || !pageUrl) {
        return jsonResponse(400, { error: 'missing_required_fields', required: ['title', 'url'] }, cors);
      }
      eventType = 'content.published';
      source = cleanString(env.PUBLISH_SOURCE, 64) || 'edge-publish-hook';
      payload = {
        title,
        url: pageUrl,
        ...(site ? { site } : {}),
        ...(publishedAt ? { publishedAt } : {}),
      };
      idempotencyKey = cleanString(request.headers.get('idempotency-key'), 200) ||
        `publish:${(await sha256Hex(`${pageUrl}|${publishedAt || title}`)).slice(0, 24)}`;
    } else {
      return jsonResponse(404, { error: 'not_found' }, cors);
    }

    const rawBody = JSON.stringify(payload);
    const timestamp = String(nowSeconds());
    const signature = await signEdgeWebhook({
      secret: webhookSecret,
      timestamp,
      source,
      eventType,
      idempotencyKey,
      rawBody,
    });

    const upstream = await fetchImpl(targetUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-work-pi-timestamp': timestamp,
        'x-work-pi-source': source,
        'x-work-pi-event': eventType,
        'idempotency-key': idempotencyKey,
        'x-work-pi-signature': signature,
      },
      body: rawBody,
    });

    const upstreamText = await upstream.text();
    let parsed;
    try { parsed = JSON.parse(upstreamText); } catch { parsed = { raw: upstreamText.slice(0, 200) }; }
    return jsonResponse(upstream.status, {
      forwarded: upstream.ok,
      eventType,
      idempotencyKey,
      upstreamStatus: upstream.status,
      upstream: parsed,
    }, cors);
  };
}

export default {
  fetch: createEdgeWebhookHandler(),
};
