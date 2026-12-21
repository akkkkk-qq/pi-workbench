import { ExecutionCapacityWait, type DeliveryProtocol } from './delivery-protocol.ts';
import type { RelayEvent, RelayInbox } from './relay-inbox.ts';
import {reviewHash, type ReviewOwner} from './goal-review.ts';

const PREFIX = 'goal-review:';
const FOLLOWUP = 'goal-closeout:';
export class GoalReviewRelay {
  constructor(readonly protocol: DeliveryProtocol, readonly inbox: RelayInbox,readonly prepare?:(id:string)=>void) {}
  goalId(event: RelayEvent): string | undefined {
    return event.subject.startsWith(PREFIX) ? event.subject.slice(PREFIX.length) : undefined;
  }
  followupGoalId(event: RelayEvent): string | undefined {
    return event.subject.startsWith(FOLLOWUP) ? event.subject.slice(FOLLOWUP.length) : undefined;
  }
  /** 与验收事件分开持久保存；accepted → delivered 不会再生成一次上线或返工动作。 */
  wakeFollowup(id: string): void {
    const goal = this.protocol.getGoal(id);
    if (!goal.activeRunId || !goal.verification ||
      !['rework','blocked','accepted','delivered'].includes(goal.status)) return;
    this.inbox.enqueue({kind:'result', subject:`${FOLLOWUP}${id}`, runId:goal.activeRunId,
      revision:reviewHash(goal.verification)});
  }
  /** 收尾事件的重注入：先对账已有动作，再补做仍然缺失的步骤，不重放副作用。 */
  #followupRecovery(event: RelayEvent): string {
    return event.recoveryCount > 0
      ? '此前同一条收尾事件已注入，但没有记录处置；先核对已经完成的步骤与真实回执，只继续未完成部分，' +
        '不重复已经发生的派发、合入、安装、重载或投递。\n' +
        '先对账再执行：核对后，用户明确要求且仍未完成的步骤仍要实际执行；' +
        '“不重复”只约束已经做过的动作，不能只核对或只回复。\n'
      : '';
  }
  /** 验收事件的重注入：同一 run 的检查记录可能已经提交，不重复提交或重复派发返工。 */
  #reviewRecovery(event: RelayEvent): string {
    return event.recoveryCount > 0
      ? '此前同一条验收事件已注入，但没有处置记录；先领取同一 run 的当前验收状态，' +
        '已有检查记录或提交结果时只补未完成的核查与证据，不重复提交、不重复登记返工。\n' +
        '先对账再执行：核对后仍未完成的检查仍要实际运行并留下证据，不能只查状态。\n'
      : '';
  }
  followupValid(event: RelayEvent): boolean {
    const id = this.followupGoalId(event);
    if (!id) return false;
    try {
      const goal = this.protocol.getGoal(id);
      return goal.activeRunId === event.runId &&
        ['rework','blocked','accepted','delivered'].includes(goal.status) &&
        Boolean(goal.verification) && reviewHash(goal.verification) === event.revision;
    } catch { return false; }
  }
  renderFollowup(event: RelayEvent): string {
    const id = this.followupGoalId(event)!;
    const goal = this.protocol.getGoal(id);
    const action = goal.status === 'rework'
      ? `读取失败验收记录与具体问题，组织自包含的返工说明；返工 ${goal.reworkCount}/${goal.maxReworks}。` +
        (goal.dispatchMode === 'herdr-direct' ? '调用 task_run_record，在同一目标显式登记下一轮。' :
          '沿原执行来源调用 delivery_goal_execute，在同一目标显式登记下一轮；历史常驻绑定不得改换执行来源。') +
        '先查当前 run，已启动、已排队或提交未知时不能再派；程序不会仅因验收失败自动启动。'
      : goal.status === 'blocked'
        ? '返工已阻塞；保留原产物、失败证据与上限，向用户说明需要决定的具体事项，不绕过上限再派。'
        : '按用户原目标核对剩余收尾：源码分支与提交、是否合入、运行目录是否安装、扩展是否加载、真实服务与生产观察、实际投递回执。' +
          '有既存授权的步骤继续推进；上线前复核验收源码身份及部署计划，在主实例空闲且无任务运行时安排受管重载或重启。' +
          '任务明确排除上线、缺凭据或缺授权时记录具体缺口和必要决策，不自行扩大范围。accepted/delivered 只证明验收/送达，不证明功能生效。';
    const recovery = this.#followupRecovery(event);
    return `[${recovery ? '主 Agent 收尾接续·重注入' : '主 Agent 验收后接续'}] goal_id=${id} run_id=${event.runId} event_id=${event.id}\n` +
      recovery +
      '先调用 delivery_goal_status 核对当前 run、验收记录、源码快照与实际回执。' + action +
      '普通阶段静默；需要用户决策或最终交付时再通知。保存实际动作、结果与未完成条件，最后用 task_event_finish 记录真实证据。';
  }
  /** 先经正式工具领取完整证据，再开放检查；避免模型先猜路径、扫描源码。 */
  toolAllowed(event:RelayEvent,name:string,owner:ReviewOwner):boolean{
    const id=this.goalId(event);if(!id)return true;
    if(['goal_review_begin','goal_review_retry','delivery_goal_status'].includes(name))return true;
    return this.protocol.mainReviewInspectionReady(id,owner);
  }
  valid(event: RelayEvent): boolean {
    const id = this.goalId(event);
    if (!id) return false;
    try {
      const goal = this.protocol.getGoal(id);
      if (goal.activeRunId !== event.runId ||
        !['executed','verifying','accepted','delivered','rework','blocked'].includes(goal.status) ||
        this.protocol.reviewRevision(id) !== event.revision) return false;
      this.protocol.assertArtifacts(id);
      return true;
    } catch { return false; }
  }
  /** 幂等唤醒：替换过期验收 token 前，先对账已经发布的候选记录。 */
  wake(id: string): void {
    this.prepare?.(id);
    const current=this.protocol.getGoal(id);
    if(['executed','verifying'].includes(current.status)) {
      try {this.protocol.assertArtifacts(id);}
      catch(error) {
        // 源码变更不能只让事件失效而无恢复入口；登记待核对，仍不自动重跑。
        if(error instanceof Error&&error.message==='源码快照变化，旧验收失效；需核对并创建新 run') {
          this.protocol.recordRunIssue(id,current.activeRunId!,error.message);return;
        }
        throw error;
      }
    }
    const goal = this.protocol.recoverMainReview(id);
    if (!goal.activeRunId || !this.protocol.mainReviewWaiting(id)) return;
    try {this.protocol.assertExecutionCapacity(id,this.protocol.getActiveRun(id).workspace??undefined);}
    catch(error){if(error instanceof ExecutionCapacityWait)return;throw error;}
    const eventId = this.inbox.enqueue({ kind: 'result', subject: `${PREFIX}${id}`, runId: goal.activeRunId,
      revision: this.protocol.reviewRevision(id) });
    this.inbox.recoverGoalReview(eventId);
  }
  reconcile(id: string): void {
    this.inbox.reconcileGoalReviews(`${PREFIX}${id}`,event => {
      if (!this.valid(event)) return undefined;
      return this.protocol.mainReviewDisposition(id,event.runId);
    });
  }
  render(event: RelayEvent): string {
    const id = this.goalId(event)!;
    const herdrExecution = this.protocol.isHerdrGoal(id);
    const runnerBacked = herdrExecution && Boolean(this.protocol.getGoal(id).activeRunId &&
      this.protocol.getActiveRunEvidence(id).runnerReceipt);
    const execution = runnerBacked
      ? '本次为常驻 Herdr 委派，执行由 runner 承载：核对 execution.runnerReceipt、process.json、drift.json 与所有产物哈希。pane 的 idle/done 和助手自述不构成执行证据；验收通过也不等于已投递。'
      : herdrExecution
        ? '本次为历史常驻 Herdr 委派：核对 execution.herdrReceipt、绑定的结果信封和所有产物/来源哈希。旧路径没有有限 worker 退出收据，不得伪造该证据；结果发布或 idle/done 均不代表验收通过。'
        : '实际读取 Coder 退出收据和 drift.json；不照抄助手结论。';
    const recovery = this.#reviewRecovery(event);
    return `[${recovery ? '正式目标验收接续·重注入' : '正式目标待主 Pi 验收'}] goal_id=${id} run_id=${event.runId} event_id=${event.id}\n` +
      recovery +
      '第一步调用 goal_review_begin 领取当前结果；不要先猜路径或读取工作台实现源码来推断流程。工具会返回全部标准、执行证据、工作区及已准备好的 inspectionPath。实际读取产物，按全部验收标准运行检查。' + execution +
      '领取后按任务要求选择实际检查方法；建议批量执行相互独立的检查，具体步骤、脚本和浏览器会话按任务需要组织。' +
      '优先使用领取结果中 execution 与 workspace 的精确路径，不扫描整个工作区或历史会话。' +
      '保存实际检查事实、结论及未通过的问题；inspectionPath 的父目录已准备好，可直接使用。检查有依赖或出现异常时按需分步核查。' +
      '不得修改被检查产物；会写文件的检查在独立临时副本运行。调用 goal_review_submit，提交 passed（通过/不通过）与 evidence（实际证据文件路径），不要求逐项 JSON。' +
      'unknown 保留待核对；通过后投递器核对真实回执，未通过只登记有上限的返工；另有持久收尾事件由主 Agent 组织下一轮或继续已授权的上线核对。' +
      '提交成功会保存事件处置并静默结束，不追加普通阶段回复。' +
      '验收统一由主 Agent 完成；检查条件不足时保留未知证据并核对，仍不得自行修改实现。';
  }
}
