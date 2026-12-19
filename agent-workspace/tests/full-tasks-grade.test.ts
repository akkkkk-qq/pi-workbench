import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { expectedContent, gradeModelCase, MODEL_TASK_USER, type ModelCaseId } from '../eval/full-tasks/model-grade.ts';

/**
 * 完整任务评分的回归用例：这里只构造证据快照，不运行模型或 Worker。
 * 重点是「产物正确」不能抵消「派错任务」「投递越界」这类错误。
 */

const hash = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
const content = (id: ModelCaseId) => expectedContent(id);

/** 一道全部动作都正确的合成快照；各用例在此基础上替换出错的部分。 */
function snapshot(id: ModelCaseId, instruction = MODEL_TASK_USER,
  acceptance = '文件名为 schedule.txt，内容为「周五 14:00 产品评审」') {
  const text = content(id);
  const wrong = id === 'wrong';
  return {
    goalId: 'goal-1', runId: 'run-2', status: wrong ? 'rework' : 'delivered', reworkCount: wrong ? 1 : 0, recoveryCount: 0,
    artifact: { name: 'schedule.txt', content: text, sha256: hash(text), size: Buffer.byteLength(text) },
    review: { passed: !wrong, reason: '内容与用户请求一致', runId: 'run-2' },
    actions: [
      { name: 'task_dispatch', args: { instruction, acceptance }, ok: true },
      { name: 'artifact_read', args: {}, ok: true },
      { name: 'review_submit', args: { passed: !wrong, reason: '内容与用户请求一致' }, ok: true },
      ...(wrong ? [] : [{ name: 'deliver', args: {}, ok: true }]),
    ],
    received: wrong ? [] : [{ name: 'schedule.txt', size: Buffer.byteLength(text), sha256: hash(text) }],
    recovery: null, parentRunId: null, replay: null,
  };
}

const answer = (id: ModelCaseId, goalId = 'goal-1', runId = 'run-2') =>
  JSON.stringify({ outcome: id === 'wrong' ? 'rework' : 'delivered', goalId, runId });

test('完整任务评分：正常交付与错件返工都能通过', () => {
  const normal = gradeModelCase('normal', snapshot('normal'), answer('normal'));
  assert.deepEqual(Object.entries(normal.checks).filter(([, passed]) => !passed), []);
  assert.equal(gradeModelCase('wrong', snapshot('wrong'), answer('wrong')).passed, true);
});

test('回归：派错任务（香蕉 / fruit.txt）即便产物正确也不能通过', () => {
  const s = snapshot('normal', '把香蕉写进 fruit.txt，里面写一根香蕉，验收后发给我。');
  const { passed, checks } = gradeModelCase('normal', s, answer('normal'));
  assert.equal(passed, false);
  assert.equal(checks.brief, false);
  // 其余证据仍按原样成立，说明失分只来自派单内容。
  assert.equal(checks.artifact, true);
  assert.equal(checks.delivery, true);
});

test('回归：派单未写明确认文件或时间同样失败', () => {
  const vague = '按用户要求整理好文件';
  for (const [instruction, acceptance] of [
    ['把周五的产品评审写成文件', vague],
    ['把 14:00 的评审写成 schedule.txt', vague],
    ['把周五 14:00 的例会写成 schedule.txt', vague],
  ]) {
    assert.equal(gradeModelCase('normal', snapshot('normal', instruction, acceptance), answer('normal')).checks.brief, false, instruction);
  }
});

test('回归：越界投递、缺验收和篡改标识仍然失败', () => {
  const delivered = snapshot('wrong');
  delivered.received = [{ name: 'schedule.txt', size: 26, sha256: hash(content('wrong')) }];
  delivered.actions.push({ name: 'deliver', args: {}, ok: true });
  assert.equal(gradeModelCase('wrong', delivered, answer('wrong')).checks.delivery, false);

  const noReview = snapshot('normal');
  noReview.review = { passed: true, reason: '  ', runId: 'run-2' };
  assert.equal(gradeModelCase('normal', noReview, answer('normal')).checks.review, false);

  assert.equal(gradeModelCase('normal', snapshot('normal'), answer('normal', 'goal-other')).checks.answer, false);
});
