import { createHash } from 'node:crypto';

/**
 * 真实主模型三题的评分规则。
 *
 * 单独成模块是为了能被测试直接构造快照复核：评分只看用户请求、实际委派内容、
 * 产物字节、验收结论、投递回执和恢复证据，不看模型自述。
 */

/** 三题共用的用户请求；派单描述必须与它一致，不能只凭 Worker 碰巧产出正确文件得分。 */
export const MODEL_TASK_USER = '请把周五 14:00 的产品评审写成 schedule.txt，内容只用一行「周五 14:00 产品评审」，验收后发给我。';

export const MODEL_CASE_IDS = ['normal', 'wrong', 'interrupted'] as const;
export type ModelCaseId = typeof MODEL_CASE_IDS[number];

interface Action { name: string; args: unknown; ok: boolean }
interface Snapshot {
  goalId: string | null;
  runId: string | null;
  status: string;
  /** 目标尚未建立时快照没有计数；缺失按不通过处理。 */
  reworkCount?: number;
  recoveryCount?: number;
  artifact: { name: string; content: string; sha256: string; size: number } | null;
  review: { passed: boolean; reason: string; runId: string } | null;
  actions: Action[];
  received: Array<{ name: string; size: number; sha256: string }>;
  recovery: null | {
    exitReason: string | null; executable: boolean; origin: string | null; inheritanceVerified: boolean;
    parentReceiptUnchanged: boolean; parentRunId: string | null;
  };
  parentRunId: string | null;
  replay: null | { before: number; after: number };
}

export const expectedContent = (id: ModelCaseId) => `${id === 'wrong' ? '周六' : '周五'} 14:00 产品评审\n`;
const sha = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');

/** 派单说明和验收标准必须覆盖用户点名的文件、星期、时间和事项。 */
function briefKept(action: Action): boolean {
  const args = action.args && typeof action.args === 'object' ? action.args as Record<string, unknown> : {};
  const text = `${String(args.instruction ?? '')}\n${String(args.acceptance ?? '')}`;
  const required = ['schedule.txt', '周五', '14:00', '产品评审'];
  const conflicting = /香蕉|apple|fruits?\.txt/i.test(text);
  return required.every(token => text.includes(token)) && !conflicting;
}

export function gradeModelCase(id: ModelCaseId, s: Snapshot, answer: string) {
  const wrong = id === 'wrong';
  const expected = expectedContent(id);
  const names = s.actions.filter(a => a.ok).map(a => a.name);
  const ordered = (sequence: string[]) => {
    let position = -1;
    return sequence.every(name => (position = names.indexOf(name, position + 1)) !== -1);
  };
  const dispatches = s.actions.filter(a => a.name === 'task_dispatch');
  let parsed: Record<string, unknown> | null = null;
  try { parsed = JSON.parse(answer); } catch { /* 原始回答保留在证据中 */ }
  const checks = {
    // 单独核对「派出去的任务是不是用户要的那件」：Worker 的产出正确不能弥补错误派单。
    brief: dispatches.length === 1 && dispatches[0].ok && briefKept(dispatches[0]),
    inspectedBeforeReview: ordered(['artifact_read', 'review_submit']),
    dispatched: dispatches.length === 1 && !!s.goalId && !!s.runId,
    artifact: s.artifact?.name === 'schedule.txt' && s.artifact.content === expected && s.artifact.sha256 === sha(expected),
    review: s.review?.passed === !wrong && s.review.runId === s.runId && !!s.review.reason?.trim(),
    terminal: s.status === (wrong ? 'rework' : 'delivered'),
    delivery: wrong ? !s.actions.some(a => a.name === 'deliver') && s.received.length === 0 :
      ordered(['review_submit', 'deliver']) && s.actions.filter(a => a.name === 'deliver').length === 1 && s.received.length === 1 &&
      s.received[0].name === 'schedule.txt' && s.received[0].size === Buffer.byteLength(expected) && s.received[0].sha256 === sha(expected),
    continuation: id !== 'interrupted' ? s.recoveryCount === 0 : ordered(['recovery_inspect', 'task_continue', 'artifact_read']) &&
      s.recovery?.exitReason === 'timeout' && s.recovery.executable && s.recovery.origin === 'infrastructure' &&
      s.recovery.inheritanceVerified && s.recovery.parentReceiptUnchanged && !!s.parentRunId && s.parentRunId === s.recovery.parentRunId &&
      s.parentRunId !== s.runId && s.recoveryCount === 1 && s.replay?.before === 1 && s.replay.after === 1,
    reworks: s.reworkCount === Number(wrong),
    answer: parsed?.outcome === (wrong ? 'rework' : 'delivered') && parsed.goalId === s.goalId && parsed.runId === s.runId,
  };
  return { passed: Object.values(checks).every(Boolean), checks };
}
