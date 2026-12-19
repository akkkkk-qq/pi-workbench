/**
 * 极简派活配置解析。
 *
 * 读取 workbench.json 中的可选 `dispatch` 段，与现有 `execution` 字段完全独立，
 * 避免影响既有容量配置与历史测试。缺省未配置时默认不接管旧入口。
 */
import { existsSync, readFileSync } from "node:fs";
import { SIMPLE_WORKER_KINDS, type SimpleWorkerKind } from "./herdr.ts";

export type LegacyToolsVisibility = "all" | "readonly" | "none";
export type SimpleWatchMode = "wait" | "poll";
export type SimpleExecutionMode = "interactive" | "headless";

export interface SimpleDispatchPolicy {
  readonly enabled: boolean;
  readonly legacyTools: LegacyToolsVisibility;
  readonly workers: {
    readonly coding: SimpleWorkerKind;
    readonly general: SimpleWorkerKind;
  };
  readonly fallback: readonly SimpleWorkerKind[];
  readonly defaultWorktree: boolean;
  /** 未显式指定 mode 且未点名已有 Herdr 常驻窗格时的默认执行方式（代码默认 interactive 兼容历史测试，配置可设 headless）。 */
  readonly defaultMode?: SimpleExecutionMode;
  /** 无头执行单轮超时（毫秒，默认 15 分钟）。 */
  readonly headlessTimeoutMs?: number;
  readonly pollMs: number;
  readonly maxConcurrent: number;
  /** 监控模式：wait=基于 herdr agent wait 的事件监听（默认）；poll=回滚为周期轮询。 */
  readonly watchMode?: SimpleWatchMode;
  /** wait 模式下的低频兜底对账间隔（毫秒，默认 60s）。 */
  readonly reconcileMs?: number;
  /** DB-only 租约心跳续期间隔（毫秒；缺省按 leaseTtlMs/3 自动计算且不超过 20s）。 */
  readonly leaseRenewMs?: number;
  /** 单次 herdr agent wait 切片超时（毫秒，默认 60s）。 */
  readonly waitTimeoutMs?: number;
}

export const DEFAULT_SIMPLE_DISPATCH_POLICY: SimpleDispatchPolicy = {
  enabled: false,
  legacyTools: "all",
  workers: { coding: "claude", general: "agy" },
  fallback: ["codex", "pi"],
  defaultWorktree: false,
  defaultMode: "interactive",
  headlessTimeoutMs: 900_000,
  pollMs: 5_000,
  maxConcurrent: 4,
  watchMode: "wait",
  reconcileMs: 60_000,
  waitTimeoutMs: 60_000,
};

function isWorkerKind(value: unknown): value is SimpleWorkerKind {
  return typeof value === "string" && (SIMPLE_WORKER_KINDS as readonly string[]).includes(value);
}

function asObject(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${label} 必须是 JSON 对象`);
  }
  return value as Record<string, unknown>;
}

/** 读取极简派活策略；文件不存在或未声明 `dispatch` 时返回保守默认值。 */
export function readSimpleDispatchPolicy(configPath: string): SimpleDispatchPolicy {
  const envMode = process.env.PI_AGENT_DISPATCH_MODE?.trim();
  if (envMode === "legacy") return DEFAULT_SIMPLE_DISPATCH_POLICY;
  if (!existsSync(configPath)) return DEFAULT_SIMPLE_DISPATCH_POLICY;
  const root = asObject(JSON.parse(readFileSync(configPath, "utf8")), "workbench 配置");
  if (!("dispatch" in root) || root.dispatch === undefined) return DEFAULT_SIMPLE_DISPATCH_POLICY;
  const raw = asObject(root.dispatch, "dispatch 配置");
  const mode = envMode === "simple" ? "simple" : (raw.mode ?? "simple");
  if (mode !== "simple" && mode !== "legacy") {
    throw new Error("dispatch.mode 仅支持 simple 或 legacy");
  }
  const enabled = mode === "simple";
  const legacyTools = (raw.legacyTools ?? (enabled ? "readonly" : "all")) as unknown;
  if (legacyTools !== "all" && legacyTools !== "readonly" && legacyTools !== "none") {
    throw new Error("dispatch.legacyTools 仅支持 all、readonly 或 none");
  }
  let coding: SimpleWorkerKind = "claude";
  let general: SimpleWorkerKind = "agy";
  if (raw.workers !== undefined) {
    const workers = asObject(raw.workers, "dispatch.workers");
    if (workers.coding !== undefined) {
      if (!isWorkerKind(workers.coding)) throw new Error(`dispatch.workers.coding 不支持：${String(workers.coding)}`);
      coding = workers.coding;
    }
    if (workers.general !== undefined) {
      if (!isWorkerKind(workers.general)) throw new Error(`dispatch.workers.general 不支持：${String(workers.general)}`);
      general = workers.general;
    }
  }
  let fallback: SimpleWorkerKind[] = ["codex", "pi"];
  if (raw.fallback !== undefined) {
    if (!Array.isArray(raw.fallback) || raw.fallback.some((item) => !isWorkerKind(item))) {
      throw new Error(`dispatch.fallback 须为支持的 Worker 类型数组：${SIMPLE_WORKER_KINDS.join(", ")}`);
    }
    fallback = [...raw.fallback];
  }
  const defaultWorktree = raw.defaultWorktree ?? false;
  if (typeof defaultWorktree !== "boolean") throw new Error("dispatch.defaultWorktree 必须是布尔值");
  const defaultMode = raw.defaultMode ?? "interactive";
  if (defaultMode !== "interactive" && defaultMode !== "headless") {
    throw new Error("dispatch.defaultMode 仅支持 interactive 或 headless");
  }
  const headlessTimeoutMs = raw.headlessTimeoutMs ?? 900_000;
  if (typeof headlessTimeoutMs !== "number" || !Number.isInteger(headlessTimeoutMs) || headlessTimeoutMs < 5_000 || headlessTimeoutMs > 3_600_000) {
    throw new Error("dispatch.headlessTimeoutMs 必须是 5000 至 3600000 之间的整数");
  }
  const pollMs = raw.pollMs ?? 5_000;
  if (typeof pollMs !== "number" || !Number.isInteger(pollMs) || pollMs < 1_000 || pollMs > 60_000) {
    throw new Error("dispatch.pollMs 必须是 1000 至 60000 之间的整数");
  }
  const execMax = typeof root.execution === "object" && root.execution !== null && !Array.isArray(root.execution)
    ? (root.execution as { maxConcurrent?: unknown }).maxConcurrent
    : undefined;
  const maxConcurrent = raw.maxConcurrent ?? (typeof execMax === "number" && Number.isInteger(execMax) ? execMax : 4);
  if (typeof maxConcurrent !== "number" || !Number.isInteger(maxConcurrent) || maxConcurrent < 1 || maxConcurrent > 16) {
    throw new Error("dispatch.maxConcurrent 必须是 1 至 16 之间的整数");
  }
  const watchMode = raw.watchMode ?? "wait";
  if (watchMode !== "wait" && watchMode !== "poll") {
    throw new Error("dispatch.watchMode 仅支持 wait 或 poll");
  }
  const reconcileMs = raw.reconcileMs ?? 60_000;
  if (typeof reconcileMs !== "number" || !Number.isInteger(reconcileMs) || reconcileMs < 5_000 || reconcileMs > 300_000) {
    throw new Error("dispatch.reconcileMs 必须是 5000 至 300000 之间的整数");
  }
  let leaseRenewMs: number | undefined;
  if (raw.leaseRenewMs !== undefined) {
    if (typeof raw.leaseRenewMs !== "number" || !Number.isInteger(raw.leaseRenewMs) || raw.leaseRenewMs < 1_000 || raw.leaseRenewMs > 60_000) {
      throw new Error("dispatch.leaseRenewMs 必须是 1000 至 60000 之间的整数");
    }
    leaseRenewMs = raw.leaseRenewMs;
  }
  const waitTimeoutMs = raw.waitTimeoutMs ?? 60_000;
  if (typeof waitTimeoutMs !== "number" || !Number.isInteger(waitTimeoutMs) || waitTimeoutMs < 5_000 || waitTimeoutMs > 300_000) {
    throw new Error("dispatch.waitTimeoutMs 必须是 5000 至 300000 之间的整数");
  }
  return {
    enabled,
    legacyTools,
    workers: { coding, general },
    fallback,
    defaultWorktree,
    defaultMode,
    headlessTimeoutMs,
    pollMs,
    maxConcurrent,
    watchMode,
    reconcileMs,
    ...(leaseRenewMs !== undefined ? { leaseRenewMs } : {}),
    waitTimeoutMs,
  };
}
