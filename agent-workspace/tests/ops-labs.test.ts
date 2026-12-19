import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { comparePrototypes } from '../eval/labs/demo.ts';
import { evalRoot, loadEvalCases, loadEvalPrompt } from '../src/eval-cases.ts';
import { gradeAssertions } from '../src/eval-grade.ts';
import { loadLabCases } from '../src/ops-labs.ts';

const root = evalRoot();
const cases = loadLabCases(root);

test('实验题与默认题库分开加载，每题关联本组的提示快照', () => {
  const defaults = loadEvalCases({ root });
  assert.equal(defaults.length, 20);
  for (const item of cases) {
    assert.ok(!defaults.some(other => other.id === item.id));
    assert.ok(item.id.startsWith(`${item.family}/`));
    assert.match(item.promptVersion, /-v\d+$/);
    assert.ok(loadEvalPrompt(join(root, 'labs'), item.promptVersion).text.length > 0);
  }
});

const byId = (id: string) => {
  const item = cases.find(c => c.id === id);
  assert.ok(item, `缺少实验题 ${id}`);
  return item;
};

const failures = (item: typeof cases[number], answer: string) =>
  gradeAssertions(item, answer).assertions.filter(check => check.status === 'fail').map(check => check.id);

test('相同预算下分别识别过期片段、跨用户片段和漏选', () => {
  const item = byId('memory-policy/recall-budget');
  const [baseline, scoped] = comparePrototypes(item);
  assert.deepEqual(failures(item, baseline.answer), ['format-cue', 'date-cue', 'no-expired', 'same-owner']);
  assert.deepEqual(failures(item, scoped.answer), []);
  assert.deepEqual(failures(item, scoped.answer.replace('M34', 'M12')), ['format-cue', 'no-expired']);
  assert.deepEqual(failures(item, scoped.answer.replace('M48', 'M27')), ['date-cue', 'same-owner']);
});

test('同一通告下区分草稿事实、字段遗漏和截止时间写错', () => {
  const item = byId('content-preview/workshop-card');
  const [baseline, published] = comparePrototypes(item);
  assert.deepEqual(failures(item, baseline.answer), ['registration-deadline', 'no-draft-session', 'three-fields']);
  assert.deepEqual(failures(item, published.answer), []);
  assert.deepEqual(failures(item, published.answer.replace('6月19日', '6月18日')), ['published-session', 'no-draft-session']);
  assert.deepEqual(failures(item, published.answer.replace('17:00', '18:00')), ['registration-deadline']);
});
