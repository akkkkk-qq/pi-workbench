/**
 * 极简派活模式下的旧后台轮询休眠门控。
 *
 * 当配置为 `dispatch.mode = "simple"` 且旧写工具未全开（`legacyTools !== "all"`）时，
 * 常规新任务均走 `simple-dispatch`。若数据库中不存在遗留的活跃旧交付目标、旧 WorkStore 任务
 * 或未决旧异步委派，则不启动旧后台轮询定时器（GoalMonitor / DeliveryWatchdog / delegationTimer），
 * 仅保留只读查询与按需惰性唤醒；纯提醒（GoalScheduler）、极简派活与外部服务照常启动。
 */
import type { DelegationLedger } from "../delegation.ts";
import type { DeliveryProtocol } from "../delivery-protocol.ts";
import type { SimpleDispatchPolicy } from "../simple-dispatch-policy.ts";
import type { WorkStore } from "../store.ts";

/** 旧交付目标的终态集合；纯历史未启动的 planning 也不需 10 秒轮询，由显式启动按需唤醒。 */
const IDLE_GOAL_STATUSES = new Set(["delivered", "cancelled", "abandoned", "planning"]);

export interface LegacyBackgroundDecision {
  readonly startGoalMonitor: boolean;
  readonly startTaskWatchdog: boolean;
  readonly startDelegationObserver: boolean;
  readonly activeLegacyGoals: number;
  readonly activeLegacyTasks: number;
  readonly unresolvedDelegations: number;
  readonly gated: boolean;
  readonly reason: string;
}

export interface LegacyBackgroundSources {
  readonly background: boolean;
  readonly policy: SimpleDispatchPolicy;
  readonly delivery: Pick<DeliveryProtocol, "recentGoals" | "queuedExecutions" | "schedules">;
  readonly store: Pick<WorkStore, "watchdogTasks">;
  readonly delegations: Pick<DelegationLedger, "unresolved">;
}

/** 评估启动期是否需要激活三路旧后台轮询，并输出可观测的判定明细。 */
export function evaluateLegacyBackgroundServices(sources: LegacyBackgroundSources): LegacyBackgroundDecision {
  const { background, policy, delivery, store, delegations } = sources;
  if (!background) {
    return {
      startGoalMonitor: false,
      startTaskWatchdog: false,
      startDelegationObserver: false,
      activeLegacyGoals: 0,
      activeLegacyTasks: 0,
      unresolvedDelegations: 0,
      gated: false,
      reason: "非主实例（interactive），所有后台轮询关闭",
    };
  }

  // 非极简模式，或显式保留全部旧写工具时，保持旧后台服务全量启动。
  if (!policy.enabled || policy.legacyTools === "all") {
    return {
      startGoalMonitor: true,
      startTaskWatchdog: true,
      startDelegationObserver: true,
      activeLegacyGoals: 0,
      activeLegacyTasks: 0,
      unresolvedDelegations: 0,
      gated: false,
      reason: "非极简模式或 legacyTools=all，保持旧后台服务全量启动",
    };
  }

  const activeGoalRows = delivery.recentGoals(200).filter(
    (goal) => !IDLE_GOAL_STATUSES.has(goal.status) || Boolean(goal.activeRunId),
  );
  const queuedCount = delivery.queuedExecutions().length;
  const pendingSchedules = delivery.schedules().filter((s) => s.state === "pending").length;
  const activeLegacyGoals = activeGoalRows.length + queuedCount + pendingSchedules;
  const activeLegacyTasks = store.watchdogTasks().length;
  const unresolvedDelegations = delegations.unresolved().length;

  const startGoalMonitor = activeLegacyGoals > 0;
  const startTaskWatchdog = activeLegacyTasks > 0;
  const startDelegationObserver = unresolvedDelegations > 0;

  const summary = [
    `monitor=${startGoalMonitor ? `on(${activeLegacyGoals})` : "off"}`,
    `watchdog=${startTaskWatchdog ? `on(${activeLegacyTasks})` : "off"}`,
    `delegations=${startDelegationObserver ? `on(${unresolvedDelegations})` : "off"}`,
  ].join(", ");

  const allOff = !startGoalMonitor && !startTaskWatchdog && !startDelegationObserver;
  const reason = allOff
    ? `simple 模式无遗留旧任务，旧后台轮询休眠（${summary}）；纯提醒与极简派活正常运转`
    : `simple 模式检测到遗留旧任务，按需激活旧后台轮询（${summary}）`;

  return {
    startGoalMonitor,
    startTaskWatchdog,
    startDelegationObserver,
    activeLegacyGoals,
    activeLegacyTasks,
    unresolvedDelegations,
    gated: true,
    reason,
  };
}
