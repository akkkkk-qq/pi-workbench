// context-budget — 面向响应速度的提前压缩（2026-10-25）。
// 背景：上游 Pi 的自动压缩按“防爆仓”校准：contextTokens > contextWindow - reserveTokens
// （100 万 - 16384 ≈ 98.4 万 token）才触发；而主 Pi 的单轮延迟在几十万 token 时已明显恶化
// （2026-10-24 实测约 32.5 万 token 时协调单轮中位 ~74s）。本扩展在 agent_settled（回复已发出、
// 本轮结束）按可配置预算（当前 25.6 万）提前触发 Pi 原生压缩（ctx.compact）。
// 不改上游 reserveTokens——它同时决定摘要生成预算（0.8×reserveTokens），调大会破坏摘要质量。
//
// 安全边界：
// - 仅在 isIdle() 且无排队消息时触发，绝不打断进行中的流式回复或排队消息；
// - getContextUsage().tokens 为 null（刚压缩完、尚无下一轮响应）时跳过，天然防止连环触发；
// - 已触发的压缩在 onComplete/onError 落地前不再重复触发；
// - 决策与结果写 tmp/context-budget-status.json（同目录临时文件 + 原子替换），可观察不静默；
// - 失败后冷却五分钟；诊断仅记录计数和状态，不保存摘要或服务错误原文。
//
// 记忆扩展从完整 session entries 恢复快照；压缩不删除原历史。摘要语义仍需真实使用观察。

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { nowIso, piDir, sanitizeError, writeStatus } from "../lib/memory-runtime.ts";
import { ROLLING_RECAP_COMPACT_INSTRUCTIONS, saveRollingRecap } from "../lib/rolling-recap.ts";

interface BudgetConfig {
  enabled: boolean;
  triggerTokens: number;
}

// 默认 25.6 万（256k）：压缩后基底约 2 万（keepRecentTokens）+ 系统提示与记忆快照数千，
// 在 1M 窗口下仍留约 70 万缓冲；比 96k 降低压缩频次，但单轮延迟更高，按实测再调。
const DEFAULTS: BudgetConfig = { enabled: true, triggerTokens: 262_144 };

function loadConfig(): BudgetConfig {
  const path = join(piDir(), "context-budget.json");
  try {
    if (!existsSync(path)) return { ...DEFAULTS, enabled: false };
    const raw = JSON.parse(readFileSync(path, "utf8")) as { enabled?: unknown; triggerTokens?: unknown };
    return {
      enabled: raw.enabled === true && Number.isSafeInteger(raw.triggerTokens) && Number(raw.triggerTokens) >= 32_000,
      triggerTokens: Number(raw.triggerTokens) > 0 ? Number(raw.triggerTokens) : DEFAULTS.triggerTokens,
    };
  } catch {
    // 配置损坏时停用额外模型调用，原生容量保护不变。
    return { ...DEFAULTS, enabled: false };
  }
}

function record(entry: Record<string, unknown>): void {
  try {
    const dir = join(piDir(), "tmp");
    mkdirSync(dir, { recursive: true });
    const final = join(dir, "context-budget-status.json");
    const temp = `${final}.tmp-${process.pid}`;
    writeFileSync(temp, JSON.stringify({ at: new Date().toISOString(), ...entry }, null, 1), "utf8");
    renameSync(temp, final); // 原子替换：读方永远看到完整 JSON，不会读到半截
  } catch {
    // 状态落盘失败不阻断压缩链路本身。
  }
}

function persistRollingRecap(input: {
  summary?: unknown;
  reason?: string;
  sessionId?: string | null;
  tokensBefore?: number | null;
}): void {
  if (typeof input.summary !== "string" || !input.summary.trim()) return;
  try {
    const { record } = saveRollingRecap(piDir(), {
      summary: input.summary,
      reason: input.reason ?? "compact",
      sessionId: input.sessionId ?? null,
      tokensBefore: input.tokensBefore ?? null,
    });
    writeStatus("rollingRecap", {
      ok: true,
      state: "ok",
      lastSuccessAt: nowIso(),
      reason: record.reason,
      structured: record.structured,
      sectionsPresent: record.sectionsPresent,
      tokensBefore: record.tokensBefore ?? undefined,
      summaryHash: record.summaryHash,
      detail: record.structured
        ? `已落盘 6 段接力（${record.sectionsPresent}/6 段，reason=${record.reason}）`
        : `已落盘非结构化压缩摘要（reason=${record.reason}）`,
    });
  } catch (error) {
    writeStatus("rollingRecap", {
      ok: false,
      state: "degraded",
      lastFailureAt: nowIso(),
      errorClass: "rolling-recap-write-error",
      detail: sanitizeError(error, 200),
    });
  }
}

function evaluate(ctx: ExtensionContext, state: { inFlight: boolean; retryAfter: number; active: boolean }): void {
  const cfg = loadConfig();
  if (!cfg.enabled || Date.now() < state.retryAfter) return;
  const usage = ctx.getContextUsage();
  if (!usage || usage.tokens == null || !Number.isFinite(usage.tokens)) return;
  if (usage.tokens <= cfg.triggerTokens) return;
  if (!ctx.isIdle() || ctx.hasPendingMessages()) {
    record({ action: "skipped-busy", tokens: usage.tokens, triggerTokens: cfg.triggerTokens });
    return;
  }
  if (state.inFlight) {
    record({ action: "skipped-in-flight", tokens: usage.tokens, triggerTokens: cfg.triggerTokens });
    return;
  }
  state.inFlight = true;
  record({ action: "compact-triggered", tokens: usage.tokens, triggerTokens: cfg.triggerTokens });
  try { ctx.compact({
    customInstructions: ROLLING_RECAP_COMPACT_INSTRUCTIONS,
    onComplete: (result) => {
      if (!state.active) return;
      state.inFlight = false;
      record({ action: "compact-done", tokensBefore: result.tokensBefore });
      persistRollingRecap({
        summary: (result as { summary?: unknown } | null)?.summary,
        reason: "context-budget",
        sessionId: ctx.sessionManager?.getSessionId?.() ?? null,
        tokensBefore: typeof result?.tokensBefore === "number" ? result.tokensBefore : null,
      });
    },
    onError: () => {
      if (!state.active) return;
      state.inFlight = false;
      state.retryAfter = Date.now() + 300_000;
      record({ action: "compact-failed", retryAfter: state.retryAfter });
    },
  }); } catch {
    state.inFlight = false;
    state.retryAfter = Date.now() + 300_000;
    record({ action: "compact-failed", retryAfter: state.retryAfter });
  }
}

export default async function (pi: { on: (event: string, handler: (event: unknown, ctx: ExtensionContext) => void) => void }): Promise<void> {
  if (process.env.PI_AGENT_WORKSPACE_ROLE !== "main") return;
  let state = { inFlight: false, retryAfter: 0, active: true };
  let timer: ReturnType<typeof setImmediate> | undefined;
  const reset = () => {
    state.active = false;
    if (timer) clearImmediate(timer);
    timer = undefined;
    state = { inFlight: false, retryAfter: 0, active: true };
  };
  pi.on("session_start", () => {
    reset();
    record({ action: "loaded", enabled: loadConfig().enabled, triggerTokens: loadConfig().triggerTokens });
  });
  pi.on("session_switch", reset);
  pi.on("session_shutdown", () => { reset(); state.active = false; });
  // 捕获所有来源的压缩完成事件（手动 /compact、原生阈值、溢出恢复或提前压缩），
  // 依靠 summaryHash 去重避免与 onComplete 重复落盘。
  pi.on("session_compact", (event, ctx) => {
    if (!state.active) return;
    const e = event as { compactionEntry?: { summary?: unknown; tokensBefore?: unknown }; reason?: unknown } | null;
    persistRollingRecap({
      summary: e?.compactionEntry?.summary,
      reason: typeof e?.reason === "string" ? e.reason : "session-compact",
      sessionId: ctx?.sessionManager?.getSessionId?.() ?? null,
      tokensBefore: typeof e?.compactionEntry?.tokensBefore === "number" ? e.compactionEntry.tokensBefore : null,
    });
  });
  // 下一事件循环重新检查忙碌与排队状态，让同批结束钩子先完成。
  pi.on("agent_settled", (_event, ctx) => {
    if (!state.active || timer || state.inFlight) return;
    timer = setImmediate(() => {
      timer = undefined;
      try { evaluate(ctx, state); }
      catch { record({ action: "evaluate-failed" }); }
    });
  });
}
