import type { DeliveryProtocol } from './delivery-protocol.ts';
import type { GoalOrchestrator } from './goal-orchestrator.ts';

/** Timer is only a wake-up mechanism. All authority and recovery state lives in SQLite. */
export class GoalScheduler {
  private timer?: NodeJS.Timeout;
  private stopped = false;
  private jobs = new Set<Promise<void>>();
  constructor(readonly protocol: DeliveryProtocol, readonly orchestrator: Pick<GoalOrchestrator, 'execute'>,
    readonly notify: (text: string) => Promise<unknown> = async () => { throw Error('未配置通知渠道'); }) {}
  start(): void {
    if (this.timer) return;
    this.stopped = false;
    this.timer = setInterval(() => this.tick(),10000);
    this.timer.unref();
    this.tick();
  }
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await Promise.allSettled([...this.jobs]);
  }
  tick(now = Date.now()): void {
    if (this.stopped) return;
    try {
      // 纯提醒直接使用现有通知通道，不经过模型、Coder 或验收。
      for (const item of this.protocol.claimDueReminders(now)) {
        const job=Promise.resolve().then(()=>this.notify(item.text))
          .then(receipt=>this.protocol.finishReminder(item.id,receipt))
          .catch(()=>{ /* 发送或持久化结果不确定时保留 unknown，重启不自动补发。 */ });
        this.jobs.add(job);
        void job.finally(()=>this.jobs.delete(job));
      }
      for (const item of this.protocol.dueSchedules(now)) {
        if (this.protocol.executionOwned(item.goal_id)) continue;
        const job = this.orchestrator.execute(item.goal_id,900000,item.workspace)
          .then(() => {})
          .catch(error => {
            // Another process may have won the execution lease. Never label that an execution failure.
            if (!this.protocol.executionOwned(item.goal_id) && this.protocol.getGoal(item.goal_id).status === 'planning') {
              this.protocol.scheduleIssue(item.id,String(error));
            }
          });
        this.jobs.add(job);
        void job.finally(() => this.jobs.delete(job));
      }
      for (const item of this.protocol.schedules()) {
        if (item.state !== 'attention' || !this.protocol.claimScheduleNotice(item.id)) continue;
        const job = this.notify(`定时安排启动失败，需要核查。安排：${item.id}\n目标：${item.goal_id}\n原因：${item.error}`)
          .then(receipt => this.protocol.finishScheduleNotice(item.id,receipt))
          .catch(() => { /* Unknown send is durable; never blindly resend. */ });
        this.jobs.add(job);
        void job.finally(() => this.jobs.delete(job));
      }
    } catch (error) { console.error('[goal-scheduler] tick failed',error instanceof Error ? error.message : 'unknown error'); }
  }
}
