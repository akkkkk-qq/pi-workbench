// telegram-notify.test.ts — 自动沉淀 Telegram 推送的单元测试。
//
// 不访问真实 Telegram：全部通过注入 fetchImpl 模拟 Bot API，避免把测试记忆发到真实聊天。
// 覆盖格式/合并前缀/截断、配置缺失跳过、明确拒绝、网络结果未知与 token 不进入原因。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatMemoryNotice, sendMemoryNotice } from "../lib/telegram-notify.ts";

function makeTemp(): string {
  return mkdtempSync(join(tmpdir(), "workpi-telegram-notify-"));
}

function writeTelegramConfig(dir: string): void {
  writeFileSync(join(dir, "telegram.json"), JSON.stringify({
    profiles: { default: { botToken: "test-token-123", allowedUserId: 12345 } },
  }), "utf8");
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

test("推送格式：普通写入与合并前缀", () => {
  assert.equal(formatMemoryNotice("用户偏好中文回复。", false), "🧠 已记忆：用户偏好中文回复。");
  assert.equal(
    formatMemoryNotice("用户偏好中文回复。", true),
    "🧠 已记忆：（已有相似记忆，已合并）用户偏好中文回复。",
  );
});

test("推送格式：超过 900 字截断并保留提示", () => {
  const text = formatMemoryNotice("记".repeat(1000), false);
  assert.ok(text.startsWith("🧠 已记忆："));
  assert.ok(text.endsWith("…（内容过长已截断）"));
  assert.ok(Array.from(text).length < 1000, "截断后应短于原文");
});

test("发送成功：目标、纯文本与关闭预览，回执 message_id 可读", async () => {
  const dir = makeTemp();
  const calls: Array<{ url: string; body: any }> = [];
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}"));
    calls.push({ url: String(input), body });
    return jsonResponse({ ok: true, result: { message_id: 42, chat: { id: body.chat_id } } });
  }) as typeof fetch;
  try {
    writeTelegramConfig(dir);
    const result = await sendMemoryNotice({
      dir, memory: "用户偏好中文回复。", merged: false, fetchImpl: fakeFetch,
    });
    assert.equal(result.state, "sent");
    assert.equal(result.messageId, 42);
    assert.equal(calls.length, 1);
    assert.match(calls[0].url, /\/bot[^/]+\/sendMessage$/);
    assert.equal(calls[0].body.chat_id, 12345);
    assert.equal(calls[0].body.text, "🧠 已记忆：用户偏好中文回复。");
    assert.equal(calls[0].body.link_preview_options.is_disabled, true);
    assert.equal(calls[0].body.parse_mode, undefined, "不应设置 parse_mode");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("配置缺失：跳过且不发起网络请求", async () => {
  const dir = makeTemp();
  let called = 0;
  const fakeFetch = (async () => { called++; return jsonResponse({ ok: true, result: { message_id: 1 } }); }) as typeof fetch;
  try {
    const result = await sendMemoryNotice({ dir, memory: "内容", merged: false, fetchImpl: fakeFetch });
    assert.equal(result.state, "skipped");
    assert.equal(called, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("明确拒绝：failed，原因含状态码且不含 token", async () => {
  const dir = makeTemp();
  const fakeFetch = (async () => jsonResponse({
    ok: false, error_code: 403, description: "Forbidden: bot was blocked by the user",
  }, 403)) as typeof fetch;
  try {
    writeTelegramConfig(dir);
    const result = await sendMemoryNotice({ dir, memory: "内容", merged: false, fetchImpl: fakeFetch });
    assert.equal(result.state, "failed");
    assert.match(String(result.reason), /403/);
    assert.ok(!String(result.reason).includes("test-token-123"));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("网络异常：unknown，不抛异常且原因不含 token", async () => {
  const dir = makeTemp();
  const fakeFetch = (async () => {
    throw new Error("connect failed https://api.telegram.org/bottest-token-123/sendMessage");
  }) as typeof fetch;
  try {
    writeTelegramConfig(dir);
    const result = await sendMemoryNotice({ dir, memory: "内容", merged: false, fetchImpl: fakeFetch });
    assert.equal(result.state, "unknown");
    assert.ok(!String(result.reason).includes("test-token-123"));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
