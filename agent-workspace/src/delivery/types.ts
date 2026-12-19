import type { ReviewPolicy } from '../goal-review.ts';
import type { PageDelivery } from '../page-publication.ts';
import type { DispatchMode } from '../execution-policy.ts';
import type { gitSourceSnapshot } from '../run-files.mjs';

export type DeliveryStatus =
  | "planning"
  | "running"
  | "needs_reconciliation"
  | "cancelling"
  | "cancelled"
  | "executed"
  | "verifying"
  | "rework"
  | "blocked"
  | "accepted"
  | "delivered"
  /** Human ended the run after proving the worker is gone, but no exit receipt exists. */
  | "abandoned";

export interface AcceptanceCriterion {
  text: string;
  id?: string;
  method?: string;
  required?: boolean;
}

export interface ScheduledGoal {
  id: string; goal_id: string; due_ms: number; timezone: string; workspace: string;
  state: 'pending' | 'dispatched' | 'cancelled' | 'skipped' | 'attention';
  late_policy: 'run_once' | 'skip'; grace_ms: number;
  notification: 'always' | 'failure_only'; error: string | null;
}

export interface ScheduledReminder {
  id: string; request_id: string; text: string; due_ms: number; timezone: string; grace_ms: number;
  state: 'pending' | 'unknown' | 'sent' | 'cancelled' | 'skipped';
  attempted_ms: number | null; receipt: string | null;
}

export interface ArtifactEvidence {
  path: string;
  size: number;
  modifiedAt: string;
  sha256: string;
}

export interface DeliveryGoal {
  id: string;
  title: string;
  instruction: string;
  acceptance: AcceptanceCriterion[];
  status: DeliveryStatus;
  activeRunId: string | null;
  /** 新任务派活方式；旧任务默认 finite。创建后不可变。 */
  dispatchMode: DispatchMode;
  reworkCount: number;
  maxReworks: number;
  deliveryFileName: string | null;
  pageDelivery?: PageDelivery;
  verification: unknown;
  delivery: unknown;
  createdAt: string;
  updatedAt: string;
  /**
   * 验收策略固定为主 Agent 验收。
   *
   * 历史行里没有该字段或保存了已移除的专审策略时，由 `mapGoal` 只读归一为主验收；
   * 原 `review_policy_json` 与历史 `verification_json` 均不改写。
   */
  reviewPolicy: ReviewPolicy;
  reviewState?: 'pending' | 'checking' | 'unknown';
  /** 基础设施续作次数与时间预算；旧目标默认 0 次。 */
  /** 只有 Herdr pane 主动阻塞（等审批/输入）记为 'herdr'，可按观察自动恢复；其余 blocked 等人工。 */
  blockOrigin?: 'herdr' | null;
  /** 最近一次观察时间与结果；observationSince 只在状态持续无法分类期间保留。 */
  observationAt?: string | null;
  observationState?: string | null;
  observationSince?: string | null;
  recoveryCount?: number;
  maxRecoveries?: number;
  recoverySpentMs?: number;
  executionBudgetMs?: number | null;
}

export interface RunEvidence {
  runnerReceipt?: string;
  herdrReceipt?: string;
  summary: string;
  artifacts: string[];
  checks?: Array<{ name: string; passed: boolean; details?: string }>;
  error?: string;
}

export interface StoredRunEvidence extends Omit<RunEvidence, "artifacts"> {
  artifacts: ArtifactEvidence[];
  /** 本地新增：绑定执行提交时的 Git 与实际源码；历史收据没有此字段，不补造身份。 */
  sourceSnapshot?: ReturnType<typeof gitSourceSnapshot>;
}

export interface ActiveRun {
  id: string;
  agent: string;
  status: string;
  hasEvidence: boolean;
  startedAt: string;
  workspace: string | null;
  /** `initial` | `rework` | `infrastructure`：基础设施续作与业务返工分开计数。 */
  origin?: RunOrigin;
  parentRunId?: string | null;
  /**
   * 派发认领时间。非空即表示派发方已在事务内认领这次 run（对齐作者 `runner_started`）。
   * 该字段早于进程启动写入，因此是崩溃后判断「到底起没起」的唯一权威记录。
   */
  runnerStartedAt?: string | null;
  /** 调用方声明要执行的命令指纹（对齐作者 `command_hash`）。 */
  launchCommandHash?: string | null;
}

export type RunOrigin = 'initial' | 'rework' | 'infrastructure';

/** 有限基础设施续作的额度：只按执行预算与次数计，不占用业务 reworkCount。 */
export interface RecoverySupport {
  count: number;
  max: number;
  spentMs: number;
  budgetMs: number;
  cumulativeLimitMs: number;
  remaining: number;
}

export interface ContinuationReport {
  version: 1;
  goalId: string; parentRunId: string; fingerprint: string;
  findings: string;
  completed: string[];
  missing: string[];
  unknown: string[];
  nextInstruction: string;
  /** 省略 mode 的历史记录按原样复用处理；revise 仅允许执行者在新 run 中修订。 */
  inheritance: Array<{ path: string; sha256: string; size: number; mode?: 'preserve' | 'revise' }>;
  /** 旧 run 中断时的文件快照（服务端从核查评估填充），用于排除伪装成新产物的旧文件。 */
  parentFiles?: Array<{ path: string; sha256: string }>;
  externalEffects: 'none' | 'unknown';
  externalEffectsNote?: string;
  workspace: string;
  decidedBy?: string;
}

export interface PendingContinuation {
  intentId: string; goalId: string; parentRunId: string; generation: number;
  report: ContinuationReport; timeoutMs: number; state: 'intent' | 'started';
  newRunId: string | null;
}

export interface GoalRequirement {
  goalId: string; expectedRunId: string | null; sourceKey: string; requirement: string;
}

export interface ExecutionCapacity { limit: number; active: number; queued: number }

export class ExecutionCapacityWait extends Error {}

export interface QueuedExecution {
  goal_id: string;
  workspace: string;
  timeout_ms: number;
  mode: 'finite' | 'background' | 'herdr';
  run_id: string | null;
  error: string | null;
}

export interface DeliveryReceipt {
  channel: string;
  target: string;
  messageId: string;
  fileName?: string;
  sha256?: string;
  fileSize?: number;
  pageUrl?: string;
  publicationId?: string;
  verificationId?: string;
}

export interface GoalRow {
  id: string; title: string; instruction: string; acceptance_json: string; status: DeliveryStatus;
  active_run_id: string | null; rework_count: number; max_reworks: number;
  dispatch_mode?: string | null;
  delivery_file_name: string | null;
  verification_json: string | null; delivery_json: string | null; created_at: string; updated_at: string;
  review_policy_json: string | null;
  page_delivery_json: string | null;
  block_origin: string | null;
  observation_at: string | null;
  observation_state: string | null;
  observation_since: string | null;
  recovery_count?: number; max_recoveries?: number; recovery_spent_ms?: number; execution_budget_ms?: number | null;
}

export interface ReviewRow {
  token: string;
  claim_json: string;
  until_ms: number;
  state: string;
  record_json: string | null;
  record_hash: string | null;
}

export interface ContinuationRow {
  intent_id: string; goal_id: string; parent_run_id: string; generation: number;
  report_json: string; fingerprint: string; timeout_ms: number; state: string; new_run_id: string | null;
}

export interface RunRow {
  id: string; agent: string; status: string; baseline_json: string;
  workspace: string | null;
  evidence_json?: string | null; started_at: string;
  origin?: string | null; parent_run_id?: string | null;
  /** 派发认领时间；非空即表示派发方已在事务内认领，早于进程启动写入。 */
  runner_started_at?: string | null;
  /** 调用方声明要执行的命令指纹。 */
  launch_command_hash?: string | null;
}

/**
 * 历史行没有验收策略，或保存了已移除的专审策略时，只读归一为主 Agent 验收。
 *
 * 归一不写回数据库：历史 `verification_json`、`review_policy_json` 与验收记录仍按原样保留，
 * 供来源核对。这样新代码只有一条验收路径，又不需要用迁移脚本改写历史证据。
 */
export function readReviewPolicy(raw: string | null): ReviewPolicy {
  if (raw) {
    try {
      const value = JSON.parse(raw) as Partial<ReviewPolicy>;
      // 保留历史版本号：旧验收 token 仍按版本匹配，策略字段变化不能让过期候选重新生效。
      if (Number.isInteger(value.version) && Number.isInteger(value.standardsVersion)) {
        const current = value.strategy === 'main-pi-review';
        return { strategy: 'main-pi-review', version: value.version!, standardsVersion: value.standardsVersion!,
          reason: current && typeof value.reason === 'string' && value.reason.trim() ? value.reason : '历史目标统一由主 Agent 验收' };
      }
    } catch { /* 损坏的历史策略按主验收读取，不修改原字段。 */ }
  }
  return { strategy: 'main-pi-review', version: 1, standardsVersion: 1, reason: '历史目标统一由主 Agent 验收' };
}

export function mapGoal(row: GoalRow): DeliveryGoal {
  return {
    id: row.id, title: row.title, instruction: row.instruction,
    acceptance: JSON.parse(row.acceptance_json), status: row.status, activeRunId: row.active_run_id,
    dispatchMode: row.dispatch_mode === 'herdr-direct' ? 'herdr-direct' : 'finite',
    reworkCount: row.rework_count, maxReworks: row.max_reworks,
    deliveryFileName: row.delivery_file_name,
    ...(row.page_delivery_json ? { pageDelivery: JSON.parse(row.page_delivery_json) } : {}),
    verification: row.verification_json ? JSON.parse(row.verification_json) : null,
    delivery: row.delivery_json ? JSON.parse(row.delivery_json) : null,
    createdAt: row.created_at, updatedAt: row.updated_at,
    reviewPolicy: readReviewPolicy(row.review_policy_json),
    blockOrigin: row.block_origin === 'herdr' ? 'herdr' : null,
    observationAt: row.observation_at ?? null,
    observationState: row.observation_state ?? null,
    observationSince: row.observation_since ?? null,
    recoveryCount: Number(row.recovery_count ?? 0),
    maxRecoveries: Number(row.max_recoveries ?? 0),
    recoverySpentMs: Number(row.recovery_spent_ms ?? 0),
    executionBudgetMs: row.execution_budget_ms == null ? null : Number(row.execution_budget_ms),
  };
}
