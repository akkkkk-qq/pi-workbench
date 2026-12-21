// Jev recall gate — 仅决定 before_agent_start 是否运行自动 mem0 语义召回。
// 不替代检索、查询生成、显式 memory_search，也不授予任何执行权限。

/**
 * Jev 只能通过固定 profile 访问；端点/模型/密钥环境变量三者绑定，不允许拼装。
 * vercel-gateway 是官方的 TypeSafe 兼容端点，仅换 base URL 与密钥，请求/响应 schema 相同。
 */
export const JEV_PROFILES = {
  typesafe: {
    endpoint: "https://api.typesafe.ai/v1/systemone",
    model: "jev-latest",
    apiKeyEnv: "TYPESAFE_API_KEY",
  },
  "vercel-gateway": {
    endpoint: "https://ai-gateway.vercel.sh/typesafe/v1/systemone",
    model: "typesafe-ai/jev",
    apiKeyEnv: "AI_GATEWAY_API_KEY",
  },
} as const;

export type JevProvider = keyof typeof JEV_PROFILES;
export const JEV_PROVIDERS = Object.keys(JEV_PROFILES) as JevProvider[];

/** 默认 profile（TypeSafe 直连），保持原有契约与文档不变。 */
export const JEV_ENDPOINT = JEV_PROFILES.typesafe.endpoint;
export const JEV_MODEL = JEV_PROFILES.typesafe.model;
export const RECALL_TARGETS = [
  "none",
  "long_term_memory",
  "session_history",
  "knowledge_base",
  "live_task_state",
] as const;

export type RecallTarget = typeof RECALL_TARGETS[number];
export type RecallGateMode = "off" | "shadow" | "active";

export interface RecallGateConfig {
  provider: JevProvider;
  mode: RecallGateMode;
  timeoutMs: number;
  skipChoiceConfidence: number;
  skipNeedsSemanticRecall: number;
  /** 配置解析失败时由 loadMemoryConfig 设置；运行时必须 fail-open。 */
  configError?: string;
}

export interface RecallGateInput {
  prompt: string;
  hasLaneB: boolean;
}

export interface RecallGateDecision {
  recall: boolean;
  mode: RecallGateMode;
  decision: "recall" | "skip";
  reason: string;
  durationMs: number;
  target?: RecallTarget;
  confidence?: number;
  noul?: number;
  forced: boolean;
  failOpen: boolean;
  wouldRecall?: boolean;
  wouldSkip?: boolean;
  activeSkip: boolean;
  errorClass?: RecallGateErrorClass;
}

export type RecallGateErrorClass =
  | "config-invalid"
  | "missing-key"
  | "timeout"
  | "cancelled"
  | "network"
  | "http-other"
  | "http-4xx"
  | "http-429"
  | "http-5xx"
  | "parse-error";

export type JevTransport = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

interface ParsedJevDecision {
  target: RecallTarget;
  confidence: number;
  noul: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function unit(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
}

function redactPotentialSecrets(value: string): string {
  let text = value;
  const sensitiveName = /(key|token|secret|password|authorization|credential)/i;
  for (const [name, secret] of Object.entries(process.env)) {
    if (!secret || secret.length < 6 || !sensitiveName.test(name)) continue;
    text = text.split(secret).join("[REDACTED]");
  }
  return text
    .replace(/(Authorization\s*[:=]?\s*(?:Bearer\s+)?)[^\s,;"'}]+/gi, "$1[REDACTED]")
    .replace(/((?:api[_-]?key|token|secret|password|credential)\s*[:=]\s*)[^\s,;"'}]+/gi, "$1[REDACTED]")
    .replace(/\b(?:sk-(?:proj-)?[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[A-Z0-9]{16})\b/g, "[REDACTED]")
    .replace(/\b\d{8,12}:[A-Za-z0-9_-]{30,}\b/g, "[REDACTED]");
}

/**
 * 只提取当前用户自己的正文供 Jev 判断。不得把引用/转发正文、附件路径、Telegram/时间元数据或凭据送出。
 * 此函数不改变 mem0 自身的查询构造；它仅定义 Jev 的最小数据边界。
 */
export function sanitizeJevState(prompt: string): string {
  const text = String(prompt ?? "").replace(/\r\n?/g, "\n");
  const kept: string[] = [];
  for (const rawLine of text.split("\n")) {
    let line = rawLine.trim();
    // 当前 Telegram surface 标记可能带 thread/guest 属性；只移除标记，保留同一行的用户正文。
    line = line.replace(/^\[telegram(?:\|[^\]]*)?\]\s*/i, "").trim();
    if (!line) continue;
    // pi-telegram 的这些块都不是当前用户自有正文。块后的路径、转录、引用或转发内容也一并丢弃。
    if (/^\[(?:attachments?|outputs?|reply|forward)(?:\||\]|:)/i.test(line)) break;
    if (/^\[(?:time|date|chat|message|from|sender|metadata)(?:\||\]|:)/i.test(line)) continue;
    if (/^\[(?:file|photo|image|video|audio|voice|document)(?:\||\]|:)/i.test(line)) break;
    if (/^(?:forwarded message|begin forwarded message|转发消息|引用消息)\b/i.test(line)) break;
    if (/^>/.test(line)) continue;
    // 独立附件路径、file:// URL、Windows/UNC/Unix 绝对路径不进入 state。
    if (/^(?:file:\/\/|[a-z]:[\\/]|\\\\|\/(?:home|users|tmp|var|mnt|storage)\/)/i.test(line)) continue;
    kept.push(line);
  }
  return redactPotentialSecrets(kept.join(" ").replace(/\s+/g, " ").trim()).slice(0, 120);
}

/** 高精度正向规则：只会强制召回，绝不据此自动 skip。 */
export function hasExplicitRecallIntent(prompt: string): boolean {
  const text = String(prompt ?? "").replace(/^\[telegram\]\s*/gim, " ").trim();
  if (!text) return false;
  return /(?:\b(?:memory_search|session_search)\b|\/(?:memory-search|pi-search)\b|长期记忆|跨会话|记忆库|你还记得|还记得我|记得我(?:的|曾|之前)|从(?:之前|过去|上次)的?(?:对话|会话)|之前(?:聊过|说过|提过|告诉过你)|上次(?:聊|说|提)的|历史(?:对话|会话|记录)里|(?:查|搜|找|回顾).{0,8}(?:历史|聊天记录|会话记录|以前的对话|之前的对话)|remember\s+(?:what|that|my)|long[- ]term\s+memory|previous\s+(?:chat|conversation|session)|(?:search|check|review|look\s+up).{0,20}(?:chat|conversation|session)\s+history|earlier\s+conversation|past\s+chats?)/i.test(text);
}

function localRecallDecision(
  mode: RecallGateMode,
  reason: string,
  options: { forced?: boolean; failOpen?: boolean; errorClass?: RecallGateErrorClass } = {},
): RecallGateDecision {
  return {
    recall: true,
    mode,
    decision: "recall",
    reason,
    durationMs: 0,
    forced: options.forced === true,
    failOpen: options.failOpen === true,
    activeSkip: false,
    errorClass: options.errorClass,
  };
}

function failOpenDecision(
  mode: RecallGateMode,
  reason: string,
  errorClass: RecallGateErrorClass,
  started: number,
): RecallGateDecision {
  return {
    recall: true,
    mode,
    decision: "recall",
    reason,
    durationMs: Date.now() - started,
    forced: false,
    failOpen: true,
    activeSkip: false,
    errorClass,
  };
}

function parseProbabilities(value: unknown): Record<RecallTarget, number> | null {
  if (!isRecord(value) || Object.keys(value).length !== RECALL_TARGETS.length) return null;
  const out = {} as Record<RecallTarget, number>;
  let sum = 0;
  for (const target of RECALL_TARGETS) {
    if (!unit(value[target])) return null;
    out[target] = value[target];
    sum += value[target];
  }
  if (Object.keys(value).some((key) => !RECALL_TARGETS.includes(key as RecallTarget))) return null;
  if (Math.abs(sum - 1) > 1e-4) return null;
  return out;
}

/** 严格按 TypeSafe REST schema 解析；任何缺失、别名、未知选项或越界数值都 fail-open。 */
export function parseJevResponse(value: unknown): ParsedJevDecision | null {
  if (!isRecord(value) || !isRecord(value.answers)) return null;
  const keys = Object.keys(value.answers);
  if (keys.length !== 2 || !keys.includes("recall_target") || !keys.includes("needs_semantic_recall")) return null;
  const choice = value.answers.recall_target;
  const need = value.answers.needs_semantic_recall;
  if (!isRecord(choice) || choice.type !== "choice") return null;
  const target = choice.choice;
  if (typeof target !== "string" || !RECALL_TARGETS.includes(target as RecallTarget)) return null;
  if (!unit(choice.confidence)) return null;
  const probabilities = parseProbabilities(choice.probabilities);
  if (!probabilities) return null;
  if (probabilities[target as RecallTarget] + 1e-12 < Math.max(...Object.values(probabilities))) return null;
  if (!isRecord(need) || need.type !== "noul" || !unit(need.noul)) return null;
  return { target: target as RecallTarget, confidence: choice.confidence, noul: need.noul };
}

function requestBody(state: string, model: string): Record<string, unknown> {
  return {
    model,
    state,
    questions: {
      recall_target: {
        type: "choice",
        instructions: "Which single retained-context source is most needed to answer the current user message?",
        criteria: {
          none: "The message can be handled without retained or external context.",
          long_term_memory: "Stable user preferences or facts remembered across conversations are needed.",
          session_history: "Details from an earlier conversation or session are needed.",
          knowledge_base: "A saved reference article, document, or knowledge-base item is needed.",
          live_task_state: "Authoritative current task status, runner evidence, or another live state source is needed.",
        },
      },
      needs_semantic_recall: {
        type: "noul",
        instructions: "Does answering this message require semantic search over retained long-term memory or prior-session context?",
        criteria: {
          true: "Semantic recall is needed or the message depends on prior retained context.",
          false: "The current message can be handled without semantic recall.",
        },
      },
    },
  };
}

function invalidRuntimeConfig(cfg: RecallGateConfig): boolean {
  return !(cfg.provider in JEV_PROFILES) ||
    (cfg.mode !== "off" && cfg.mode !== "shadow" && cfg.mode !== "active") ||
    !Number.isInteger(cfg.timeoutMs) || cfg.timeoutMs < 1 || cfg.timeoutMs > 1_500 ||
    !unit(cfg.skipChoiceConfidence) || !unit(cfg.skipNeedsSemanticRecall);
}

/**
 * 评估一次自动召回。异常和不确定性一律 fail-open；不重试。
 * gate 的耗时发生在 mem0 预算开始之前，因此不会侵占 recall.budgetMs。
 */
export async function evaluateRecallGate(
  cfg: RecallGateConfig,
  input: RecallGateInput,
  transport: JevTransport = globalThis.fetch,
): Promise<RecallGateDecision> {
  if (cfg.configError || invalidRuntimeConfig(cfg)) {
    const mode = cfg.mode === "shadow" || cfg.mode === "active" ? cfg.mode : "off";
    return localRecallDecision(mode, "config-invalid", { failOpen: true, errorClass: "config-invalid" });
  }
  if (cfg.mode === "off") return localRecallDecision(cfg.mode, "mode-off");
  if (hasExplicitRecallIntent(input.prompt)) {
    return localRecallDecision(cfg.mode, "explicit-recall-intent", { forced: true });
  }

  const state = sanitizeJevState(input.prompt);
  if (!state) {
    return localRecallDecision(cfg.mode, input.hasLaneB ? "lane-a-empty-lane-b-present" : "empty-user-state", { forced: true });
  }
  const profile = JEV_PROFILES[cfg.provider];
  const apiKey = process.env[profile.apiKeyEnv];
  if (!apiKey) {
    // 只报环境变量名，不回退到另一个 provider 的密钥（避免把 A 的凭据发给 B）。
    return localRecallDecision(cfg.mode, `missing-key:${profile.apiKeyEnv}`, { failOpen: true, errorClass: "missing-key" });
  }

  const started = Date.now();
  const controller = new AbortController();
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  try {
    const timeout = new Promise<never>((_resolve, reject) => {
      timeoutHandle = setTimeout(() => {
        timedOut = true;
        controller.abort();
        reject(Object.assign(new Error("Jev gate timed out"), { gateTimeout: true }));
      }, cfg.timeoutMs);
    });
    const response = await Promise.race([
      transport(profile.endpoint, {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(requestBody(state, profile.model)),
        signal: controller.signal,
      }),
      timeout,
    ]);
    if (!response.ok) {
      const errorClass: RecallGateErrorClass = response.status === 429
        ? "http-429"
        : response.status >= 500
          ? "http-5xx"
          : response.status >= 400
            ? "http-4xx"
            : "http-other";
      return failOpenDecision(cfg.mode, `http-${response.status}`, errorClass, started);
    }
    let raw: unknown;
    try {
      // 读取/解析响应体也受同一个总超时约束；不能让已返回 headers 的慢响应绕过 deadline。
      raw = await Promise.race([response.json(), timeout]);
    } catch (error) {
      const e = error as Error & { gateTimeout?: boolean };
      if (timedOut || e.gateTimeout || e.name === "AbortError") throw error;
      return failOpenDecision(cfg.mode, "response-json-invalid", "parse-error", started);
    }
    const parsed = parseJevResponse(raw);
    if (!parsed) return failOpenDecision(cfg.mode, "response-schema-invalid", "parse-error", started);

    const candidateSkip = parsed.target === "none" &&
      parsed.confidence >= cfg.skipChoiceConfidence &&
      parsed.noul <= cfg.skipNeedsSemanticRecall;
    const durationMs = Date.now() - started;
    if (cfg.mode === "active" && candidateSkip) {
      return {
        recall: false,
        mode: cfg.mode,
        decision: "skip",
        reason: "active-high-confidence-none",
        durationMs,
        ...parsed,
        forced: false,
        failOpen: false,
        wouldRecall: false,
        wouldSkip: true,
        activeSkip: true,
      };
    }
    return {
      recall: true,
      mode: cfg.mode,
      decision: "recall",
      reason: cfg.mode === "shadow"
        ? (candidateSkip ? "shadow-would-skip" : "shadow-would-recall")
        : "jev-requires-recall",
      durationMs,
      ...parsed,
      forced: false,
      failOpen: false,
      wouldRecall: !candidateSkip,
      wouldSkip: candidateSkip,
      activeSkip: false,
    };
  } catch (error) {
    const e = error as Error & { gateTimeout?: boolean; name?: string; code?: string };
    const errorClass: RecallGateErrorClass = timedOut || e.gateTimeout
      ? "timeout"
      : e.name === "AbortError"
        ? "cancelled"
        : "network";
    return failOpenDecision(cfg.mode, errorClass, errorClass, started);
  } finally {
    if (timeoutHandle) clearTimeout(timeoutHandle);
  }
}
