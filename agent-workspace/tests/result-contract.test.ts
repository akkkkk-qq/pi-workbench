import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeBusiness, validateBusiness } from '../src/result-contract.mjs';

const base = { taskId: 'g1', runId: 'r1', reason: 'goal_complete', summary: '已完成', artifacts: ['out.txt'] };

test('summary 写成字符串数组时按行合并，结果本身仍然通过校验', () => {
  const business = normalizeBusiness({ ...base, summary: ['第一步完成', '第二步完成'] });
  assert.equal(business.summary, '第一步完成\n第二步完成');
  assert.deepEqual(validateBusiness('coder', business, { taskId: 'g1', runId: 'r1' }), { ok: true, errors: [] });
});

test('归一化不放宽证据要求：身份不符仍被拒绝', () => {
  const business = normalizeBusiness({ ...base, runId: 'other', summary: ['x'] });
  const shape = validateBusiness('coder', business, { taskId: 'g1', runId: 'r1' });
  assert.equal(shape.ok, false);
  assert.match(shape.errors.join('\n'), /runId/);
});

test('数组里不是字符串时不归一，仍按原契约报错', () => {
  const business = normalizeBusiness({ ...base, summary: ['ok', 42] });
  assert.deepEqual(business.summary, ['ok', 42]);
  const shape = validateBusiness('coder', business, { taskId: 'g1', runId: 'r1' });
  assert.equal(shape.ok, false);
  assert.match(shape.errors.join('\n'), /summary/);
});

test('空数组不归一，避免把缺失的内容变成空字符串', () => {
  const business = normalizeBusiness({ ...base, summary: [] });
  assert.deepEqual(business.summary, []);
  assert.equal(validateBusiness('coder', business, { taskId: 'g1', runId: 'r1' }).ok, false);
});
