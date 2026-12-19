/**
 * 扩展引导层的公共类型、诊断日志出口与环境变量辅助函数。
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  LOG_FILE_ENV,
  WORKSPACE_ROOT_ENV,
  redactLogText,
  resolveWorkbenchLogPath,
  resolveWorkspaceRoot,
} from "../pi-control.ts";
import type { WorkTask } from "../store.ts";
import type { WebhookIngressHandle } from "../webhook-ingress.ts";
import type { FeishuHealthObservation } from "../workbench-health.ts";

/** One acquired resource, registered as it is acquired. Disposal runs these in reverse. */
export interface CleanupStep {
  label: string;
  run: () => unknown;
}

export type CleanupRegistrar = (label: string, run: () => unknown) => void;
export type HealthContext = Pick<ExtensionContext, "isIdle" | "hasPendingMessages" | "sessionManager">;

export interface HealthSession {
  canResume(): boolean;
  sessionId(): string | undefined;
  setFeishuHealth(provider: () => FeishuHealthObservation): void;
  reset(): void;
  ready(ctx: HealthContext, relay: boolean): void;
  failed(): void;
}

export type DiagnosticReporter = (message: string, error?: unknown) => void;

export interface BootstrapPaths {
  readonly piDir: string;
  readonly defaultDbPath: string;
  readonly defaultGoalWorkspaceRoot: string;
  readonly deliveryDbPath: string;
  readonly workbenchConfigPath: string;
}

export interface ExternalIngressState {
  handle?: WebhookIngressHandle;
  error?: string;
}

/**
 * 扩展后台诊断的统一出口。
 * - 非 TUI 环境（测试、无头模式、启动早期）：写 `process.stderr`，与既有契约一致。
 * - Pi TUI 已激活（`ctx.hasUI === true`）：追加写入工作区日志（`.runtime/logs/workbench.log`，
 *   供 `/pi_logs` 读取）并先做基础脱敏，禁止直接写裸 stderr 与 TUI 光标重绘冲突。
 * 任何写入或格式化异常都在内部吞掉，绝不能破坏清理流程或掩盖原始错误。
 */
export function writeDiagnostic(message: string, error: unknown, uiActive: boolean): void {
  try {
    const raw = error === undefined ? message : `${message}: ${describeError(error)}`;
    if (!uiActive) {
      process.stderr.write(`${raw}\n`);
      return;
    }
    const line = `${new Date().toISOString()} ${redactLogText(raw).text.replace(/\r?\n/gu, " ")}\n`;
    const logPath = resolveWorkbenchLogPath({
      workspaceRoot: process.env[WORKSPACE_ROOT_ENV] || resolveWorkspaceRoot(),
      logFile: process.env[LOG_FILE_ENV],
    });
    mkdirSync(dirname(logPath), { recursive: true });
    appendFileSync(logPath, line, "utf8");
  } catch { /* 日志通道不可用不能中断主流程或触发二次报错 */ }
}

export function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function watchdogInterval(): number {
  const value = Number(process.env.PI_AGENT_WORKSPACE_WATCHDOG_MS);
  return Number.isFinite(value) && value >= 1_000 ? value : 10_000;
}

/** 会话控制的等待时长旋钮；仅用于隔离验证缩短等待，缺省时由 PiControl 使用默认值。 */
export function envPositiveNumber(name: string): number | undefined {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

export function formatWatchdogNotification(task: WorkTask, state: string): string {
  const target = task.paneId ?? task.target ?? "unknown";
  if (state === "blocked") {
    return `✋ 任务 #${task.id} 在 ${target} 等待输入。\n\n${task.result ?? ""}\n\n直接回复这条消息即可让 Agent 继续。`;
  }
  if (state === "succeeded") return `📋 任务 #${task.id} 的 Agent 等待已返回 · ${target}\n尚未独立验收，不代表目标完成。\n${task.title}`;
  if (state === "cancelled") return `🛑 任务 #${task.id} 已取消 · ${target}`;
  return `❌ 任务 #${task.id} 失败 · ${target}\n${task.error ?? "未知错误"}`;
}
