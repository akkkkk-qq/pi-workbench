import type { DeliveryGoal, DeliveryProtocol } from './delivery-protocol.ts';
import type { GoalOrchestrator } from './goal-orchestrator.ts';
import type { HerdrGoals } from './herdr-goals.ts';
import type { GoalReviewRelay } from './goal-review-relay.ts';
import type { RecoveryAssessment } from './recovery-assessment.ts';

/**
 * Both manual entry points reconcile the original execution source. They never start a Coder.
 * 执行中断由恢复评估决定去向：可核查的交回可信主 Agent，证据不足的说明缺项，
 * 只有成功收据或启动前失败才继续原恢复/验收路径。
 */
export async function recoverGoal(goalId: string, options: {
  protocol: DeliveryProtocol; orchestrator: GoalOrchestrator; herdrGoals: HerdrGoals;
  reviewRelay: GoalReviewRelay; mainReviewActive: boolean;
  assess?: (goalId: string) => RecoveryAssessment;
  handoff?: (goalId: string, assessment: RecoveryAssessment) => boolean;
}): Promise<{goal: DeliveryGoal; source: 'herdr-agent' | 'pi-runner' | 'legacy' | 'unstarted'; nextAction: string; message: string}> {
  const {protocol,orchestrator,herdrGoals,reviewRelay,mainReviewActive,assess,handoff}=options;
  let goal=protocol.getGoal(goalId);
  const source=protocol.isHerdrGoal(goalId)?'herdr-agent':!goal.activeRunId?'unstarted'
    :protocol.getActiveRun(goalId).agent==='pi-runner'?'pi-runner':'legacy';
  // 重启后可能仍停在 running 而磁盘上已有超时收据：先按证据转入待核对，再走统一评估。
  if (source==='pi-runner' && goal.status==='running' && goal.activeRunId && assess) {
    const exitFacts=assess(goalId);
    if (exitFacts.exit && (exitFacts.exit.reason==='timeout' || exitFacts.exit.process==='timeout')) {
      protocol.recordRunIssue(goalId, goal.activeRunId, `已确认超时退出收据：${exitFacts.exit.path}`);
      goal=protocol.getGoal(goalId);
    }
  }
  // 中断核查先于通用恢复：超时收据不是成功收据，再走 submitCoder 只会被同一个门禁拒绝。
  if (source==='pi-runner' && goal.status==='needs_reconciliation' && assess) {
    const assessment=assess(goalId);
    if (assessment.action==='handoff-check') {
      const woke=handoff?.(goalId,assessment) ?? false;
      return { goal, source, nextAction:'handoff', message: woke
        ? `目标 ${goalId}：执行超时且旧执行停止已核实，阶段文件已保留。已交可信主 Agent 核查部分成果与缺项；核查后会由协议登记同一目标的新 run，无需手工重启。`
        : `目标 ${goalId}：证据已可核查（执行超时、停止已核实、阶段文件已保留），但主 Agent 自动回流未激活。请在可信主实例执行核查；不会再次调用必然被拒的恢复入口。` };
    }
    if (['await-stop-proof','blocked-evidence','await-evidence','escalated','budget-exhausted'].includes(assessment.action)) {
      return { goal, source, nextAction: assessment.action==='escalated' ? 'decide' : 'inspect',
        message: `目标 ${goalId}：${assessment.summary}。${assessment.nextAction}${assessment.blockers.length?`\n缺项：${assessment.blockers.join('；')}`:''}` };
    }
    if (['continuation-pending','continuation-running'].includes(assessment.action)) {
      return { goal, source, nextAction:'wait', message: `目标 ${goalId}：${assessment.summary}。${assessment.nextAction}` };
    }
    if (assessment.action==='terminal' || assessment.action==='cancelling') {
      return { goal, source, nextAction:'none', message: `目标 ${goalId}：${assessment.summary}。${assessment.nextAction}` };
    }
    // submit-success / preflight-retry / not-applicable：保留原恢复与验收路径。
  }
  const blockedSubmission=goal.status==='blocked'&&source==='pi-runner';
  if (blockedSubmission||!['planning','accepted','delivered','cancelled','abandoned','blocked'].includes(goal.status)) {
    if (source==='herdr-agent') goal=await herdrGoals.reconcile(goalId);
    else if (goal.status!=='rework') goal=await orchestrator.recover(goalId);
  }
  if (mainReviewActive && ['executed','verifying'].includes(goal.status)) {
    reviewRelay.reconcile(goalId);
    reviewRelay.wake(goalId); // Existing candidates/tokens are reconciled, never overwritten.
    goal=protocol.getGoal(goalId);
  }
  let nextAction='inspect',detail:string;
  switch(goal.status) {
    case 'executed': case 'verifying':
      nextAction='main-review';
      detail=goal.reviewState==='unknown'
        ? '主验收证据未知；核对原因后显式 goal_review_retry，不重跑执行、不消耗业务返工。'
        : mainReviewActive?'等待可信主验收事件或当前验收结论；不会重新启动 Coder。'
          :'当前主验收自动回流未激活，须在可信主实例接续；不会重新启动 Coder。';
      break;
    case 'rework':
      if(protocol.hasPendingRework(goalId)) {
        nextAction='rework';detail=source==='herdr-agent'
          ? '等待原 Herdr Agent 按已登记返工意见接续；不能另起有限 Coder。'
          :'等待已登记的有限返工动作；不要重复派单。';
      } else if(protocol.pendingContinuation(goalId)) {
        nextAction='continuation';detail='已登记基础设施续作，等待执行容量启动同一目标的新 run；不要重复派单。';
      } else detail='没有可自动派发的业务返工动作；核对明确拒绝或未启动证据后显式重试，不能凭状态重发。';
      break;
    case 'running':nextAction='wait';detail='原运行继续执行；已提交不等于完成，不重复派单。';break;
    case 'accepted':nextAction='deliver';detail='已验收，尚未送达；由投递协议核对回执，未知回执不盲重发。';break;
    case 'delivered':nextAction='done';detail='已有真实投递回执，不重复发送。';break;
    case 'cancelled': case 'abandoned':nextAction='done';detail='已到终态，不重新执行。';break;
    case 'cancelling':detail='停止证据尚不齐全；保留停止中，不把中断请求当成已停止。';break;
    case 'needs_reconciliation':detail='当前证据不足；保留本轮，先核对收据和身份，不自动重跑。';break;
    case 'blocked':detail='目标受阻，需人工决定；不无限返工。';break;
    default:detail='尚未开始；恢复检查不启动新执行。';
  }
  return {goal,source,nextAction,message:`目标 ${goal.id}：${goal.status}。${detail}`};
}
