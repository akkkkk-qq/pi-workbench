/**
 * Langfuse 扩展离线探针。
 *
 * 目的：在不启动 Pi 的前提下验证四件事
 *  1. index.ts 能被 Pi 实际使用的 jiti 加载器加载（含真实依赖解析）；
 *  2. 工厂函数注册了预期的事件处理器，按真实事件序列回放不抛异常；
 *  3. span 真的被导出到 LANGFUSE_BASE_URL 指向的端点，且层级、耗时、用量正确；
 *  4. 用户提问/最终回答已记录，凭据与不选取的正文没有进入载荷。
 *
 * 用一个本地 HTTP 服务冒充 Langfuse 接收端，因此不产生任何真实出网流量。
 * Langfuse 的 OTLP 导出走 gzip + OTLP JSON，直接 JSON.parse 即可。
 */
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

const EXTENSION_DIR = dirname(fileURLToPath(import.meta.url));
const WORK_ROOT = process.env.WORK_PI_ROOT || join(EXTENSION_DIR, "..", "..", "..");
const RUNTIME_PACKAGE = join(WORK_ROOT, "pi-current", "node_modules", "@earendil-works", "pi-coding-agent", "package.json");
const EXTENSION_PATH = join(EXTENSION_DIR, "index.ts");
const memoryFixture = mkdtempSync(join(process.env.LANGFUSE_PROBE_TEMP_DIR || tmpdir(), "langfuse-memory-fixture-"));
process.env.PI_CODING_AGENT_DIR = memoryFixture;

/* ---------- 1. 冒充 Langfuse 的接收端 ---------- */

const received = [];
const server = createServer((request, response) => {
  const chunks = [];
  request.on("data", (chunk) => chunks.push(chunk));
  request.on("end", () => {
    received.push({
      url: request.url,
      method: request.method,
      headers: request.headers,
      body: Buffer.concat(chunks),
    });
    response.writeHead(200, { "content-type": "application/json" });
    response.end("{}");
  });
});

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const { port } = server.address();

process.env.LANGFUSE_SECRET_KEY = "sk-lf-probe-secret";
process.env.LANGFUSE_PUBLIC_KEY = "pk-lf-probe-public";
process.env.LANGFUSE_BASE_URL = `http://127.0.0.1:${port}`;
process.env.LANGFUSE_FLUSH_INTERVAL = "200";

/* ---------- 2. 把 OTLP JSON 还原成 span 列表 ---------- */

function attributeValue(value) {
  if (!value || typeof value !== "object") return undefined;
  if (value.stringValue !== undefined) return value.stringValue;
  if (value.boolValue !== undefined) return value.boolValue;
  if (value.intValue !== undefined) return Number(value.intValue);
  if (value.doubleValue !== undefined) return value.doubleValue;
  if (value.arrayValue?.values) return value.arrayValue.values.map(attributeValue);
  return "(复杂值)";
}

function decodeSpans(text) {
  const document = JSON.parse(text);
  const spans = [];

  for (const resourceSpans of document.resourceSpans ?? []) {
    for (const scopeSpans of resourceSpans.scopeSpans ?? []) {
      for (const span of scopeSpans.spans ?? []) {
        const attributes = {};
        for (const item of span.attributes ?? []) {
          attributes[item.key] = attributeValue(item.value);
        }
        spans.push({
          traceId: span.traceId,
          spanId: span.spanId,
          parentSpanId: span.parentSpanId ?? "",
          name: span.name,
          startNano: BigInt(span.startTimeUnixNano ?? "0"),
          endNano: BigInt(span.endTimeUnixNano ?? "0"),
          attributes,
        });
      }
    }
  }

  return spans;
}

/* ---------- 3. 用 Pi 的 jiti 加载扩展 ---------- */

const runtimeRequire = createRequire(RUNTIME_PACKAGE);
const jitiPackagePath = runtimeRequire.resolve("jiti/package.json");
const { createJiti } = await import(pathToFileURL(join(dirname(jitiPackagePath), "lib/jiti.mjs")).href);

const dependencyRequire = createRequire(join(EXTENSION_DIR, "package.json"));
const alias = Object.fromEntries(["@opentelemetry/sdk-node", "@langfuse/otel", "@langfuse/tracing"].map(name => [name, dependencyRequire.resolve(name)]));
const jiti = createJiti(import.meta.url, { moduleCache: false, alias });
const factory = await jiti.import(EXTENSION_PATH, { default: true });

if (typeof factory !== "function") {
  throw new Error(`扩展未导出工厂函数，实际类型：${typeof factory}`);
}
console.log("[probe] 模块加载成功，默认导出是函数");

/* ---------- 4. 模拟 Pi 的 ExtensionAPI ---------- */

const handlers = new Map();
const notifications = [];

const pi = {
  on(event, handler) {
    const list = handlers.get(event) ?? [];
    list.push(handler);
    handlers.set(event, list);
  },
};

const ctx = { ui: { notify: (message, type) => notifications.push({ message, type }) } };

await factory(pi);
console.log("[probe] 注册的事件:", [...handlers.keys()].sort().join(", "));

async function emit(type, event = {}) {
  for (const handler of handlers.get(type) ?? []) {
    await handler({ type, ...event }, ctx);
  }
}

/* ---------- 5. 回放一次真实形状的问答 ---------- */

process.env.TEST_API_KEY = "private-environment-credential";
const usage = {
  input: 1200,
  output: 84,
  cacheRead: 900,
  cacheWrite: 0,
  totalTokens: 1284,
  cost: { input: 0.0012, output: 0.0003, cacheRead: 0.0001, cacheWrite: 0, total: 0.0016 },
};

await emit("session_start", { reason: "startup" });
await emit("before_agent_start", { prompt: "请用两句话解释什么是 BM25。 token=custom-credential Bearer bearer-credential private-environment-credential", systemPrompt: "TOP-SECRET-SYSTEM-PROMPT" });
await emit("agent_start");
await emit("turn_start", { turnIndex: 0, timestamp: Date.now() });
await emit("message_start", {
  message: { role: "assistant", provider: "commandcode", model: "xiaomi/mimo-v2.6-pro", content: [] },
});
await emit("tool_execution_start", { toolCallId: "call_1", toolName: "read", args: { path: "C:/secret/path.txt" } });
await emit("tool_execution_end", {
  toolCallId: "call_1",
  toolName: "read",
  result: "FILE-CONTENT-MUST-NOT-LEAK",
  isError: false,
});
await emit("message_end", {
  message: {
    role: "assistant",
    provider: "commandcode",
    model: "xiaomi/mimo-v2.6-pro",
    responseModel: "xiaomi/mimo-v2.6-pro",
    content: [
      { type: "text", text: "ANSWER-BODY-MUST-NOT-LEAK" },
      { type: "toolCall", id: "call_1", name: "read", arguments: {} },
    ],
    usage,
    stopReason: "toolUse",
  },
});
await emit("turn_end", { turnIndex: 0, toolResults: [{ isError: false }] });

// 第二轮：模拟一次自动重试（agent_start 再次触发，但不应新开 Trace）
await emit("agent_start");
await emit("turn_start", { turnIndex: 0, timestamp: Date.now() });
await emit("message_start", {
  message: { role: "assistant", provider: "commandcode", model: "xiaomi/mimo-v2.6-pro", content: [] },
});
await emit("message_end", {
  message: {
    role: "assistant",
    provider: "commandcode",
    model: "xiaomi/mimo-v2.6-pro",
    content: [{ type: "text", text: "FINAL-ANSWER-MUST-NOT-LEAK " + "x".repeat(9000) + " sk-lf-sensitive-answer-key" }],
    usage,
    stopReason: "stop",
  },
});
await emit("turn_end", { turnIndex: 0, toolResults: [] });
await emit("agent_settled");
// 第二次请求失败：验证状态重置、错误脱敏与退出收尾。
await emit("before_agent_start", { prompt: "SECOND-QUESTION" });
await emit("agent_start");
await emit("turn_start", { turnIndex: 0 });
await emit("message_start", { message: { role: "assistant", model: "test-model" } });
await emit("message_end", { message: { role: "assistant", model: "test-model", stopReason: "error", errorMessage: "failure token=error-credential", content: [{type: "thinking", thinking: "THINKING-MUST-NOT-LEAK"}] } });
await emit("session_shutdown");

// 已知分段延迟：输入准备、请求等待、思考、首字后输出、收尾均必须可区分。
const timing = { input: Date.now() };
await emit("input", { text: "TIMING-QUESTION", source: "rpc" });
await new Promise(resolve => setTimeout(resolve, 40));
mkdirSync(join(memoryFixture, "tmp"));
writeFileSync(join(memoryFixture, "tmp", "memory-status.json"), JSON.stringify({
  memoryContext: { processId: process.pid, mode: "automatic" },
  mem0: { lastSuccessAt: new Date().toISOString(), totalDurationMs: 30, ok: true },
}));
await emit("before_agent_start", { prompt: "TIMING-QUESTION" });
await emit("agent_start");
await emit("turn_start", { turnIndex: 0 });
await new Promise(resolve => setTimeout(resolve, 12));
timing.request = Date.now();
await emit("before_provider_request", { payload: { private: "PROVIDER-PAYLOAD-MUST-NOT-LEAK" } });
await new Promise(resolve => setTimeout(resolve, 70));
await emit("after_provider_response", { status: 200, headers: { authorization: "HEADER-MUST-NOT-LEAK" } });
await emit("message_start", { message: { role: "assistant", model: "timing-model", content: [], timestamp: timing.request } });
await emit("message_update", { assistantMessageEvent: { type: "text_delta", delta: " " } });
await new Promise(resolve => setTimeout(resolve, 20));
await emit("message_update", { assistantMessageEvent: { type: "thinking_delta", delta: "TIMING-THINKING-MUST-NOT-LEAK" } });
await new Promise(resolve => setTimeout(resolve, 20));
timing.firstText = Date.now();
await emit("message_update", { assistantMessageEvent: { type: "text_delta", delta: "TIMING-INTERMEDIATE-MUST-NOT-LEAK" } });
await new Promise(resolve => setTimeout(resolve, 25));
timing.modelEnd = Date.now();
await emit("message_end", { message: { role: "assistant", model: "timing-model", stopReason: "stop", content: [{ type: "text", text: "TIMING-FINAL" }], usage } });
await emit("turn_end", { toolResults: [] });
await new Promise(resolve => setTimeout(resolve, 35));
await emit("agent_settled");
await emit("session_shutdown");

// 其他进程的记忆状态，即使时间窗口一致，也不能算进本轮。
await emit("input", { text: "OTHER-PROCESS-QUESTION", source: "rpc" });
await new Promise(resolve => setTimeout(resolve, 10));
writeFileSync(join(memoryFixture, "tmp", "memory-status.json"), JSON.stringify({
  memoryContext: { processId: -1, mode: "automatic" },
  mem0: { lastSuccessAt: new Date().toISOString(), totalDurationMs: 1, ok: true },
}));
await emit("before_agent_start", { prompt: "OTHER-PROCESS-QUESTION" });
await emit("agent_start");
await emit("agent_settled");
await emit("session_shutdown");

/* ---------- 6. 等导出真正到达 ---------- */

for (let attempt = 0; attempt < 60 && received.length === 0; attempt++) {
  await new Promise((resolve) => setTimeout(resolve, 100));
}
server.close();

if (received.length === 0) {
  console.log("[probe] 失败：没有任何导出请求到达");
  process.exit(1);
}

const request = received[0];
console.log(`[probe] 导出请求: ${request.method} ${request.url} (${request.body.length} 字节)`);
console.log(`[probe] content-type: ${request.headers["content-type"] ?? "(无)"} / encoding: ${request.headers["content-encoding"] ?? "(无)"}`);
console.log(`[probe] Authorization 头存在: ${Boolean(request.headers.authorization)}`);

/* ---------- 7. 打印 span 树并断言 ---------- */

const text = request.headers["content-encoding"] === "gzip"
  ? gunzipSync(request.body).toString("utf8")
  : request.body.toString("utf8");

const allSpans = received.flatMap(request => decodeSpans(request.headers["content-encoding"] === "gzip" ? gunzipSync(request.body).toString("utf8") : request.body.toString("utf8")));
const firstTrace = allSpans.find(span => span.name === "Pi agent request" && String(span.attributes["langfuse.observation.input"]).includes("BM25"))?.traceId;
const failureRoot = allSpans.find(span => span.name === "Pi agent request" && String(span.attributes["langfuse.observation.input"]).includes("SECOND-QUESTION"));
const failureGeneration = allSpans.find(span => span.name === "Model response" && span.traceId === failureRoot?.traceId);
const spans = allSpans.filter(span => span.traceId === firstTrace).sort((left, right) => (left.startNano < right.startNano ? -1 : 1));
const bySpanId = new Map(spans.map((span) => [span.spanId, span]));

function depthOf(span) {
  let depth = 0;
  let current = span;
  while (current.parentSpanId && bySpanId.has(current.parentSpanId)) {
    current = bySpanId.get(current.parentSpanId);
    depth++;
  }
  return depth;
}

console.log(`[probe] 解出 ${spans.length} 个 span：`);
for (const span of spans) {
  const durationMs = Number(span.endNano - span.startNano) / 1e6;
  const type = span.attributes["langfuse.observation.type"] ?? "?";
  const indent = "  ".repeat(depthOf(span));
  console.log(`  ${indent}- [${type}] ${span.name} — ${durationMs.toFixed(1)}ms (trace=${String(span.traceId).slice(0, 8)}…)`);

}

const exported = JSON.stringify(allSpans, (_, value) => typeof value === "bigint" ? String(value) : value);
const leaks = [
  "error-credential",
  "THINKING-MUST-NOT-LEAK",
  "ANSWER-BODY-MUST-NOT-LEAK",

  "FILE-CONTENT-MUST-NOT-LEAK",
  "TOP-SECRET-SYSTEM-PROMPT",
  "C:/secret/path.txt",
  "custom-credential",
  "bearer-credential",
  "private-environment-credential",
  "sk-lf-sensitive-answer-key",
  "PROVIDER-PAYLOAD-MUST-NOT-LEAK", "HEADER-MUST-NOT-LEAK", "TIMING-THINKING-MUST-NOT-LEAK", "TIMING-INTERMEDIATE-MUST-NOT-LEAK",

].filter((needle) => exported.includes(needle));

const traceIds = new Set(spans.map((span) => span.traceId));
const names = spans.map((span) => span.name);
const root = spans.find((span) => span.name === "Pi agent request");
const timingRoot = allSpans.find(span => span.name === "Pi agent request" && String(span.attributes["langfuse.observation.input"]).includes("TIMING-QUESTION"));
const timingSpans = allSpans.filter(span => span.traceId === timingRoot?.traceId);
const generation = timingSpans.find(span => span.name === "Model response");
const millis = span => span ? Number(span.endNano - span.startNano) / 1e6 : -1;
const nanosToMs = nanos => Number(nanos / 1000000n);
const generationMetadata = generation ? Object.fromEntries(Object.entries(generation.attributes).filter(([key]) => key.startsWith("langfuse.observation.metadata.")).map(([key, value]) => [key.slice("langfuse.observation.metadata.".length), value])) : {};
const otherProcessRoot = allSpans.find(span => span.name === "Pi agent request" && String(span.attributes["langfuse.observation.input"]).includes("OTHER-PROCESS-QUESTION"));

const checks = [
  ["错误已脱敏并标记 ERROR", String(failureRoot?.attributes["langfuse.observation.output"]).includes("failure") && failureGeneration?.attributes["langfuse.observation.level"] === "ERROR"],
  ["新请求清空旧答案/重试计数", !String(failureRoot?.attributes["langfuse.observation.output"]).includes("FINAL-ANSWER") && String(failureRoot?.attributes["langfuse.observation.output"]).includes('"agentRunCount":1')],
  ["长回答标记截断并保留原长", String(root?.attributes["langfuse.observation.output"]).includes('"truncated":true') && String(root?.attributes["langfuse.observation.output"]).includes('"originalLength":')],
  ["用户提问已记录", exported.includes("请用两句话解释")],
  ["最终回答已记录", exported.includes("FINAL-ANSWER-MUST-NOT-LEAK")],
  ["导出请求已到达", received.length > 0],
  ["中间回答/工具/系统正文未泄漏", leaks.length === 0],
  ["只有一条 Trace（重试未拆散）", traceIds.size === 1],
  ["根 span 存在", Boolean(root)],
  ["两轮 Turn 都在", names.includes("Turn 1") && names.includes("Turn 2")],
  ["两次模型响应都在", names.filter((name) => name === "Model response").length === 2],
  ["工具 span 在", names.includes("Tool: read")],
  ["根 span 记录 agentRunCount=2", String(root?.attributes["langfuse.observation.output"] ?? "").includes('"agentRunCount":2')],
  ["模型响应带 usage（input）", String(spans.find((span) => span.name === "Model response")?.attributes["langfuse.observation.usage_details"] ?? "").includes('"input":1200')],
  ["模型响应带成本明细", Boolean(spans.find((span) => span.name === "Model response")?.attributes["langfuse.observation.cost_details"])],
  ["模型计时覆盖响应头返回前的等待", millis(generation) >= timing.modelEnd - timing.request - 8],
  ["请求输入准备进入根计时", timingRoot && nanosToMs(timingRoot.startNano) <= timing.input + 5 && millis(timingSpans.find(s => s.name === "Input preparation")) >= 35],
  ["只读取本轮记忆耗时并保留独立召回节点", millis(timingSpans.find(s => s.name === "Memory recall")) === 30],
  ["HTTP等待节点覆盖已知延迟", millis(timingSpans.find(s => s.name === "Provider response wait")) >= 65],
  ["可见首字不把思考和空白算进去", Math.abs(Number(generationMetadata.firstTextLatencyMs) - (timing.firstText - timing.request)) <= 8],
  ["模型准备和输出阶段可分别观察", timingSpans.some(s => s.name === "Model preparation") && millis(timingSpans.find(s => s.name === "Visible text output")) >= 20],
  ["回答后的收尾单独计时", millis(timingSpans.find(s => s.name === "Post-response cleanup")) >= 30],
  ["上报耗时节点包含在请求根范围内", timingSpans.some(s => s.name === "Telemetry flush" && s.startNano >= timingRoot.startNano && s.endNano <= timingRoot.endNano)],
  ["缺少提供商钩子时明确标记回退边界", failureGeneration?.attributes["langfuse.observation.metadata.requestTimingBasis"] === JSON.stringify("message_start_fallback")],
  ["缺少响应头事件时不伪造HTTP等待", !spans.some(s => s.name === "Provider response wait")],
  ["其他进程的记忆报告不能归入本轮", otherProcessRoot && !allSpans.some(s => s.traceId === otherProcessRoot.traceId && s.name === "Memory recall")],
];

console.log("");
for (const [label, passed] of checks) {
  console.log(`[probe] ${passed ? "通过" : "失败"} — ${label}`);
}
console.log(`[probe] 通知: ${JSON.stringify(notifications)}`);
// 仅删除亲自创建的目录；父路径和前缀再次核对，绝不递归处理真实数据。
if (dirname(memoryFixture) !== (process.env.LANGFUSE_PROBE_TEMP_DIR || tmpdir()) || !memoryFixture.includes("langfuse-memory-fixture-")) throw new Error("Unexpected fixture path");
rmSync(memoryFixture, { recursive: true, force: true });

process.exit(checks.every(([, passed]) => passed) ? 0 : 1);

