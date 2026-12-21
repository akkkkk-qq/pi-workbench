import { DatabaseSync } from 'node:sqlite';
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { DeliveryGoal, DeliveryProtocol } from './delivery-protocol.ts';
import type { GoalOrchestrator } from './goal-orchestrator.ts';
import type { RelayEvent, RelayInbox } from './relay-inbox.ts';

interface BackgroundGoal {
  goalId: string; workspace: string; timeoutMs: number; revision: number;
  notes: string[]; runId: string | null; reviewRevision: number | null;
}

/** 持久化后台接续参数；只管理显式提交的新任务，不自动接管历史目标。 */
export class BackgroundGoals {
  readonly db: DatabaseSync;
  constructor(path: string, readonly protocol: DeliveryProtocol, readonly orchestrator: GoalOrchestrator,
    readonly inbox: RelayInbox) {
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS background_goals (
        goal_id TEXT PRIMARY KEY, workspace TEXT NOT NULL, timeout_ms INTEGER NOT NULL,
        revision INTEGER NOT NULL DEFAULT 0, notes_json TEXT NOT NULL DEFAULT '[]',
        run_id TEXT, review_revision INTEGER);
      CREATE TABLE IF NOT EXISTS background_information_answers (
        answer_key TEXT PRIMARY KEY,goal_id TEXT NOT NULL,note TEXT NOT NULL);`);
  }
  close(): void { this.db.close(); }
  goals(): DeliveryGoal[] {
    return this.db.prepare('SELECT goal_id FROM background_goals').all().map(row => this.protocol.getGoal(String(row.goal_id)));
  }
  get(goalId: string): BackgroundGoal | undefined {
    const row = this.db.prepare('SELECT * FROM background_goals WHERE goal_id=?').get(goalId);
    return row ? { goalId, workspace: String(row.workspace), timeoutMs: Number(row.timeout_ms),
      revision: Number(row.revision), notes: JSON.parse(String(row.notes_json)),
      runId: row.run_id == null ? null : String(row.run_id),
      reviewRevision: row.review_revision == null ? null : Number(row.review_revision) } : undefined;
  }
  async submit(goalId: string, workspace: string, timeoutMs: number): Promise<DeliveryGoal> {
    const goal = this.protocol.getGoal(goalId);
    const prior = this.get(goalId);
    // 重复调用只是读取，不能把超时或失联解释为允许重派。
    if (prior) {
      if (prior.workspace !== workspace || prior.timeoutMs !== timeoutMs) throw Error('已登记后台执行；不能覆盖项目或超时参数');
      const queued=this.protocol.queuedExecutions().find(q=>q.goal_id===goalId&&q.error);
      if(queued) {
        if(this.protocol.executionOwned(goalId)||!['planning','rework','executed'].includes(goal.status))throw Error('原运行仍未知，不能用排队重试替代对账');
        this.protocol.queueExecution(goalId,workspace,timeoutMs,'background');
        return this.advance(goalId);
      }
      if(goal.status==='rework'&&this.protocol.hasPendingRework(goalId))return this.advance(goalId,true);
      return goal;
    }
    if (!['planning', 'rework', 'executed'].includes(goal.status)) throw Error(`当前状态 ${goal.status}，不能转入后台执行`);
    this.db.prepare('INSERT INTO background_goals(goal_id,workspace,timeout_ms) VALUES(?,?,?)').run(goalId, workspace, timeoutMs);
    return this.advance(goalId);
  }
  /** 补充变成后续执行和主 Agent 验收的要求；不宣称已送给正在运行的 worker。 */
  rememberInformation(goalId:string,text:string,answerKey:string):void{
    if(this.get(goalId)){this.amend(goalId,text,answerKey);return;}
    // 主 Pi 有限执行走 dispatch，不登记 background_goals；字段要求由新标准进入后续 Coder prompt。
    const goal=this.protocol.getGoal(goalId);
    if(!['running','executed','verifying','rework'].includes(goal.status))throw Error('原目标当前不能登记信息回复');
    this.db.prepare('INSERT OR IGNORE INTO background_information_answers(answer_key,goal_id,note) VALUES(?,?,?)').run(answerKey,goalId,text.trim());
    const prior=this.db.prepare('SELECT * FROM background_information_answers WHERE answer_key=?').get(answerKey)!;
    if(prior.goal_id!==goalId||prior.note!==text.trim())throw Error('同一回复不能改变原目标或内容');
  }

  amend(goalId: string, text: string, answerKey?:string): { revision: number; state: string } {
    if (!text.trim()) throw Error('补充要求不能为空');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const current = this.get(goalId);
      const goal = this.protocol.getGoal(goalId);
      if (!current) throw Error('目标未登记后台执行');
      if (!['planning', 'running', 'executed', 'verifying', 'rework'].includes(goal.status)) throw Error(`状态 ${goal.status} 不允许追加；核对结果后另建后续任务`);
      if(answerKey){
        const prior=this.db.prepare('SELECT * FROM background_information_answers WHERE answer_key=?').get(answerKey);
        if(prior){
          if(prior.goal_id!==goalId||prior.note!==text.trim())throw Error('同一回复不能改变原目标或内容');
          this.db.exec('COMMIT');return {revision:current.revision,state:'queued_for_acceptance'};
        }
        this.db.prepare('INSERT INTO background_information_answers(answer_key,goal_id,note) VALUES(?,?,?)').run(answerKey,goalId,text.trim());
      }
      const notes = [...current.notes, text.trim()];
      this.db.prepare('UPDATE background_goals SET notes_json=?,revision=revision+1 WHERE goal_id=?').run(JSON.stringify(notes), goalId);
      this.db.exec('COMMIT');
      return { revision: current.revision + 1, state: 'queued_for_acceptance' };
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  async advance(goalId: string, explicitRework = false): Promise<DeliveryGoal> {
    const setting = this.get(goalId);
    if (!setting) throw Error('缺少后台执行登记');
    let goal = this.protocol.getGoal(goalId);
    if (this.protocol.executionOwned(goalId)) return goal;
    // 主验收的业务返工由主 Agent 显式提交，不由定时 advance 启动；executed 同样只等主 Agent 验收。
    if (!explicitRework && goal.status === 'rework' && this.protocol.hasPendingRework(goalId)) return goal;
    if (goal.status === 'executed') return goal;
    if (['planning', 'rework'].includes(goal.status)) {
      let supplement = setting.notes.length
        ? `\n用户补充要求（版本 ${setting.revision}）：\n${setting.notes.map((text, i) => `${i + 1}. ${text}`).join('\n')}\n必须与原需求一起落实这些补充要求。` : '';
      if (goal.status === 'rework') supplement += `\n此前验收未通过，返工须解决：${JSON.stringify(goal.verification)}`;
      goal = await this.orchestrator.launchStage(goalId, setting.timeoutMs, setting.workspace, supplement);
      this.db.prepare('UPDATE background_goals SET run_id=?,review_revision=? WHERE goal_id=?').run(goal.activeRunId, null, goalId);
      return goal;
    }
    if (['running', 'verifying', 'needs_reconciliation', 'cancelling'].includes(goal.status) && goal.activeRunId) {
      const dir = join(this.orchestrator.stateRoot, goalId, goal.activeRunId, 'coder');
      // 有启动记录无退出收据时继续等；只读身份观察不会引发重派。
      if (!existsSync(join(dir, 'result.json')) && goal.status !== 'cancelling') {
        const request = join(dir, 'request.json');
        if (!existsSync(request) || Date.now() > statSync(request).mtimeMs + setting.timeoutMs + 30_000) {
          throw Error('后台阶段缺少启动或退出收据，保留不确定状态，不自动重跑');
        }
        return goal;
      }
      if (goal.status === 'cancelling' && existsSync(join(dir, 'request.json')) && !existsSync(join(dir, 'result.json'))) return goal;
      goal = await this.orchestrator.recover(goalId);
    }
    return goal;
  }
  /** 同一终态只产生一个事件，重载后重复观察也不会生成第二个事件。 */
  publish(goal: DeliveryGoal): void {
    if (!this.get(goal.id) || !goal.activeRunId || !['accepted', 'delivered', 'blocked', 'cancelled', 'abandoned', 'needs_reconciliation'].includes(goal.status)) return;
    this.inbox.enqueue({ kind: 'result', subject: `goal:${goal.id}`, runId: goal.activeRunId, revision: goal.status });
  }
  valid(event: RelayEvent): boolean {
    if (!event.subject.startsWith('goal:')) return false;
    try {
      const goal = this.protocol.getGoal(event.subject.slice(5));
      return !!this.get(goal.id) && goal.activeRunId === event.runId && goal.status === event.revision;
    } catch { return false; }
  }
  render(event: RelayEvent): string {
    const goalId = event.subject.slice(5);
    const goal = this.protocol.getGoal(goalId);
    const setting = this.get(goalId);
    return `[后台交付事件] goal_id=${goalId} run_id=${event.runId} status=${goal.status}\nevent_id=${event.id}\n` +
      `先调用 delivery_goal_status 核对当前 run、主 Agent 验收与真实送达凭据。补充要求版本=${setting?.revision ?? 0}。` +
      '需要记住的已确认长期约定用 memory 保存；任务状态不写入长期记忆。' +
      'delivered 后结束当前对话任务关联；blocked 或 needs_reconciliation 说明具体缺口并请求必要决策。' +
      '最后调用 task_event_finish，以实际任务状态、产物或回执路径为证据结束事件，不得只回复收到。';
  }
}
