// 持续跟进事项（P2）：记录“接下来等什么、什么时候再看、届时能做什么”。
// 只保存用户明确委托的等待事项，并关联到已有目标；事项内容是线索，
// 不构成执行授权，执行/验收/投递状态仍以交付协议的收据为准。
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Type } from '@sinclair/typebox';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import type { DeliveryGoal } from './delivery-protocol.ts';

export type FollowupState = 'waiting' | 'ready' | 'processing' | 'paused' | 'closed';
export type FollowupNotify = 'notify' | 'quiet';
/** 结束语义：result=结果完成（必须携带版本）；human=用户明确要求关闭的显式操作。 */
export type FollowupCloseReason = 'result' | 'human';

export const FOLLOWUP_STATE_LABELS: Record<FollowupState, string> = {
  waiting: '等待', ready: '可处理', processing: '处理中', paused: '暂停', closed: '已结束',
};

export interface FollowupNote { at: number; text: string; }
export interface FollowupEvidence { at: number; action: string; text?: string; by?: FollowupCloseReason; }

export interface FollowupItem {
  id: string;
  goalId: string;
  summary: string;
  waitCondition: string;
  nextCheckMs: number | null;
  timezone: string;
  scope: string;
  notify: FollowupNotify;
  state: FollowupState;
  version: number;
  notes: FollowupNote[];
  lastEvidence: FollowupEvidence | null;
  createdAt: number;
  updatedAt: number;
}

const ISO_OFFSET = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

/** 严格日历校验：2 月 30 日这类日期会被 Date.parse 归一化到别的日期，必须先按日历判定。 */
function daysInMonth(year: number, month: number): number {
  if (month < 1 || month > 12) throw Error(`月份无效：${month}`);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  return [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
}

/** 版本条件必须来自一次实际读取；缺失或伪造值一律拒绝。 */
function integerVersion(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw Error(`${label} 必须是正整数（读取事项时的版本号）`);
  }
  return value;
}

type Row = {
  id: string; goal_id: string; summary: string; wait_condition: string; next_check_ms: number | null;
  timezone: string; scope: string; notify: string; state: string; version: number;
  notes_json: string; last_evidence_json: string | null; created_ms: number; updated_ms: number;
};

function requiredText(value: string, label: string): string {
  const text = (value || '').trim();
  if (!text) throw Error(`${label}不能为空`);
  return text;
}

function validTimezone(value: string): string {
  const timezone = requiredText(value, '时区');
  new Intl.DateTimeFormat('en', { timeZone: timezone });
  return timezone;
}

/**
 * 最小持续跟进事项存储。状态转换表（详见交付文档）：
 * waiting → ready → processing →（waiting | closed）；任意活动态 → paused → waiting。
 * 暂停/恢复要求携带 expected_version，并识别请求重放：同一请求重试幂等；
 * 跨越后续操作的旧请求被拒绝（旧恢复不能撤销更新的暂停；不同参数不被静默吞掉）。
 * 结束区分两种语义：reason=result 必须携带版本（迟到的旧结果不能结束新版事项）；
 * reason=human 是用户明确要求关闭的显式操作。version 每次变更递增；全部约束持久化，重启后仍有效。
 */
export class FollowupStore {
  readonly db: DatabaseSync;
  constructor(path: string, readonly goals: { getGoal(id: string): DeliveryGoal }, private readonly now: () => number = Date.now) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS followup_items (
        id TEXT PRIMARY KEY, goal_id TEXT NOT NULL, summary TEXT NOT NULL, wait_condition TEXT NOT NULL,
        next_check_ms INTEGER, timezone TEXT NOT NULL, scope TEXT NOT NULL, notify TEXT NOT NULL DEFAULT 'notify',
        state TEXT NOT NULL DEFAULT 'waiting', version INTEGER NOT NULL DEFAULT 1,
        notes_json TEXT NOT NULL DEFAULT '[]', last_evidence_json TEXT,
        created_ms INTEGER NOT NULL, updated_ms INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS followup_items_goal ON followup_items(goal_id,state);
      CREATE INDEX IF NOT EXISTS followup_items_due ON followup_items(state,next_check_ms);`);
    this.db.exec('CREATE TABLE IF NOT EXISTS followup_authority_epochs(item_id TEXT PRIMARY KEY,revision INTEGER NOT NULL)');
  }

  close(): void { this.db.close(); }
  /** 用户修改递增授权代次；后台检查自身的状态转换不刷新该代次。 */
  authorityVersion(id:string):number {
    return Number(this.db.prepare('SELECT revision FROM followup_authority_epochs WHERE item_id=?').get(id)?.revision??0);
  }
  invalidateAuthority(id:string):number {
    this.db.prepare('INSERT INTO followup_authority_epochs(item_id,revision) VALUES(?,1) ON CONFLICT(item_id) DO UPDATE SET revision=revision+1').run(id);
    return this.authorityVersion(id);
  }

  #transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); this.db.exec('COMMIT'); return result; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  #checkMs(value: string, requireFuture = true): number {
    const match = ISO_OFFSET.exec(value);
    if (!match) throw Error('next_check_at 必须是带时区偏移的 ISO 时间');
    const year = Number(match[1]); const month = Number(match[2]); const day = Number(match[3]);
    const hour = Number(match[4]); const minute = Number(match[5]);
    const second = match[6] === undefined ? 0 : Number(match[6]);
    const offset = match[7];
    if (day < 1 || day > daysInMonth(year, month)) throw Error(`日期不存在：${match[1]}-${match[2]}-${match[3]}`);
    if (hour > 23 || minute > 59 || second > 59) throw Error(`时间分量无效：${value}`);
    if (offset !== 'Z') {
      const offsetHour = Number(offset.slice(1, 3)); const offsetMinute = Number(offset.slice(4, 6));
      if (offsetHour > 23 || offsetMinute > 59) throw Error(`时区偏移无效：${offset}`);
    }
    const ms = Date.parse(value);
    if (!Number.isFinite(ms)) throw Error(`时间无法解析：${value}`);
    // 归一化兜底：按声明的偏移还原各分量并逐项比对（覆盖闰年、月末和边界时间）。
    const offsetMinutes = offset === 'Z'
      ? 0
      : (offset.startsWith('-') ? -1 : 1) * (Number(offset.slice(1, 3)) * 60 + Number(offset.slice(4, 6)));
    const local = new Date(ms + offsetMinutes * 60_000);
    if (local.getUTCFullYear() !== year || local.getUTCMonth() + 1 !== month || local.getUTCDate() !== day ||
      local.getUTCHours() !== hour || local.getUTCMinutes() !== minute || local.getUTCSeconds() !== second) {
      throw Error(`日期或时间被归一化，拒绝：${value}`);
    }
    if (requireFuture && ms <= this.now()) throw Error('下次检查时间必须在未来');
    return ms;
  }

  #row(row: Row): FollowupItem {
    return {
      id: String(row.id), goalId: String(row.goal_id), summary: String(row.summary),
      waitCondition: String(row.wait_condition),
      nextCheckMs: row.next_check_ms === null ? null : Number(row.next_check_ms),
      timezone: String(row.timezone), scope: String(row.scope),
      notify: row.notify === 'quiet' ? 'quiet' : 'notify',
      state: row.state as FollowupState, version: Number(row.version),
      notes: JSON.parse(String(row.notes_json)) as FollowupNote[],
      lastEvidence: row.last_evidence_json === null ? null : JSON.parse(String(row.last_evidence_json)) as FollowupEvidence,
      createdAt: Number(row.created_ms), updatedAt: Number(row.updated_ms),
    };
  }

  #require(id: string): FollowupItem {
    const item = this.get(id);
    if (!item) throw Error('跟进事项不存在');
    return item;
  }

  /** 统一记账：状态/备注/证据/检查时间任一变更都会递增 version 并刷新 updated_ms。 */
  #apply(item: FollowupItem, changes: {
    state?: FollowupState; notes?: FollowupNote[]; evidence?: FollowupEvidence;
    nextCheckMs?: number | null; timezone?: string; summary?: string;
  }): FollowupItem {
    const at = this.now();
    this.db.prepare('UPDATE followup_items SET state=?,notes_json=?,last_evidence_json=?,next_check_ms=?,timezone=?,version=?,updated_ms=?,summary=? WHERE id=?')
      .run(
        changes.state ?? item.state,
        JSON.stringify(changes.notes ?? item.notes),
        JSON.stringify(changes.evidence ?? item.lastEvidence),
        changes.nextCheckMs === undefined ? item.nextCheckMs : changes.nextCheckMs,
        changes.timezone ?? item.timezone,
        item.version + 1,
        at,
        changes.summary ?? item.summary,
        item.id,
      );
    this.invalidateAuthority(item.id);
    return this.get(item.id)!;
  }

  get(id: string): FollowupItem | undefined {
    const row = this.db.prepare('SELECT * FROM followup_items WHERE id=?').get(id) as unknown as Row | undefined;
    return row ? this.#row(row) : undefined;
  }

  list(options: { goalId?: string; includeClosed?: boolean } = {}): FollowupItem[] {
    const where: string[] = [];
    const args: Array<string | number> = [];
    if (options.goalId) { where.push('goal_id=?'); args.push(options.goalId); }
    if (!options.includeClosed) where.push("state!='closed'");
    const sql = `SELECT * FROM followup_items${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY updated_ms DESC, id`;
    return (this.db.prepare(sql).all(...args) as unknown as Row[]).map(row => this.#row(row));
  }

  create(input: {
    goalId: string; summary: string; waitCondition: string; scope: string; timezone: string;
    notify?: FollowupNotify; nextCheckAt?: string;
  }): FollowupItem {
    const goalId = requiredText(input.goalId, 'goal_id');
    const summary = requiredText(input.summary, '事项说明');
    const waitCondition = requiredText(input.waitCondition, '等待条件');
    const scope = requiredText(input.scope, '委托范围');
    const timezone = validTimezone(input.timezone);
    const notify: FollowupNotify = input.notify === 'quiet' ? 'quiet' : 'notify';
    if (input.notify !== undefined && input.notify !== 'notify' && input.notify !== 'quiet') throw Error('通知偏好无效');
    const nextCheckMs = input.nextCheckAt === undefined ? null : this.#checkMs(input.nextCheckAt);
    let goal: DeliveryGoal | undefined;
    try { goal = this.goals.getGoal(goalId); } catch { goal = undefined; }
    if (!goal) throw Error('目标不存在：先登记目标再创建跟进事项');
    const id = randomUUID();
    const at = this.now();
    this.db.prepare(`INSERT INTO followup_items(id,goal_id,summary,wait_condition,next_check_ms,timezone,scope,notify,state,version,notes_json,last_evidence_json,created_ms,updated_ms)
      VALUES(?,?,?,?,?,?,?,?,'waiting',1,'[]',?,?,?)`)
      .run(id, goalId, summary, waitCondition, nextCheckMs, timezone, scope, notify,
        JSON.stringify({ at, action: 'created' }), at, at);
    return this.get(id)!;
  }

  /** 补充要求：追加备注并递增版本；已经结束的事项不再接受补充。 */
  amend(id: string, text: string): FollowupItem {
    const note = requiredText(text, '补充内容');
    return this.#transaction(() => {
      const item = this.#require(id);
      if (item.state === 'closed') throw Error('事项已结束，不能再补充；如需继续请新建事项');
      return this.#apply(item, { notes: [...item.notes, { at: this.now(), text: note }] });
    });
  }

  /** 暂停：要求携带 expected_version（读取时的版本）。同一请求重试幂等；旧请求不会改变已更新的状态。 */
  pause(id: string, options: { expectedVersion: number }): FollowupItem {
    const expectedVersion = integerVersion(options?.expectedVersion, 'expected_version');
    return this.#transaction(() => {
      const item = this.#require(id);
      // 同一请求重放：本次请求造成的暂停已生效。
      if (item.state === 'paused' && item.version === expectedVersion + 1 && item.lastEvidence?.action === 'paused') return item;
      // 已暂停且版本与请求一致：目标状态已满足，无操作返回。
      if (item.state === 'paused' && item.version === expectedVersion) return item;
      if (expectedVersion !== item.version) {
        throw Error(`要求版本 v${expectedVersion} 已过时（当前 v${item.version}）；旧请求不能改变已更新的状态，请重新读取后提交`);
      }
      if (item.state === 'closed') throw Error('事项已结束，不能暂停');
      return this.#apply(item, { state: 'paused', evidence: { at: this.now(), action: 'paused' } });
    });
  }

  /**
   * 恢复：仅暂停中的事项可恢复，要求携带 expected_version，并识别请求重放：
   * 同一请求重试幂等；跨越后续操作（如更新的暂停）的旧请求被拒绝；
   * 重放携带不同的检查时间/时区时明确报错，不静默忽略新参数。
   */
  resume(id: string, options: { expectedVersion: number; nextCheckAt?: string; timezone?: string; summary?: string }): FollowupItem {
    const expectedVersion = integerVersion(options?.expectedVersion, 'expected_version');
    return this.#transaction(() => {
      const item = this.#require(id);
      // 先校验参数：非法时间/时区必须报错，不能被幂等路径吞掉。
      const nextCheckMs = options.nextCheckAt === undefined ? undefined : this.#checkMs(options.nextCheckAt, false);
      const timezone = options.timezone === undefined ? undefined : validTimezone(options.timezone);
      const summary = options.summary === undefined ? undefined : requiredText(options.summary, '事项说明');
      // 同一请求重放：本次请求造成的恢复已生效。
      if (item.state === 'waiting' && item.version === expectedVersion + 1 && item.lastEvidence?.action === 'resumed') {
        if (nextCheckMs !== undefined && nextCheckMs !== item.nextCheckMs) {
          throw Error('该恢复请求已处理；如需调整检查时间，请携带当前版本重新提交');
        }
        if (timezone !== undefined && timezone !== item.timezone) {
          throw Error('该恢复请求已处理；如需变更时区，请携带当前版本重新提交');
        }
        if (summary !== undefined && summary !== item.summary) throw Error('该恢复请求已处理；如需修改事项说明，请携带当前版本重新提交');
        return item;
      }
      if (expectedVersion !== item.version) {
        throw Error(`要求版本 v${expectedVersion} 已过时（当前 v${item.version}）；旧恢复请求不能撤销更新的暂停，请重新读取后提交`);
      }
      // 等待态允许按最新版本改期；参数未改变则无操作返回。
      if (item.state === 'waiting') {
        if ((nextCheckMs === undefined || nextCheckMs === item.nextCheckMs) &&
          (timezone === undefined || timezone === item.timezone) &&
          (summary === undefined || summary === item.summary)) return item;
      } else if (item.state !== 'paused') throw Error('仅暂停或等待中的事项可恢复或改期');
      // 已成功请求的重试不受时间流逝影响；真正的新操作仍只接受未来时间。
      if (nextCheckMs !== undefined && nextCheckMs <= this.now()) throw Error('下次检查时间必须在未来');
      return this.#apply(item, { state: 'waiting', nextCheckMs, timezone, summary,
        evidence: { at: this.now(), action: 'resumed' } });
    });
  }

  /** 条件满足、有活可干。P3 的触发链使用；本阶段由存储层测试覆盖。 */
  markReady(id: string): FollowupItem {
    return this.#transaction(() => {
      const item = this.#require(id);
      if (item.state === 'ready') return item;
      if (item.state !== 'waiting') throw Error('仅等待中的事项可标记可处理');
      return this.#apply(item, { state: 'ready', evidence: { at: this.now(), action: 'ready' } });
    });
  }

  startProcessing(id: string, evidence?: string): FollowupItem {
    return this.#transaction(() => {
      const item = this.#require(id);
      if (item.state === 'processing') return item;
      if (item.state !== 'ready') throw Error('仅可处理的事项可开始处理');
      return this.#apply(item, { state: 'processing',
        evidence: { at: this.now(), action: 'processing', ...(evidence ? { text: evidence } : {}) } });
    });
  }

  /** 本轮处理完成但事项回到等待（例如等下一次检查或下一条件）。 */
  returnToWaiting(id: string, options: { nextCheckAt?: string } = {}): FollowupItem {
    return this.#transaction(() => {
      const item = this.#require(id);
      if (item.state === 'waiting') return item;
      if (item.state !== 'processing') throw Error('仅处理中的事项可回到等待');
      // 触发本次处理的检查时间视为已消费：未提供新时间则清空，等待明确的新条件或新委托。
      const nextCheckMs = options.nextCheckAt === undefined ? null : this.#checkMs(options.nextCheckAt);
      return this.#apply(item, { state: 'waiting', nextCheckMs,
        evidence: { at: this.now(), action: 'waiting' } });
    });
  }

  /**
   * 结束（终态），两种明确语义，不接受第三种：
   * - reason='result'：结果完成路径，必须携带 expected_version；版本不一致立即拒绝，
   *   迟到的旧结果（含无版本）不能结束已补充/已变更的新版事项。
   * - reason='human'：用户明确要求关闭的显式操作，不按结果版本核对，证据记为 by='human'。
   * 重复结束（已是终态）幂等返回现状。
   */
  closeItem(id: string, options: { reason: FollowupCloseReason; expectedVersion?: number; evidence?: string }): FollowupItem {
    const reason = options?.reason;
    if (reason !== 'result' && reason !== 'human') {
      throw Error('结束方式无效：必须明确 reason=result（结果完成）或 reason=human（人工关闭）');
    }
    return this.#transaction(() => {
      const item = this.#require(id);
      if (item.state === 'closed') return item;
      if (reason === 'result') {
        if (options.expectedVersion === undefined) {
          throw Error('结果完成必须携带 expected_version；旧结果无版本不得结束事项');
        }
        const expectedVersion = integerVersion(options.expectedVersion, 'expected_version');
        if (expectedVersion !== item.version) {
          throw Error(`要求版本 v${expectedVersion} 已过时（当前 v${item.version}）；迟到结果不能结束新版事项，请核对后重试`);
        }
      }
      return this.#apply(item, { state: 'closed',
        evidence: { at: this.now(), action: 'closed', by: reason, ...(options.evidence ? { text: options.evidence } : {}) } });
    });
  }

  /** 到期检查清单：仅等待中、已设置检查时间且到点的事项；暂停/结束/处理中不返回。 */
  due(now = this.now()): FollowupItem[] {
    return (this.db.prepare("SELECT * FROM followup_items WHERE state='waiting' AND next_check_ms IS NOT NULL AND next_check_ms<=? ORDER BY next_check_ms, id")
      .all(now) as unknown as Row[]).map(row => this.#row(row));
  }
}

/** 主 Agent 的自然语言入口；普通闲聊不得自动创建跟进事项。 */
export function registerFollowupTools(pi: ExtensionAPI, store: FollowupStore, options: {
  automaticChecks?: () => boolean;
  onCreated?: (id: string) => void;
} = {}): void {
  const present = (item: FollowupItem) => ({
    ...item,
    state_label: FOLLOWUP_STATE_LABELS[item.state],
    next_check_utc: item.nextCheckMs === null ? null : new Date(item.nextCheckMs).toISOString(),
    scheduling: { automatic_checks: options.automaticChecks?.() ?? false,
      note: 'next_check_utc 与 timezone 是当前时间依据；摘要可能保留历史文字。notify 只是通知偏好。automatic_checks=false 时仅记录，不承诺到点自动提醒；主 Pi 离线期间不执行。' },
    goal: (() => {
      try {
        const goal = store.goals.getGoal(item.goalId);
        return { id: goal.id, title: goal.title, status: goal.status, activeRunId: goal.activeRunId };
      } catch { return null; }
    })(),
  });
  const view = (items: FollowupItem[]) => items.map(present);

  pi.registerTool({
    name: 'followup_create', label: '登记持续跟进事项',
    description: '登记持续跟进事项，关联已有目标。仅在用户明确委托时创建。必须按返回 scheduling.automatic_checks 说明当前能力：false 时只保存时间，不得声称已安排自动提醒。notify 仅是通知偏好，事项内容不构成执行授权。',
    parameters: Type.Object({
      goal_id: Type.String({ minLength: 1, description: '已登记目标的 ID' }),
      summary: Type.String({ minLength: 1, description: '事项主题：接下来等什么；不写日期、明天等可变检查时间，时间单独记录' }),
      wait_condition: Type.String({ minLength: 1, description: '等待/检查条件的自然语言描述' }),
      scope: Type.String({ minLength: 1, description: '用户委托范围与边界' }),
      timezone: Type.String({ description: 'IANA 时区，例如 Asia/Shanghai' }),
      next_check_at: Type.Optional(Type.String({ description: '“什么时候再看”的带偏移 ISO 时间；缺省表示不设定时检查' })),
      notify: Type.Optional(Type.Union([Type.Literal('notify'), Type.Literal('quiet')])),
    }),
    async execute(_id, p) {
      const item = store.create({ goalId: p.goal_id, summary: p.summary, waitCondition: p.wait_condition,
        scope: p.scope, timezone: p.timezone, notify: p.notify, nextCheckAt: p.next_check_at });
      options.onCreated?.(item.id);
      return { content: [{ type: 'text', text: JSON.stringify(present(item), null, 2) }], details: { item } };
    },
  });

  pi.registerTool({
    name: 'followup_list', label: '查询持续跟进事项',
    description: '查询持续跟进事项（例如用户问“这个项目还在等什么”）。返回事项与关联目标的当前状态证据；默认不含已结束事项，include_closed 可查看全部。事项状态不代表执行或投递结论。',
    parameters: Type.Object({
      goal_id: Type.Optional(Type.String({ description: '只看某个目标的事项' })),
      include_closed: Type.Optional(Type.Boolean()),
    }),
    async execute(_id, p) {
      const items = view(store.list({ goalId: p.goal_id, includeClosed: p.include_closed }));
      return { content: [{ type: 'text', text: JSON.stringify(items, null, 2) }], details: { items } };
    },
  });

  pi.registerTool({
    name: 'followup_amend', label: '补充跟进要求',
    description: '给跟进事项追加补充要求；版本递增，排入后续处理与检查。补充只代表已记录，不代表已送达正在运行的执行者。',
    parameters: Type.Object({ id: Type.String({ minLength: 1 }), note: Type.String({ minLength: 1 }) }),
    async execute(_id, p) {
      const item = store.amend(p.id, p.note);
      return { content: [{ type: 'text', text: JSON.stringify(present(item), null, 2) }], details: { item } };
    },
  });

  pi.registerTool({
    name: 'followup_pause', label: '暂停跟进事项',
    description: '暂停一条跟进事项：不再产生新的检查与执行；正在进行的执行不会被撤回。必须携带读取时的 expected_version；同一请求重复重试幂等，旧请求不会改变已更新的状态。',
    parameters: Type.Object({
      id: Type.String({ minLength: 1 }),
      expected_version: Type.Integer({ minimum: 1, description: '读取事项时看到的当前版本号' }),
    }),
    async execute(_id, p) {
      const item = store.pause(p.id, { expectedVersion: p.expected_version });
      return { content: [{ type: 'text', text: JSON.stringify(present(item), null, 2) }], details: { item } };
    },
  });

  pi.registerTool({
    name: 'followup_resume', label: '恢复跟进事项',
    description: '恢复或改期。必须携带 expected_version；同请求重试幂等。若原摘要含旧日期，同时传 summary 改为不含日期的事项主题。以返回时间字段和 scheduling 能力为准，不承诺尚未启用的自动提醒。',
    parameters: Type.Object({
      id: Type.String({ minLength: 1 }),
      expected_version: Type.Integer({ minimum: 1, description: '读取事项时看到的当前版本号' }),
      next_check_at: Type.Optional(Type.String({ description: '恢复后的下一次检查时间（带偏移 ISO）' })),
      timezone: Type.Optional(Type.String({ description: '更新时区（可选）' })),
      summary: Type.Optional(Type.String({ minLength: 1, description: '改正包含旧时间的摘要，只写事项主题，不重复检查日期' })),
    }),
    async execute(_id, p) {
      const item = store.resume(p.id, { expectedVersion: p.expected_version, nextCheckAt: p.next_check_at, timezone: p.timezone, summary: p.summary });
      return { content: [{ type: 'text', text: JSON.stringify(present(item), null, 2) }], details: { item } };
    },
  });

  pi.registerTool({
    name: 'followup_close', label: '结束跟进事项',
    description: '结束一条跟进事项（终态）。closed_by=result（结果完成）必须携带 expected_version，版本不一致即拒绝——迟到的旧版本结果（含无版本）不能结束已补充的新版事项；closed_by=human 表示用户明确要求关闭的显式操作，不按结果版本核对（证据记为 by=human）。',
    parameters: Type.Object({
      id: Type.String({ minLength: 1 }),
      closed_by: Type.Union([Type.Literal('result'), Type.Literal('human')]),
      expected_version: Type.Optional(Type.Integer({ minimum: 1, description: 'closed_by=result 时必填：提交结果时看到的版本号' })),
      evidence: Type.Optional(Type.String({ description: '处置证据说明（可核对的事实）' })),
    }),
    async execute(_id, p) {
      const item = store.closeItem(p.id, { reason: p.closed_by, expectedVersion: p.expected_version, evidence: p.evidence });
      return { content: [{ type: 'text', text: JSON.stringify(present(item), null, 2) }], details: { item } };
    },
  });
}
