/**
 * Langfuse 可观测性扩展（Pi）。
 *
 * 设计要点：
 *
 * 1. 凭据只从进程环境读取。`.pi-agent-joye/local-secrets.env` 由 launcher/common.ps1
 *    的 Initialize-WorkbenchEnvironment 在启动 Pi 之前注入进程环境；扩展自己不读 .env，
 *    避免密钥落到未被 .gitignore 覆盖的独立文件里。
 *
 * 2. 一次「用户请求」对应一条 Trace：agent_start 创建，匹配输入时回填起点，agent_settled 收尾。
 *    刻意不使用 agent_end —— Pi 在该低层 run 结束后仍可能自动重试、自动压缩后再跑，
 *    或继续消费排队的后续消息；用它收尾会把同一次提问拆成多条 Trace 或提前截断。
 *    见 pi 运行时 docs/extensions.md 的 agent_start / agent_end / agent_settled 一节。
 *    自动重试产生的 agent_run 数记在根 span 的输出里，便于区分「一轮」和「多次 run」。
 *
 * 3. 用户提问与最终回答经过脱敏、截断后上报；不收集系统提示词、记忆、思考与工具正文。
 *
 * 4. OpenTelemetry SDK 是进程级全局资源，用 globalThis 上的状态位避免 /reload
 *    重新加载扩展时重复 start()。
 */
import { NodeSDK } from "@opentelemetry/sdk-node";
import { LangfuseSpanProcessor } from "@langfuse/otel";
import { startObservation } from "@langfuse/tracing";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** 缺少任一项就不启动上报，避免数据被静默发到默认区域。 */
const REQUIRED_KEYS = ["LANGFUSE_SECRET_KEY", "LANGFUSE_PUBLIC_KEY", "LANGFUSE_BASE_URL"] as const;

const LOG_PREFIX = "[langfuse-observability]";

/**
 * /reload 会重新求值本模块，共享状态放在 globalThis 上才不会重复初始化 SDK。
 * 版本后缀：共享状态的字段一旦变化就 +1，避免同进程内从旧版本热重载时读到形状不符的旧状态。
 */
const stateKey = "__piLangfuseOtelStateV2";

type SharedState = {
  sdk?: NodeSDK;
  /**
   * NodeSDK 在 @opentelemetry/sdk-node 0.223 只暴露 start() / shutdown()，
   * 没有 forceFlush()；要主动把 span 推出去只能直接调用 processor。
   */
  processor?: LangfuseSpanProcessor;
  ready: boolean;
  error: string;
};

const globalState = globalThis as unknown as Record<string, SharedState | undefined>;

if (!globalState[stateKey]) {
  globalState[stateKey] = { sdk: undefined, ready: false, error: "" };
}

const shared = globalState[stateKey] as SharedState;

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function reportError(scope: string, error: unknown): void {
  console.error(`${LOG_PREFIX} ${scope}: ${describeError(error)}`);
}

const missingKeys = REQUIRED_KEYS.filter((key) => !process.env[key]);

if (!shared.sdk && missingKeys.length === 0) {
  try {
    const processor = new LangfuseSpanProcessor();
    const sdk = new NodeSDK({ spanProcessors: [processor] });

    sdk.start();
    shared.sdk = sdk;
    shared.processor = processor;
    shared.ready = true;
    shared.error = "";
  } catch (error) {
    // 初始化失败只降级为「不上报」，不能让扩展加载失败影响 Pi 本身。
    shared.error = describeError(error);
    reportError("sdk init failed", error);
  }
}

const enabled = Boolean(shared.ready);

const disabledReason = enabled
  ? ""
  : shared.error || `missing environment variables: ${missingKeys.join(", ")}`;

/** 先脱敏再截断，避免截断后的半个凭据逃过匹配。只处理明确选中的正文。 */
export function captureText(value: string, limit = 8000) {
  let text = value;
  const secrets = Object.entries(process.env)
    .filter(([key, value]) => /secret|token|password|api_?key|authorization/i.test(key) && value && value.length >= 4)
    .map(([, value]) => value as string).sort((a, b) => b.length - a.length);
  for (const secret of secrets) text = text.split(secret).join("[REDACTED]");
  text = text
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/g, "[REDACTED PRIVATE KEY]")
    .replace(/\b(?:sk|pk)-[A-Za-z0-9_-]{8,}/g, "[REDACTED]")
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9+/_=.-]+/gi, "$1 [REDACTED]")
    .replace(/((?:["']?)(?:[\w-]*(?:secret|token|password|api[_-]?key|authorization)[\w-]*)(?:["']?)\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;&}]+)/gi, "$1[REDACTED]")
    .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, "$1[REDACTED]@");
  return { text: text.slice(0, limit), originalLength: value.length, truncated: text.length > limit };
}

function textOf(message: any): string {
  if (typeof message?.content === "string") return message.content;
  return Array.isArray(message?.content)
    ? message.content.filter((block: any) => block?.type === "text").map((block: any) => String(block.text ?? "")).join("\n")
    : "";
}

/** 只统计文本长度，绝不保留正文。 */
function textLengthOf(message: any): number {
  if (typeof message?.content === "string") {
    return message.content.length;
  }

  if (!Array.isArray(message?.content)) {
    return 0;
  }

  let total = 0;
  for (const block of message.content) {
    if (block?.type === "text") {
      total += String(block.text ?? "").length;
    }
  }

  return total;
}

function toolCallCountOf(message: any): number {
  if (!Array.isArray(message?.content)) {
    return 0;
  }

  let count = 0;
  for (const block of message.content) {
    if (block?.type === "toolCall" || block?.type === "tool_call") {
      count++;
    }
  }

  return count;
}

function putNumber(target: Record<string, number>, key: string, value: unknown): void {
  if (typeof value === "number" && Number.isFinite(value)) {
    target[key] = value;
  }
}

/**
 * Pi 的 Usage 是 { input, output, cacheRead, cacheWrite, cacheWrite1h?, reasoning?, totalTokens,
 * cost: { input, output, cacheRead, cacheWrite, total } }。
 * 这里映射到 Langfuse 用量面板识别的规范键名，避免只显示成自定义字段。
 */
function usageDetailsOf(usage: any): Record<string, number> {
  const details: Record<string, number> = {};

  putNumber(details, "input", usage?.input);
  putNumber(details, "output", usage?.output);
  putNumber(details, "cache_read_input_tokens", usage?.cacheRead);
  putNumber(details, "cache_creation_input_tokens", usage?.cacheWrite);
  putNumber(details, "total", usage?.totalTokens);

  return details;
}

/** 成本单独走 costDetails，不塞进 metadata，Langfuse 才能参与费用统计。 */
function costDetailsOf(usage: any): Record<string, number> {
  const details: Record<string, number> = {};

  putNumber(details, "input", usage?.cost?.input);
  putNumber(details, "output", usage?.cost?.output);
  putNumber(details, "total", usage?.cost?.total);

  return details;
}

export default function langfuseObservability(pi: any): void {
  let rootSpan: any;
  let activeTurn: any;
  let activeGeneration: any;
  /** 只选取事件的 prompt，不读取 systemPrompt 或历史消息。 */
  let pendingPromptLength = 0;
  let pendingPrompt: ReturnType<typeof captureText> | undefined;
  let finalAnswer: ReturnType<typeof captureText> | undefined;
  let lastError: ReturnType<typeof captureText> | undefined;
  let sessionId: string | undefined;
  let promptLength = 0;
  let turnCount = 0;
  /** 一次用户请求内低层 agent run 的次数；自动重试会让它大于 1。 */
  let agentRunCount = 0;
  let traceStartedAt = 0;
  let turnStartedAt = 0;
  let pendingInput: { at: number; digest: string; source: string } | undefined;
  let promptDigest = "";
  let requestStartedAt: number | undefined;
  let responseHeadersAt: number | undefined;
  let firstDeltaAt: number | undefined;
  let firstTextAt: number | undefined;
  let requestTimingBasis = "unknown";
  let responseStatus: number | undefined;
  let providerWait: any;
  let responseStream: any;
  let beforeVisibleText: any;
  let visibleTextOutput: any;
  let cleanupSpan: any;

  const toolSpans = new Map<string, any>();

  const digest = (value: string) => createHash("sha256").update(value).digest("hex");

  function endSpan(span: any, at = Date.now()): void {
    try { span?.end(new Date(at)); } catch (error) { reportError("end timing span failed", error); }
  }

  function endCleanup(at = Date.now(), intermediate = false): void {
    try { cleanupSpan?.update({ metadata: { intermediate } }); } catch (error) { reportError("update cleanup failed", error); }
    endSpan(cleanupSpan, at);
    cleanupSpan = undefined;
  }

  function endGeneration(at = Date.now()): void {
    endSpan(providerWait, at);
    endSpan(beforeVisibleText, at);
    endSpan(visibleTextOutput, at);
    endSpan(responseStream, at);
    providerWait = responseStream = beforeVisibleText = visibleTextOutput = undefined;
    if (!activeGeneration) return;
    endSpan(activeGeneration, at);
    activeGeneration = undefined;
    requestStartedAt = responseHeadersAt = firstDeltaAt = firstTextAt = responseStatus = undefined;
  }

  function endTurn(): void {
    if (!activeTurn) return;
    try {
      activeTurn.end();
    } catch (error) {
      reportError("end turn failed", error);
    }
    activeTurn = undefined;
  }

  /** 未配对的工具 span 标记为 incomplete 后关闭，避免时间线上出现永不结束的节点。 */
  function endDanglingTools(): void {
    for (const [id, span] of toolSpans) {
      try {
        span.update({ output: { incomplete: true } });
        span.end();
      } catch (error) {
        reportError("end tool span failed", error);
      }
      toolSpans.delete(id);
    }
  }

  /** parent 为空表示创建根 span；任何上报失败都不得影响 Pi 的事件流。 */
  function safeStart(parent: any, name: string, attributes: any, type: string, at = Date.now()): any {
    try {
      // 工厂函数支持回填起点；显式传父 context，避免追加式记忆节点脱离本次 Trace。
      return startObservation(name, attributes, {
        asType: type as any,
        startTime: new Date(at),
        ...(parent ? { parentSpanContext: parent.otelSpan.spanContext() } : {}),
      });
    } catch (error) {
      reportError(`start observation failed (${name})`, error);
      return undefined;
    }
  }

  /** 只读本轮、同进程状态里的数字；旧状态和其他进程的召回不能冒充本轮耗时。 */
  function addPreparation(inputAt: number, agentAt: number): void {
    if (!rootSpan) return;
    const preparation = safeStart(rootSpan, "Input preparation", { metadata: { boundary: "Pi input to agent_start; not Telegram receipt" } }, "span", inputAt);
    if (!preparation) return;
    try {
      const agentDir = process.env.PI_CODING_AGENT_DIR;
      if (agentDir) {
        const status = JSON.parse(readFileSync(join(agentDir, "tmp", "memory-status.json"), "utf8"));
        const memory = status.mem0;
        const finished = Math.max(Date.parse(memory?.lastSuccessAt) || 0, Date.parse(memory?.lastFailureAt) || 0);
        const duration = memory?.totalDurationMs;
        if (status.memoryContext?.processId === process.pid && status.memoryContext?.mode === "automatic"
            && Number.isFinite(duration) && duration >= 0 && finished >= inputAt && finished <= agentAt
            && finished - duration >= inputAt) {
          const recall = safeStart(preparation, "Memory recall", { metadata: { durationMs: duration, basis: "current-input memory-status", reported: true, attribution: "time window and memory context PID; mem0 has no request ID", ok: memory.ok === true } }, "retriever", finished - duration);
          endSpan(recall, finished);
        }
      }
    } catch { /* 没有可靠的本轮状态时保留未知，不新增一次检索或读取正文。 */ }
    endSpan(preparation, agentAt);
  }

  function beginGeneration(model: any, basis: string, at: number): void {
    endGeneration(at);
    requestStartedAt = at;
    requestTimingBasis = basis;
    const parent = activeTurn || rootSpan;
    if (turnStartedAt && at >= turnStartedAt) {
      const preparation = safeStart(parent, "Model preparation", { metadata: { boundary: "turn_start to request boundary", basis } }, "span", turnStartedAt);
      endSpan(preparation, at);
    }
    activeGeneration = safeStart(parent, "Model response", {
      ...(typeof model?.id === "string" ? { model: model.id } : {}),
      metadata: { provider: model?.provider ?? "unknown", requestTimingBasis: basis },
    }, "generation", at);
    if (!activeGeneration) return;
    if (basis === "before_provider_request") {
      providerWait = safeStart(activeGeneration, "Provider response wait", { metadata: { boundary: "request prepared to response headers; includes transport and service wait" } }, "span", at);
    }
  }

  async function flushProcessor(): Promise<boolean> {
    try { await shared.processor?.forceFlush(); return true; }
    catch (error) { reportError("flush failed", error); return false; }
  }

  /**
   * settled 后单独量上报等待，根节点包含本次 await 的 flush。
   * 根和 flush 节点随后由正常批量导出发送；退出时再显式推送最后的节点。
   */
  async function closeTrace(output: Record<string, unknown>): Promise<void> {
    const settledAt = Date.now();
    endGeneration();
    endDanglingTools();
    endTurn();
    endCleanup(settledAt);
    const closingRoot = rootSpan;
    const startedAt = traceStartedAt;
    const result = { ...output, answer: finalAnswer, error: lastError };
    rootSpan = undefined;
    finalAnswer = undefined;
    lastError = undefined;
    agentRunCount = 0;
    traceStartedAt = 0;
    if (!closingRoot) { await flushProcessor(); return; }
    const flushAt = Date.now();
    const flush = safeStart(closingRoot, "Telemetry flush", {}, "span", flushAt);
    const ok = await flushProcessor();
    const finishedAt = Date.now();
    try {
      flush?.update({ output: { ok }, metadata: { durationMs: finishedAt - flushAt } });
      endSpan(flush, finishedAt);
      closingRoot.update({ output: { ...result, durationMs: finishedAt - startedAt, settledBeforeFlushMs: settledAt - startedAt, telemetryFlushMs: finishedAt - flushAt } });
      endSpan(closingRoot, finishedAt);
    } catch (error) { reportError("end root span failed", error); }
  }

  pi.on("session_start", (event: any, ctx: any) => {
    sessionId = ctx?.sessionManager?.getSessionId?.();
    // reason 还有 new / resume / fork，那些由 session_shutdown 收尾，无需在这里提示。
    if (event?.reason !== "startup" && event?.reason !== "reload") {
      return;
    }

    if (enabled) {
      ctx?.ui?.notify(
        `Langfuse tracing enabled (${process.env.LANGFUSE_BASE_URL}). Question and final answer captured (redacted, max 8000 chars).`,
        "info",
      );
    } else {
      ctx?.ui?.notify(`Langfuse tracing disabled: ${disabledReason}`, "error");
    }
  });

  pi.on("input", (event: any) => {
    if (!enabled || typeof event?.text !== "string") return;
    // 只保留摘要作本轮关联；不额外采集输入正文，未进入 agent 的输入不会创建 Trace。
    pendingInput = { at: Date.now(), digest: digest(event.text), source: event.source ?? "unknown" };
  });

  pi.on("before_agent_start", (event: any) => {
    const prompt = typeof event?.prompt === "string" ? event.prompt : "";
    pendingPromptLength = prompt.length;
    pendingPrompt = enabled ? captureText(prompt) : undefined;
    promptDigest = digest(prompt);
  });

  pi.on("agent_start", () => {
    if (!enabled) return;

    agentRunCount++;

    // 自动重试 / 压缩后会重新触发 agent_start；已有 Trace 时沿用，不新开一条。
    if (rootSpan) return;

    promptLength = pendingPromptLength;
    finalAnswer = undefined;
    lastError = undefined;
    turnCount = 0;
    const agentAt = Date.now();
    const input = pendingInput?.digest === promptDigest ? pendingInput : undefined;
    pendingInput = undefined;
    traceStartedAt = input?.at ?? agentAt;

    rootSpan = safeStart(
      undefined,
      "Pi agent request",
      {
        input: { promptLength, question: pendingPrompt },
        metadata: { source: "pi", promptLength, sessionId, contentPolicy: "question-final-answer-redacted-v1", inputTimingKnown: Boolean(input), inputSource: input?.source ?? "unknown", timingBoundary: "Pi input to this settled handler including flush; not Telegram physical receipt" },
      },
      "agent", traceStartedAt,
    );
    if (input) addPreparation(input.at, agentAt);
    pendingPrompt = undefined;
  });

  pi.on("turn_start", (event: any) => {
    if (!enabled || !rootSpan) return;

    // 上一轮或上一段响应没正常收尾时先关掉，保证同一时刻只有一个活动子节点。
    endGeneration();
    endTurn();
    endCleanup(Date.now(), true);
    turnStartedAt = Date.now();

    finalAnswer = undefined;
    turnCount++;

    const runTurnIndex = Number.isFinite(event?.turnIndex) ? Number(event.turnIndex) : undefined;

    activeTurn = safeStart(
      rootSpan,
      `Turn ${turnCount}`,
      {
        metadata: {
          turnIndex: turnCount,
          runTurnIndex,
          agentRun: agentRunCount,
        },
      },
      "chain",
    );
  });

  pi.on("before_provider_request", (_event: any, ctx: any) => {
    if (!enabled || !rootSpan) return;
    // 不读取 payload，也不返回替换值，完全沿用原请求。
    beginGeneration(ctx?.model, "before_provider_request", Date.now());
  });

  pi.on("after_provider_response", (event: any) => {
    if (!enabled || !activeGeneration || responseHeadersAt !== undefined) return;
    responseHeadersAt = Date.now();
    responseStatus = Number.isInteger(event?.status) ? event.status : undefined;
    endSpan(providerWait, responseHeadersAt);
    providerWait = undefined;
    responseStream = safeStart(activeGeneration, "Response stream", {}, "span", responseHeadersAt);
    beforeVisibleText = safeStart(responseStream, "Stream before visible text", {}, "span", responseHeadersAt);
  });

  pi.on("message_start", (event: any) => {
    if (!enabled || !rootSpan) return;

    const message = event?.message;
    // 模型子节点只保留统计与错误；最终正文在请求根节点记录。
    if (message?.role !== "assistant") return;

    if (!activeGeneration) {
      const now = Date.now();
      const usableTimestamp = Number.isFinite(message.timestamp) && message.timestamp >= turnStartedAt && message.timestamp <= now;
      beginGeneration({ id: message.model, provider: message.provider }, usableTimestamp ? "assistant_timestamp_fallback" : "message_start_fallback", usableTimestamp ? message.timestamp : now);
    }
    try { activeGeneration?.update({ model: message.model, metadata: { provider: message.provider ?? "unknown" } }); }
    catch (error) { reportError("update generation model failed", error); }
  });

  pi.on("message_update", (event: any) => {
    if (!enabled || !activeGeneration || requestStartedAt === undefined) return;
    const delta = event?.assistantMessageEvent;
    if (!["thinking_delta", "text_delta", "toolcall_delta"].includes(delta?.type) || typeof delta.delta !== "string" || !delta.delta.trim()) return;
    const at = Date.now();
    if (firstDeltaAt === undefined) {
      firstDeltaAt = at;
      try { activeGeneration.update({ completionStartTime: new Date(at) }); }
      catch (error) { reportError("update first delta failed", error); }
    }
    if (delta.type === "text_delta" && firstTextAt === undefined) {
      firstTextAt = at;
      endSpan(beforeVisibleText, at);
      beforeVisibleText = undefined;
      visibleTextOutput = safeStart(responseStream || activeGeneration, "Visible text output", {}, "span", at);
    }
  });

  pi.on("message_end", (event: any) => {
    if (!enabled) return;

    const message = event?.message;
    if (message?.role !== "assistant" || !activeGeneration) return;

    const metadata: Record<string, unknown> = {
      provider: message.provider ?? "unknown",
      model: message.model ?? "unknown",
      responseModel: message.responseModel ?? message.model ?? "unknown",
      stopReason: message.stopReason ?? "unknown",
      requestTimingBasis,
      httpStatus: responseStatus ?? null,
      requestToHeadersMs: responseHeadersAt === undefined || requestStartedAt === undefined ? null : responseHeadersAt - requestStartedAt,
      firstStreamDeltaMs: firstDeltaAt === undefined || requestStartedAt === undefined ? null : firstDeltaAt - requestStartedAt,
      firstTextLatencyMs: firstTextAt === undefined || requestStartedAt === undefined ? null : firstTextAt - requestStartedAt,
    };

    if (message.errorMessage) {
      lastError = captureText(String(message.errorMessage), 1000);
      metadata.errorMessage = lastError;
    }

    if (toolCallCountOf(message) === 0 && message.stopReason === "stop") {
      finalAnswer = captureText(textOf(message));
    }

    const update: any = {
      model: typeof message.model === "string" ? message.model : undefined,
      level: message.errorMessage || message.stopReason === "error" ? "ERROR" : "DEFAULT",
      output: {
        textLength: textLengthOf(message),
        toolCallCount: toolCallCountOf(message),
      },
      metadata,
    };

    const usageDetails = usageDetailsOf(message.usage);
    if (Object.keys(usageDetails).length > 0) {
      update.usageDetails = usageDetails;
    }

    const costDetails = costDetailsOf(message.usage);
    if (Object.keys(costDetails).length > 0) {
      update.costDetails = costDetails;
    }

    try {
      activeGeneration.update(update);
    } catch (error) {
      reportError("update generation failed", error);
    }

    const at = Date.now();
    endGeneration(at);
    if (toolCallCountOf(message) === 0 && message.stopReason !== "toolUse") {
      endCleanup(at, true);
      cleanupSpan = safeStart(rootSpan, "Post-response cleanup", { metadata: { boundary: "message_end to agent_settled; includes memory and other extensions" } }, "span", at);
    }
  });

  pi.on("tool_execution_start", (event: any) => {
    if (!enabled || !rootSpan) return;

    const parent = activeTurn || rootSpan;
    const id = String(event?.toolCallId ?? "");
    const toolName = typeof event?.toolName === "string" ? event.toolName : "unknown";

    // 同一 toolCallId 重复出现时先关掉旧 span，避免残留。
    const previous = toolSpans.get(id);
    if (previous) {
      try {
        previous.end();
      } catch (error) {
        reportError("end duplicate tool span failed", error);
      }
      toolSpans.delete(id);
    }

    const span = safeStart(
      parent,
      `Tool: ${toolName}`,
      {
        input: { toolName },
        metadata: { toolCallId: id, toolName },
      },
      "tool",
    );

    if (span) {
      toolSpans.set(id, span);
    }
  });

  pi.on("tool_execution_end", (event: any) => {
    if (!enabled) return;

    const id = String(event?.toolCallId ?? "");
    const span = toolSpans.get(id);
    if (!span) return;

    try {
      span.update({
        output: {
          toolName: typeof event?.toolName === "string" ? event.toolName : "unknown",
          isError: Boolean(event?.isError),
        },
      });
      span.end();
    } catch (error) {
      reportError("update tool span failed", error);
    }

    toolSpans.delete(id);
  });

  pi.on("turn_end", (event: any) => {
    if (!enabled || !activeTurn) return;

    const toolResults = Array.isArray(event?.toolResults) ? event.toolResults : [];

    try {
      activeTurn.update({
        output: {
          toolResultCount: toolResults.length,
          toolErrorCount: toolResults.filter((result: any) => Boolean(result?.isError)).length,
        },
        metadata: { turnIndex: turnCount },
      });
      activeTurn.end();
    } catch (error) {
      reportError("update turn failed", error);
    }

    activeTurn = undefined;
  });

  // 收尾点：Pi 已确认不会再有自动重试、压缩续跑或排队消息。
  pi.on("agent_settled", async () => {
    if (!enabled) return;

    await closeTrace({
      turnCount,
      agentRunCount,
      durationMs: traceStartedAt ? Date.now() - traceStartedAt : 0,
    });
  });

  // 退出、/new、/resume、/fork 都会触发；运行中途离开时尽量把已产生的 span 发出去。
  pi.on("session_shutdown", async () => {
    if (!enabled) return;

    const hadRoot = Boolean(rootSpan);
    await closeTrace({
      turnCount,
      agentRunCount,
      durationMs: traceStartedAt ? Date.now() - traceStartedAt : 0,
      shutdown: true,
    });
    // 正常回合由定时批量导出根节点；退出路径确保最后的根和 flush 节点也已送出。
    if (hadRoot) await flushProcessor();
    pendingInput = undefined;
  });
}
