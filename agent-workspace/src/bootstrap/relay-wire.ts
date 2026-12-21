/**
 * 统一 Relay 回调装配模块：集中封装事件有效性校验、工具白名单、人工处置权限与事件渲染，
 * 避免入口文件内出现多层嵌套三元表达式。
 */
import {
  applicationApprovalToolAllowed,
  applicationApprovalValid,
  applicationApprovedId,
  renderApplicationApproval,
} from "../application-approval-relay.ts";
import type { BackgroundGoals } from "../background-goals.ts";
import { readResult, resultHash, verifyArtifacts, type DelegationLedger } from "../delegation.ts";
import type { DeliveryProtocol } from "../delivery-protocol.ts";
import { egoReturnToken, egoReturnValid, renderEgoReturn } from "../ego-return.ts";
import type { EgoBinding } from "../ego-task-registry.mjs";
import type { ExternalEventStore } from "../external-events.ts";
import { followupCheckToolAllowed, type FollowupEvents } from "../followup-events.ts";
import { goalInformation } from "../goal-information.ts";
import type { GoalReviewRelay } from "../goal-review-relay.ts";
import type { HerdrGoals } from "../herdr-goals.ts";
import type { GoalRecoveryRelay } from "../recovery-relay.ts";
import type { RelayEvent } from "../relay-inbox.ts";
import type { RelayHandle } from "../relay.ts";
import { simpleTaskIdFromEvent, type SimpleDispatcher } from "../simple-dispatch.ts";
import type { UserInteractions } from "../user-interactions.ts";
import type { HealthSession } from "./types.ts";

export interface RelayWireDeps {
  readonly delivery: DeliveryProtocol;
  readonly backgroundGoals: BackgroundGoals;
  readonly delegations: DelegationLedger;
  readonly herdrGoals: HerdrGoals;
  readonly interactions: UserInteractions;
  readonly followupChecks: FollowupEvents;
  readonly goalReviewRelay: GoalReviewRelay;
  readonly recoveryRelay: GoalRecoveryRelay;
  readonly healthSession: HealthSession;
  readonly egoBindingForEvent: (event: RelayEvent) => EgoBinding | undefined;
  readonly getSimpleDispatcher: () => SimpleDispatcher | undefined;
  readonly getExternalEvents: () => ExternalEventStore | undefined;
  readonly getReviewRelayHandle: () => RelayHandle | undefined;
}

export interface RelayCallbacks {
  isStillValid(event: RelayEvent): boolean;
  isStillValidAsync(event: RelayEvent): Promise<boolean | "unknown">;
  allowManualDisposition(event: RelayEvent): boolean;
  allowTool(event: RelayEvent, name: string): boolean;
  render(event: RelayEvent): string;
}

/** 构造传给 registerRelay() 的五组事件判定与渲染回调。 */
export function createRelayCallbacks(deps: RelayWireDeps): RelayCallbacks {
  const {
    delivery,
    backgroundGoals,
    delegations,
    herdrGoals,
    interactions,
    followupChecks,
    goalReviewRelay,
    recoveryRelay,
    healthSession,
    egoBindingForEvent,
    getSimpleDispatcher,
    getExternalEvents,
    getReviewRelayHandle,
  } = deps;

  const isStillValid = (event: RelayEvent): boolean => {
    if (simpleTaskIdFromEvent(event)) {
      return getSimpleDispatcher()?.isRelayEventValid(event) ?? false;
    }
    const appId = applicationApprovedId(event.subject);
    if (appId !== undefined) {
      return applicationApprovalValid(event, getExternalEvents()?.getApplication(appId));
    }
    if (egoReturnToken(event.subject) !== undefined) {
      return egoReturnValid(event, egoBindingForEvent(event), healthSession.sessionId());
    }
    if (interactions.requestId(event)) return interactions.valid(event);
    if (followupChecks.itemId(event)) return followupChecks.valid(event);
    if (goalReviewRelay.goalId(event)) return goalReviewRelay.valid(event);
    if (goalReviewRelay.followupGoalId(event)) return goalReviewRelay.followupValid(event);
    if (recoveryRelay.goalId(event)) return recoveryRelay.valid(event);
    if (event.subject.startsWith("goal:")) return backgroundGoals.valid(event);
    if (herdrGoals.ownsDelegation(event.subject)) return false;
    try {
      const record = delegations.get(event.subject);
      if (
        record.submitState === "resolved"
        || record.submitState === "rejected"
        || record.runId !== event.runId
        || !record.resultPath
      ) {
        return false;
      }
      const result = readResult(record.resultPath);
      return result.delegationId === record.id
        && result.runId === record.runId
        && event.revision === `v${result.resultVersion}:${resultHash(result)}`
        && !verifyArtifacts([...result.artifacts, ...result.sources]).length;
    } catch {
      return false;
    }
  };

  const isStillValidAsync = (event: RelayEvent): Promise<boolean | "unknown"> =>
    recoveryRelay.goalId(event)
      ? recoveryRelay.validAsync(event)
      : Promise.resolve(isStillValid(event));

  const allowManualDisposition = (event: RelayEvent): boolean =>
    !simpleTaskIdFromEvent(event)
    && !goalReviewRelay.goalId(event)
    && !recoveryRelay.goalId(event)
    && !followupChecks.itemId(event);

  const allowTool = (event: RelayEvent, name: string): boolean => {
    if (simpleTaskIdFromEvent(event)) return true;
    if (applicationApprovedId(event.subject) !== undefined) return applicationApprovalToolAllowed(name);
    if (followupChecks.itemId(event)) return followupCheckToolAllowed(name);
    if (goalReviewRelay.goalId(event)) {
      return goalReviewRelay.toolAllowed(event, name, getReviewRelayHandle()!.poller.activeOwner(event.id));
    }
    if (recoveryRelay.goalId(event)) return recoveryRelay.toolAllowed(event, name);
    return true;
  };

  const render = (event: RelayEvent): string => {
    const simpleDispatcher = getSimpleDispatcher();
    if (simpleTaskIdFromEvent(event) && simpleDispatcher) {
      return simpleDispatcher.renderRelayEvent(event);
    }
    const appId = applicationApprovedId(event.subject);
    if (appId !== undefined) {
      return renderApplicationApproval(event, getExternalEvents()?.getApplication(appId));
    }
    if (egoReturnToken(event.subject) !== undefined) {
      return renderEgoReturn(event, egoBindingForEvent(event));
    }
    if (interactions.requestId(event)) {
      return interactions.render(event, Boolean(goalInformation(interactions, delivery, backgroundGoals).goalId(event)));
    }
    if (followupChecks.itemId(event)) return followupChecks.render(event);
    if (goalReviewRelay.goalId(event)) return goalReviewRelay.render(event);
    if (goalReviewRelay.followupGoalId(event)) return goalReviewRelay.renderFollowup(event);
    if (recoveryRelay.goalId(event)) return recoveryRelay.render(event);
    if (event.subject.startsWith("goal:")) return backgroundGoals.render(event);
    return `[后台事件] kind=${event.kind} subject=${event.subject} run=${event.runId || "-"}\nevent_id=${event.id}\n读取并核对结果和产物。需要本地复核报告时调用 task_action_register(kind="review-report")；完成后以真实动作凭据调用 task_event_finish。`;
  };

  return {
    isStillValid,
    isStillValidAsync,
    allowManualDisposition,
    allowTool,
    render,
  };
}
