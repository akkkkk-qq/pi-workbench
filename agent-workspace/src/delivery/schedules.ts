import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { isAbsolute, parse, resolve } from 'node:path';
import type { DeliveryContext } from './context.ts';
import type { AcceptanceCriterion, ScheduledGoal, ScheduledReminder } from './types.ts';

export function scheduleReminder(
  ctx: DeliveryContext,
  input: { requestId: string; text: string; dueAt: string; timezone: string; graceMs?: number },
  now = Date.now(),
): ScheduledReminder {
  if (!input.requestId.trim() || !input.text.trim() || input.text.length > 3000) throw Error('提醒请求标识和内容必填，内容最多 3000 字符');
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/.test(input.dueAt)) throw Error('提醒时间必须带明确时区偏移');
  const due = Date.parse(input.dueAt), grace = input.graceMs ?? 300000, text = input.text.trim();
  if (!Number.isFinite(due)) throw Error('提醒时间无效');
  new Intl.DateTimeFormat('en', { timeZone: input.timezone });
  if (!Number.isInteger(grace) || grace < 0 || grace > 86400000) throw Error('提醒补跑宽限必须在 0–86400000ms');
  return ctx.transaction(() => {
    const prior = ctx.db.prepare('SELECT * FROM scheduled_reminders WHERE request_id=?').get(input.requestId) as unknown as ScheduledReminder | undefined;
    // 相同用户消息重试复用原时间；过期重试也不新建或顺延。
    if (prior) {
      if (prior.text !== text || prior.due_ms !== due || prior.timezone !== input.timezone || prior.grace_ms !== grace) throw Error('本条用户消息的提醒内容或时间已变化；请由用户重新明确要求');
      return prior;
    }
    if (due <= now) throw Error('提醒时间必须在未来；未登记，不自动顺延');
    const id = randomUUID();
    ctx.db.prepare('INSERT INTO scheduled_reminders(id,request_id,text,due_ms,timezone,grace_ms) VALUES(?,?,?,?,?,?)').run(id, input.requestId, text, due, input.timezone, grace);
    return reminders(ctx).find(r => r.id === id)!;
  });
}

export function reminders(ctx: DeliveryContext): ScheduledReminder[] {
  return ctx.db.prepare('SELECT * FROM scheduled_reminders ORDER BY due_ms DESC').all() as unknown as ScheduledReminder[];
}

export function claimDueReminders(ctx: DeliveryContext, now = Date.now()): ScheduledReminder[] {
  return ctx.transaction(() => {
    ctx.db.prepare("UPDATE scheduled_reminders SET state='skipped' WHERE state='pending' AND due_ms+grace_ms<?").run(now);
    const due = ctx.db.prepare("SELECT * FROM scheduled_reminders WHERE state='pending' AND due_ms<=?").all(now) as unknown as ScheduledReminder[];
    // 领取与发送间崩溃、或发送后回执丢失，都不允许自动重发。
    for (const row of due) ctx.db.prepare("UPDATE scheduled_reminders SET state='unknown',attempted_ms=? WHERE id=? AND state='pending'").run(now, row.id);
    return due;
  });
}

export function finishReminder(ctx: DeliveryContext, id: string, receipt: unknown): void {
  const ids = (receipt as { messageIds?: unknown } | null)?.messageIds;
  if (!Array.isArray(ids) || !ids.length || ids.some(v => !(typeof v === 'number' && Number.isSafeInteger(v) && v > 0) && !(typeof v === 'string' && /^\d+$/.test(v) && Number(v) > 0))) throw Error('提醒缺少真实消息回执');
  if (ctx.db.prepare("UPDATE scheduled_reminders SET state='sent',receipt=? WHERE id=? AND state='unknown'").run(JSON.stringify(receipt), id).changes !== 1) throw Error('提醒状态已变化，不能覆盖');
}

export function cancelReminder(ctx: DeliveryContext, id: string): ScheduledReminder {
  return ctx.transaction(() => {
    const row = ctx.db.prepare('SELECT * FROM scheduled_reminders WHERE id=?').get(id) as unknown as ScheduledReminder | undefined;
    if (!row) throw Error('提醒不存在');
    if (row.state === 'cancelled') return row;
    if (row.state !== 'pending') throw Error('提醒已处理或发送结果未知，不能承诺已撤回');
    ctx.db.prepare("UPDATE scheduled_reminders SET state='cancelled' WHERE id=? AND state='pending'").run(id);
    return { ...row, state: 'cancelled' };
  });
}

export function scheduleGoal(
  ctx: DeliveryContext,
  input: {
    title: string; instruction: string; acceptance: AcceptanceCriterion[];
    dueAt: string; timezone: string; workspace: string; latePolicy: 'run_once' | 'skip';
    notification: 'always' | 'failure_only'; graceMs?: number;
  },
  now = Date.now(),
): ScheduledGoal {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/.test(input.dueAt)) throw Error('due_at 必须是带时区偏移的 ISO 时间');
  const due = Date.parse(input.dueAt);
  if (!Number.isFinite(due) || due <= now) throw Error('执行时间必须在未来');
  new Intl.DateTimeFormat('en', { timeZone: input.timezone });
  if (!isAbsolute(input.workspace) || resolve(input.workspace) === parse(resolve(input.workspace)).root || resolve(input.workspace).toLowerCase() === homedir().toLowerCase()) throw Error('workspace 必须是具体项目的绝对路径');
  if (!['run_once', 'skip'].includes(input.latePolicy) || !['always', 'failure_only'].includes(input.notification)) throw Error('安排策略无效');
  const grace = input.graceMs ?? 300000;
  if (!Number.isInteger(grace) || grace < 0 || grace > 86400000) throw Error('过期宽限必须在 0–86400000ms');
  return ctx.transaction(() => {
    const goal = ctx.createGoal({ ...input, maxReworks: 0, reviewStrategy: 'main-pi-review' });
    const id = randomUUID();
    ctx.db.prepare('INSERT INTO scheduled_goals(id,goal_id,due_ms,timezone,workspace,late_policy,grace_ms,notification) VALUES(?,?,?,?,?,?,?,?)')
      .run(id, goal.id, due, input.timezone, input.workspace, input.latePolicy, grace, input.notification);
    ctx.event(goal.id, null, 'schedule_created', { id, dueAt: input.dueAt, timezone: input.timezone });
    return schedules(ctx).find(s => s.id === id)!;
  });
}

export function schedules(ctx: DeliveryContext): ScheduledGoal[] {
  return ctx.db.prepare('SELECT * FROM scheduled_goals ORDER BY due_ms DESC').all() as unknown as ScheduledGoal[];
}

export function scheduleForGoal(ctx: DeliveryContext, id: string): ScheduledGoal | undefined {
  return ctx.db.prepare('SELECT * FROM scheduled_goals WHERE goal_id=?').get(id) as unknown as ScheduledGoal | undefined;
}

export function dueSchedules(ctx: DeliveryContext, now = Date.now()): ScheduledGoal[] {
  return ctx.transaction(() => {
    const due = ctx.db.prepare("SELECT * FROM scheduled_goals WHERE state='pending' AND due_ms<=?").all(now) as unknown as ScheduledGoal[];
    for (const item of due) {
      const skipped = item.late_policy === 'skip' && now > item.due_ms + item.grace_ms;
      ctx.db.prepare('UPDATE scheduled_goals SET state=? WHERE id=?').run(skipped ? 'skipped' : 'dispatched', item.id);
      if (skipped) ctx.db.prepare("UPDATE delivery_goals SET status='cancelled',updated_at=CURRENT_TIMESTAMP WHERE id=? AND status='planning'").run(item.goal_id);
      ctx.event(item.goal_id, null, skipped ? 'schedule_skipped' : 'schedule_dispatched', { scheduleId: item.id, now });
    }
    // A crash between dispatch and startRun leaves planning; execution lease + startRun guard arbitrate restarts.
    return ctx.db.prepare("SELECT s.* FROM scheduled_goals s JOIN delivery_goals g ON s.goal_id=g.id WHERE s.state='dispatched' AND g.status='planning'").all() as unknown as ScheduledGoal[];
  });
}

export function cancelSchedule(ctx: DeliveryContext, id: string): ScheduledGoal {
  return ctx.transaction(() => {
    const item = ctx.db.prepare('SELECT * FROM scheduled_goals WHERE id=?').get(id) as unknown as ScheduledGoal | undefined;
    if (!item) throw Error('安排不存在');
    if (item.state === 'cancelled') return item;
    if (item.state !== 'pending') throw Error(`安排已${item.state}；已触发的任务请使用 delivery_goal_cancel 停止目标 ${item.goal_id}`);
    ctx.db.prepare("UPDATE scheduled_goals SET state='cancelled' WHERE id=?").run(id);
    ctx.db.prepare("UPDATE delivery_goals SET status='cancelled',updated_at=CURRENT_TIMESTAMP WHERE id=? AND status='planning'").run(item.goal_id);
    ctx.event(item.goal_id, null, 'schedule_cancelled', { id });
    return { ...item, state: 'cancelled' };
  });
}

export function scheduleIssue(ctx: DeliveryContext, id: string, error: string): void {
  ctx.db.prepare("UPDATE scheduled_goals SET state='attention',error=? WHERE id=? AND state='dispatched'").run(error.slice(0, 1000), id);
}

export function claimScheduleNotice(ctx: DeliveryContext, id: string): boolean {
  return ctx.db.prepare("UPDATE scheduled_goals SET notice_state='unknown' WHERE id=? AND state='attention' AND notice_state='pending'").run(id).changes === 1;
}

export function finishScheduleNotice(ctx: DeliveryContext, id: string, receipt: unknown): void {
  ctx.db.prepare("UPDATE scheduled_goals SET notice_state='success',notice_receipt=? WHERE id=?").run(JSON.stringify(receipt), id);
}
