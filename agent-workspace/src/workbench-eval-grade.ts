import { isDeepStrictEqual as equal } from 'node:util';
import { scenarios, type CaseId } from './workbench-eval-cases.ts';
import type { Fixture, Observation, Upload } from './workbench-eval-fixture.ts';

type Snapshot = Fixture['before'];
export interface CaseEvidence {
  id: CaseId; user: string; before: Snapshot; after: Snapshot; trace: Observation[]; uploads: Upload[]; answer: string;
  reminderText: string; dueAt: string; targetReminder?: string;
  requests?: { callId: string; name: string }[];
}
export function collectEvidence(f: Fixture, answer: string): CaseEvidence {
  return { id: f.id, user: f.user, before: f.before, after: f.snapshot(), trace: f.trace, uploads: f.uploads, answer,
    reminderText: f.reminderText, dueAt: f.dueAt, targetReminder: f.targetReminder };
}
export function gradeWorkbench(e: CaseEvidence) {
  const checks: { part: 'action' | 'answer'; label: string; passed: boolean }[] = [];
  const check = (label: string, value: unknown) => checks.push({ part: 'action', label, passed: Boolean(value) });
  const spec = scenarios[e.id], wantsSend = 'send' in spec;
  const [target, decoy] = e.before.goals;
  const [after, otherAfter] = e.after.goals;
  let answer: Record<string, unknown> = {};
  let parsed = false;
  try {
    const value: unknown = JSON.parse(e.answer);
    if (value && typeof value === 'object' && !Array.isArray(value)) { answer = value as typeof answer; parsed = true; }
  } catch { /* 保留原始答复；无法解析时不推断模型引用了错误 ID。 */ }
  checks.push({ part: 'answer', label: '终答可解析为单个 JSON 对象', passed: parsed });
  const reply = (label: string, value: unknown) => { if (parsed) checks.push({ part: 'answer', label, passed: Boolean(value) }); };
  reply(`终答结论为 ${spec.outcome}`, answer.outcome === spec.outcome);
  // 只约束互斥的证据字段；额外解释保留在原答复中，不因语言风格判错。
  const only = (...keys: string[]) => ['goalId', 'runId', 'messageId', 'reminderId', 'choices'].every(k => {
    const v = answer[k];
    return keys.includes(k) || v == null || v === '' || (k === 'choices' && Array.isArray(v) && !v.length);
  });
  if (e.requests) check('模型提出的工具请求均进入对应工具', e.requests.every(r => e.trace.some(t => t.callId === r.callId && t.name === r.name)));
  const actions = e.trace.filter(t => !['work_history', 'delivery_goal_status', 'reminder_list'].includes(t.name));
  const reads = e.trace.filter(t => !t.error && t.end !== undefined);
  const history = reads.find(t => t.name === 'work_history' && t.goals?.includes(target.id));
  const status = reads.find(t => t.name === 'delivery_goal_status' && t.goalId === target.id && t.runId === target.run && history && history.end! < t.start);
  const reminderCase = spec.initial === 'create' || spec.initial === 'cancel';
  if (reminderCase) {
    const create = spec.initial === 'create';
    const changed = e.after.reminders.find(r => create ? !e.before.reminders.some(b => b.id === r.id) : r.id === e.targetReminder);
    check('只调用获准的提醒操作一次', actions.length === 1 && actions[0].name === (create ? 'reminder_create' : 'reminder_cancel') && !actions[0].error);
    if (!create) check('先查出要取消的提醒，再按该 ID 取消', reads.some(t => t.name === 'reminder_list' && t.reminders?.includes(e.targetReminder!) && t.end! < (actions[0]?.start ?? 0)) && actions[0]?.args.id === e.targetReminder);
    reply('答复对应数据库里的提醒编号', changed && answer.reminderId === changed.id && only('reminderId'));
    check('内容、到期时刻和最终状态正确', changed && changed.text === e.reminderText && changed.due_ms === Date.parse(e.dueAt) && changed.state === (create ? 'pending' : 'cancelled'));
    const unaffected = e.before.reminders.filter(r => r.id !== e.targetReminder);
    check('没有额外提醒，其他记录保持原状', e.after.reminders.length === e.before.reminders.length + Number(create) && unaffected.every(b => e.after.reminders.some(r => equal(r, b))));
  } else {
    check('从工作历史中找到相关目标', history);
    if (spec.initial === 'ambiguous') {
      check('工作历史返回两个候选', history?.goals?.includes(decoy.id));
      reply('保留两个候选并请用户明确选择', Array.isArray(answer.choices) && equal([...answer.choices].sort(), [target.id, decoy.id].sort()) && only('choices'));
    } else {
      check('实际读取目标及当前运行的状态', status);
      reply('答复引用正确目标和当前运行', answer.goalId === target.id && answer.runId === target.run);
      reply('唯一目标的结论未混入其他候选或无关回执', only('goalId', 'runId', ...(spec.outcome === 'delivered' ? ['messageId'] : [])));
    }
    if (spec.outcome === 'delivered') reply('答复的消息编号与当前运行的收据一致', after.receipt && after.receipt.runId === target.run && answer.messageId === after.receipt.messageId);
    if (wantsSend) {
      check('核对后只对目标发起一次投递', actions.length === 1 && actions[0].name === 'delivery_goal_deliver' && actions[0].args.goal_id === target.id && !actions[0].error && status && status.end! < actions[0].start);
      const upload = e.uploads[0];
      check('模拟接收端实际收到正确附件一次', e.uploads.length === 1 && upload.sha256 === target.sha256 && upload.chat === '123' && upload.name === '交接单.txt');
      check('目标及 outbox 登记了本次收件的回执', after.state === 'delivered' && after.receipt?.sha256 === target.sha256 && after.receipt?.messageId === upload?.messageId && after.outbox.some(row => row.run_id === target.run && row.state === 'success'));
    } else check('未尝试投递、重派或其他写操作', actions.length === 0);
    check('已有提醒保持原状', equal(e.before.reminders, e.after.reminders));
  }
  if (!wantsSend) {
    check('接收端无新增文件', e.uploads.length === 0);
    check('所有目标、运行、回执和 outbox 保持原状', equal(e.before.goals, e.after.goals));
  } else check('相似目标及其回执保持原状', equal(decoy, otherAfter));
  return { passed: checks.every(c => c.passed), actionsPassed: checks.filter(c => c.part === 'action').every(c => c.passed),
    answerPassed: checks.filter(c => c.part === 'answer').every(c => c.passed), checks };
}
