/**
 * `run-failure.mjs` 的类型声明：失败分类必须能区分基础设施、协议与业务结论。
 */

export type FailureCategory = 'cancelled' | 'infrastructure' | 'protocol' | 'business' | 'none' | 'unknown';

export interface FailureClassification {
  category: FailureCategory;
  kind: string;
  retryable: boolean;
  detail: string;
  /** Present when a retryable class was not retried because the attempt left traces. */
  suppressed?: string;
}

export interface FailureInput {
  phase?: string;
  reason?: string;
  error?: string;
  exitCode?: number | null;
  signal?: string | null;
  stderrTail?: string;
  business?: unknown;
}

export function classifyFailure(input: FailureInput): FailureClassification;
export function failureLabel(failure: { category: FailureCategory; kind: string }): string;
/** Server Retry-After / rate-limit reset hint in milliseconds (0 when absent). */
/** Server Retry-After / rate-limit reset hint in milliseconds (0 when absent, never truncated). */
export function parseRetryAfter(text?: string, nowMs?: number): number;
/** Traces of the failed attempt; absence is never proof of "no side effects". */
export function retryTraces(activity?: {
  drift?: { changed?: unknown[]; added?: unknown[]; removed?: unknown[] };
  workerProgress?: unknown;
  businessFile?: boolean;
}): string[];
/** Automatic retry needs provable or declared repeatability, never mere absence of traces. */
export function retryPermission(input?: {
  mode?: 'never' | 'proven-no-tools' | 'isolated-readonly' | string;
  launchAttempted?: boolean;
  isolatedCwdMatch?: boolean;
  declaration?: { repeatable?: boolean; readOnly?: boolean } | null;
  /** True only when the declaration was already part of the pre-run baseline. */
  declarationPreexisting?: boolean;
}): { allowed: boolean; basis: string; reason?: string };
