#!/usr/bin/env node
import { createHmac, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * 本地签名 Webhook 发送器，用于连通性验证和故障排查。
 *
 * 用法：
 *   node scripts/webhook-send.mjs --body '{"applicationId":"a-1","name":"张三","email":"z@example.com","request":"合作咨询"}'
 *   node scripts/webhook-send.mjs --file payload.json --type content.published
 *
 * 密钥优先取 --secret；缺省时读取 PI_AGENT_WEBHOOK_SECRET。
 * 脚本不会打印密钥，也不会把正文写入日志。
 */
const url = arg('url', 'http://127.0.0.1:8787/webhook');
const secret = arg('secret', process.env.PI_AGENT_WEBHOOK_SECRET ?? '');
const source = arg('source', 'local-test');
const eventType = arg('type', 'application.submitted');
const idempotencyKey = arg('key', randomUUID());
const timestamp = arg('timestamp', String(Math.floor(Date.now() / 1000)));
const bodyFile = arg('file');
const body = bodyFile ? readFileSync(resolve(bodyFile), 'utf8') : arg('body');

if (!secret || secret.length < 32) fail('缺少 --secret 或 PI_AGENT_WEBHOOK_SECRET（至少 32 字符）');
if (!body) fail('缺少 --body 或 --file');
if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(source)) fail('--source 只能是小写字母、数字、点、下划线和短横线');
if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(eventType)) fail('--type 只能是小写字母、数字、点、下划线和短横线');
if (!/^\d{1,12}$/.test(timestamp)) fail('--timestamp 必须是秒级 Unix 时间戳');

let payload;
try {
  payload = JSON.parse(body);
} catch {
  fail('正文不是合法 JSON');
}
if (!payload || typeof payload !== 'object' || Array.isArray(payload)) fail('正文必须是 JSON 对象');

const signature = createHmac('sha256', secret)
  .update(`${timestamp}.${source}.${eventType}.${idempotencyKey}.`)
  .update(body)
  .digest('hex');

let response;
try {
  response = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-work-pi-timestamp': timestamp,
      'x-work-pi-source': source,
      'x-work-pi-signature': signature,
      'x-work-pi-event': eventType,
      'idempotency-key': idempotencyKey,
    },
    body,
  });
} catch (error) {
  fail(`请求失败：${error instanceof Error ? error.message : String(error)}`);
}

const text = await response.text();
process.stdout.write(`HTTP ${response.status}\n`);
process.stdout.write(`${text.length > 2000 ? `${text.slice(0, 2000)}…` : text}\n`);
process.exit(response.ok ? 0 : 1);

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  if (index < 0) return fallback;
  const value = process.argv[index + 1];
  if (value === undefined || value.startsWith('--')) fail(`--${name} 缺少值`);
  return value;
}

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.stderr.write('用法：node scripts/webhook-send.mjs --body <JSON> [--file <路径>] [--url <地址>] [--source <来源>] [--type <事件类型>] [--key <幂等键>] [--timestamp <秒>]\n');
  process.exit(2);
}
