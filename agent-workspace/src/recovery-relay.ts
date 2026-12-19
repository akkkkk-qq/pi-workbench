// 执行中断核查的可信回流：复用 RelayInbox 的领取租约与持久处置，不另建消息总线。
//
// 事件身份绑定 goal、旧 run 与证据指纹：同一份证据只唤醒一次；证据变化（迟到收据、
// 产物改动、停止状态变化）会产生新指纹，才允许再次唤醒。事件本身不授权执行，
// 真正的新 run 只能由协议唯一的续作意图在事务内消费。
import type { DeliveryProtocol } from './delivery-protocol.ts';
import type { RelayEvent, RelayInbox } from './relay-inbox.ts';
import type { RecoveryAssessment } from './recovery-assessment.ts';

const PREFIX = 'goal-recovery:';

/** 核查回合内不允许直接启动、取消或改写目标；核查工具与状态查询保持可用。 */
const DENIED_IN_RECOVERY_TURN = new Set([
  'delivery_goal_create', 'delivery_goal_execute', 'delivery_goal_cancel', 'delivery_goal_amend',
  'delivery_goal_workspace_archive', 'task_delegate', 'goal_review_upgrade', 'goal_review_revise',
]);

/** 异步准入结论：unknown 表示证据暂时读不到，既不能确认有效，也不能当作主体变更。 */
export type RecoveryValidity = boolean | 'unknown';

export class GoalRecoveryRelay {
  constructor(readonly protocol: DeliveryProtocol, readonly inbox: RelayInbox,
    readonly assess: (goalId: string) => RecoveryAssessment,
    readonly assessAsync?: (goalId: string) => Promise<RecoveryAssessment>) {}

  /** 后台过期检查与领取先异步核实 OS；核心消息准入只复核快照及实时磁盘证据。 */
  async validAsync(event: RelayEvent): Promise<RecoveryValidity> {
    const id=this.goalId(event); if(!id)return false;
    try {
      const goal=this.protocol.getGoal(id);
      if(goal.activeRunId!==event.runId || goal.status!=='needs_reconciliation')return false;
      const assessment=await (this.assessAsync?.(id) ?? this.assess(id));
      if(assessment.action==='handoff-check' && assessment.executable && assessment.fingerprint===event.revision) return this.valid(event);
      // 进程探针超时/命令失败时，“已停止”会暂时读成“不可核实”，指纹随之漂移。
      // 这不是主体变更；保留事件等待下一轮，避免把一次读不到误判成取消。
      return assessment.processEvidenceUnknown ? 'unknown' : false;
    }catch{return 'unknown';}
  }

  goalId(event: RelayEvent): string | undefined {
    return event.subject.startsWith(PREFIX) ? event.subject.slice(PREFIX.length) : undefined;
  }

  toolAllowed(event: RelayEvent, name: string): boolean {
    if (!this.goalId(event)) return true;
    return !DENIED_IN_RECOVERY_TURN.has(name);
  }

  /** 事件只在“可核查且指纹一致”时有效；核查结果登记后自然失效。 */
  valid(event: RelayEvent): boolean {
    const id = this.goalId(event);
    if (!id) return false;
    try {
      const goal = this.protocol.getGoal(id);
      if (goal.activeRunId !== event.runId || goal.status !== 'needs_reconciliation') return false;
      const assessment = this.assess(id);
      return assessment.action === 'handoff-check' && assessment.executable && assessment.fingerprint === event.revision;
    } catch { return false; }
  }

  /** 幂等唤醒：同一证据版本重复 tick 不会产生第二个事件。 */
  wake(goalId: string, assessment?: RecoveryAssessment): boolean {
    let current: RecoveryAssessment;
    try { current = assessment ?? this.assess(goalId); } catch { return false; }
    if (current.action !== 'handoff-check' || !current.executable || !current.runId) return false;
    const eventId = this.inbox.enqueue({ kind: 'reconcile', subject: `${PREFIX}${goalId}`, runId: current.runId, revision: current.fingerprint });
    this.inbox.recoverRecoveryEvent(eventId);
    return true;
  }

  /** 已有持久核查记录时结束孤儿事件；业务状态仍由目标协议决定。 */
  reconcile(goalId: string): void {
    this.inbox.reconcileRecoveryEvents(`${PREFIX}${goalId}`, event => this.protocol.recoveryDisposition(goalId, event.runId, event.revision));
  }

  render(event: RelayEvent): string {
    const id = this.goalId(event)!;
    // 同一条核查事件再次进入会话：先对账已读证据与已有判断，只补未完成核查。
    const recovery = event.recoveryCount > 0
      ? '此前同一条核查事件已注入，但没有提交结论；先调用 goal_recovery_begin 核对已读取的证据与已有判断，' +
        '只补未完成的核查，不重复登记续作意图。\n' +
        '先对账再执行：核对后仍缺的证据与判断要实际补齐并提交结论，不能只读不判。\n'
      : '';
    return `[${recovery ? '执行中断核查·重注入' : '执行中断待核查'}] goal_id=${id} run_id=${event.runId} event_id=${event.id}\n` +
      recovery +
      '原 run 因执行超时中断，退出收据、阶段文件与进程身份记录均已保留。第一步调用 goal_recovery_begin，按返回的精确路径读取退出收据、drift 与部分成果；不要先猜路径。' +
      '核查时只读正式产物；会写文件的验证在独立临时副本中运行，不补写正式成果。' +
      '结论用 goal_recovery_submit 提交：continue（登记同一目标的新 run）、wait（等待指定证据）、escalate（升级用户决定）。' +
      '“收到”或事件被注入本身都不算处理完成；只有持久核查记录才结束事件。' +
      '超时或未提交结果都不代表业务成功，也不代表任务失败。';
  }
}
