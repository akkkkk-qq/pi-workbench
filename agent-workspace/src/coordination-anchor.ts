import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { DeliveryGoal } from './delivery-protocol.ts';

export interface CoordinationAnchor {
  id: number; goalId: string; title: string; scope: string;
  notes: Array<{ at: number; text: string }>;
  state: 'active' | 'cleared'; reason: string | null; updatedAt: number;
}

/**
 * 保存“这段对话正在处理哪个任务”，使主 Agent 在下一轮或重启后仍能承接讨论。
 * 这里只保存关联与补充要求；执行、验收、投递状态仍以交付协议的收据为准。
 * 建立关联不授权 worker 执行，清除关联也不取消任务。
 */
export class CoordinationAnchorStore {
  readonly db: DatabaseSync;
  constructor(path: string, private readonly now = Date.now) {
    mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    // 焦点仅定位对话，不限制活动任务数；保留原表中的范围、备注和历史。
    this.db.exec(`PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS coordination_anchor (
        id INTEGER PRIMARY KEY, goal_id TEXT NOT NULL, title TEXT NOT NULL,
        scope TEXT NOT NULL, notes_json TEXT NOT NULL, state TEXT NOT NULL,
        reason TEXT, updated_at INTEGER NOT NULL);
      DROP INDEX IF EXISTS coordination_anchor_one_active;
      CREATE UNIQUE INDEX IF NOT EXISTS coordination_anchor_active_goal
      ON coordination_anchor(goal_id) WHERE state='active';
      CREATE TABLE IF NOT EXISTS coordination_focus (id INTEGER PRIMARY KEY CHECK(id=1),goal_id TEXT NOT NULL);
      INSERT OR IGNORE INTO coordination_focus SELECT 1,goal_id FROM coordination_anchor WHERE state='active' ORDER BY updated_at DESC LIMIT 1;`);
  }
  close(): void { this.db.close(); }
  /** 只结束协议已投递或已确认取消的对话关联；不释放浏览器账号，也不修改目标、收据与备注。 */
  releaseResolved(goals:{getGoal(id:string):{status:string;delivery:unknown}}):boolean {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      let changed=false;
      for(const current of this.list()) {
      const goal=goals.getGoal(current.goalId);
      // cancelling 仍可能有存活进程或缺失收据；其他失败/未知状态也不能当作已结束。
      const resolved=goal.status==='cancelled'||goal.status==='delivered'&&Boolean(goal.delivery);
      if(!resolved)continue;
      this.db.prepare("UPDATE coordination_anchor SET state='cleared',reason=?,updated_at=? WHERE id=? AND state='active'")
        .run(`交付协议已确认 ${goal.status}，自动结束历史协调关联`,this.now(),current.id);
      changed=true;
      }
      this.db.exec('COMMIT');return changed;
    }catch(error){this.db.exec('ROLLBACK');throw error;}
  }
  // 读取持久记录而非模型记忆；没有记录时保留“未关联”，不猜测当前任务。
  list():CoordinationAnchor[] {
    return this.db.prepare("SELECT goal_id FROM coordination_anchor WHERE state='active' ORDER BY id").all().map(row=>this.get(String(row.goal_id))!);
  }
  current(): CoordinationAnchor | undefined {
    const focus=this.db.prepare('SELECT goal_id FROM coordination_focus WHERE id=1').get();
    return focus?this.get(String(focus.goal_id)):undefined;
  }
  get(goalId:string): CoordinationAnchor | undefined {
    const row = this.db.prepare("SELECT * FROM coordination_anchor WHERE state='active' AND goal_id=?").get(goalId);
    if (!row) return undefined;
    return { id: Number(row.id), goalId: String(row.goal_id), title: String(row.title),
      scope: String(row.scope), notes: JSON.parse(String(row.notes_json)),
      state: 'active', reason: row.reason === null ? null : String(row.reason), updatedAt: Number(row.updated_at) };
  }
  /** 每轮只注入承接所需的定位信息；完整标准和收据仍从现有工具按需读取。 */
  context(goals:{getGoal(id:string):DeliveryGoal}) {
    const anchor=this.current();
    // 显式空快照避免再花一个模型回合确认“没有任务”；读取失败向上传递，不伪装为空。
    const tasks=this.list().map(item=>({anchor:item,status:goals.getGoal(item.goalId).status}));
    if(!anchor)return {anchor:null,goal:null,tasks};
    const goal=goals.getGoal(anchor.goalId);
    return {anchor,tasks,goal:{id:goal.id,status:goal.status,activeRunId:goal.activeRunId,
      reworkCount:goal.reworkCount,maxReworks:goal.maxReworks,reviewPolicy:goal.reviewPolicy,reviewState:goal.reviewState}};
  }
  set(goalId: string, title: string, scope: string): CoordinationAnchor {
    if (![goalId, title, scope].every(value => value.trim())) throw Error('任务、标题和范围不能为空');
    // 提前取得写锁，让“读取旧记录→修改”成为整体，避免并发覆盖。
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.get(goalId);
      // 相同参数重复设置可安全返回；换任务或改原范围必须走明确的协调步骤。
      if (existing) {
        if (existing.scope !== scope || existing.title !== title) throw Error('当前任务已关联；补充要求使用 note，不能覆盖原范围');
        this.db.prepare('INSERT OR REPLACE INTO coordination_focus VALUES(1,?)').run(goalId);
        this.db.exec('COMMIT');
        return existing;
      }
      this.db.prepare("INSERT INTO coordination_anchor(goal_id,title,scope,notes_json,state,updated_at) VALUES(?,?,?,'[]','active',?)")
        .run(goalId, title, scope, this.now());
      this.db.prepare('INSERT OR REPLACE INTO coordination_focus VALUES(1,?)').run(goalId);
      const result = this.current()!;
      this.db.exec('COMMIT');
      return result;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  // 补充只写入对话记录；调用方仍需单独通知 worker，并核对是否送达。
  note(text: string, goalId?:string): CoordinationAnchor {
    if (!text.trim()) throw Error('补充要求不能为空');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const current = this.select(goalId);
      if (!current) throw Error('当前没有活动任务');
      const at = this.now();
      current.notes.push({ at, text });
      this.db.prepare('UPDATE coordination_anchor SET notes_json=?,updated_at=? WHERE id=?')
        .run(JSON.stringify(current.notes), at, current.id);
      const result = this.get(current.goalId)!;
      this.db.exec('COMMIT');
      return result;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  // 保留结束原因与历史记录；此操作不终止进程、不改变目标状态。
  clear(reason: string, goalId?:string): void {
    if (!reason.trim()) throw Error('结束协调必须说明原因');
    const current=this.select(goalId);
    if(!current)throw Error('当前没有活动任务');
    const result = this.db.prepare("UPDATE coordination_anchor SET state='cleared',reason=?,updated_at=? WHERE state='active' AND id=?")
      .run(reason, this.now(),current.id);
    if (!result.changes) throw Error('当前没有活动任务');
  }
  private select(goalId?:string) {
    if(goalId)return this.get(goalId);
    const tasks=this.list();
    if(tasks.length>1)throw Error('多个活动任务，请明确 goal_id；不能把当前焦点当作回复归属');
    return tasks[0];
  }
}
