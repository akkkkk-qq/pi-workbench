import type { DatabaseSync } from 'node:sqlite';
import type { ReviewStrategy } from '../goal-review.ts';
import type { PageDelivery } from '../page-publication.ts';
import type { DispatchMode } from '../execution-policy.ts';
import type {
  AcceptanceCriterion,
  ActiveRun,
  DeliveryGoal,
  PendingContinuation,
  RunRow,
  StoredRunEvidence,
} from './types.ts';

export interface CreateGoalInput {
  title: string;
  instruction: string;
  acceptance: AcceptanceCriterion[];
  maxReworks?: number;
  dispatchMode?: DispatchMode;
  deliveryFileName?: string;
  pageDelivery?: PageDelivery;
  reviewStrategy?: ReviewStrategy;
  reviewReason?: string;
  /** 基础设施续作上限；新目标默认 2 次，0 表示不允许自动续作。 */
  maxRecoveries?: number;
}

/**
 * 内部共享上下文：由 DeliveryProtocol 唯一持有 SQLite 连接与 BEGIN IMMEDIATE 事务边界，
 * 各子域模块通过该上下文协作，避免自建连接、嵌套事务或循环依赖。
 */
export interface DeliveryContext {
  readonly db: DatabaseSync;
  transaction<T>(operation: () => T): T;
  run(id: string): RunRow;
  event(goalId: string, runId: string | null, type: string, details: unknown): void;
  getGoal(id: string): DeliveryGoal;
  getActiveRun(goalId: string): ActiveRun;
  getActiveRunEvidence(goalId: string): StoredRunEvidence;
  isHerdrGoal(goalId: string): boolean;
  createGoal(input: CreateGoalInput): DeliveryGoal;
  assertArtifacts(goalId: string): void;
  assertArtifactsAsync(goalId: string): Promise<void>;
  assertExecutionCapacity(goalId: string, workspace?: string): void;
  executionOwned(goalId: string): boolean;
  assertInformationCurrent(goalId: string): void;
  continuationForRun(goalId: string, runId: string): PendingContinuation | null;
}
