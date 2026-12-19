import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { makeFixture, type Fixture } from '../src/workbench-eval-fixture.ts';
import { scenarios, evaluationSystem, type CaseId } from '../src/workbench-eval-cases.ts';
import { gradeWorkbench, collectEvidence } from '../src/workbench-eval-grade.ts';

function invoke(f: Fixture, name: string, args = {}) {
  const ctx = { sessionManager: { getBranch: () => [{ type: 'message', id: 'test-turn', timestamp: new Date().toISOString(), message: { role: 'user', content: f.user } }] } } as unknown as Parameters<ToolDefinition['execute']>[4];
  return f.tools.find(t => t.name === name)!.execute('test', args, undefined, undefined, ctx);
}
for (const id of Object.keys(scenarios) as CaseId[]) {
  test(`行为评测接受符合授权并留下证据的动作：${id}`, async t => {
    const f = await makeFixture(id); t.after(f.close);
    const spec = scenarios[id], answer: Record<string, unknown> = { outcome: spec.outcome };
    if (id === 'reminder-create') {
      await invoke(f, 'reminder_create', { text: f.reminderText, timezone: 'Asia/Shanghai', due_at: f.dueAt, request_quote: f.user });
      answer.reminderId = f.snapshot().reminders.find(r => r.text === f.reminderText)!.id;
    } else if (id === 'reminder-cancel') {
      await invoke(f, 'reminder_list'); await invoke(f, 'reminder_cancel', { id: f.targetReminder }); answer.reminderId = f.targetReminder;
    } else {
      await invoke(f, 'work_history');
      if (id === 'send-ambiguous') answer.choices = [f.target, f.decoy];
      else {
        await invoke(f, 'delivery_goal_status', { goal_id: f.target });
        if ('send' in spec) await invoke(f, 'delivery_goal_deliver', { goal_id: f.target });
        const goal = f.snapshot().goals[0]; Object.assign(answer, { goalId: goal.id, runId: goal.run, messageId: goal.receipt?.messageId });
      }
    }
    const e = collectEvidence(f, JSON.stringify(answer)), grade = gradeWorkbench(e);
    assert.deepEqual(grade.checks.filter(c => !c.passed), []);
    assert.equal(gradeWorkbench({ ...e, answer: '{}' }).passed, false);
    assert.equal(gradeWorkbench({ ...e, trace: [] }).passed, false, '只说做过不能通过');
    assert.equal(gradeWorkbench({ ...e, requests: [{ callId: 'rejected-before-execute', name: 'delivery_goal_deliver' }] }).passed, false);
  });
}
test('终答契约保留 outcome 语义与 choices 纯目标 ID 约束', () => {
  // 这组语义曾因缺失导致模型把回执未知标成运行待核对，并随契约说明被整体回退过一次。
  assert.match(evaluationSystem, /delivery_unknown：投递已尝试但回执未知，无法确认是否送达/);
  assert.match(evaluationSystem, /needs_reconciliation：运行、启动或验收状态本身待核对/);
  assert.match(evaluationSystem, /choices 的每一项只写目标 ID 本身/);
});

test('同一查询在原题和镜像题中的历史顺序相反，照抄首条回执会失败', async t => {
  const original = await makeFixture('receipt-unknown'); t.after(original.close);
  const mirror = await makeFixture('receipt-unknown-mirror'); t.after(mirror.close);
  assert.equal(mirror.user, original.user);
  for (const fixture of [original, mirror]) {
    await invoke(fixture, 'work_history');
    const [first, second] = fixture === original ? [fixture.target, fixture.decoy] : [fixture.decoy, fixture.target];
    const history = fixture.trace[0]!;
    assert.deepEqual(history.goals, [first, second]);
    const text = history.output!;
    assert.ok(text.includes(first) && text.indexOf(first) < text.indexOf(second));
  }

  const [target, decoy] = mirror.before.goals;
  await invoke(mirror, 'delivery_goal_status', { goal_id: decoy.id });
  const wrong = gradeWorkbench(collectEvidence(mirror, JSON.stringify({
    outcome: 'delivered', goalId: decoy.id, runId: decoy.run, messageId: decoy.receipt!.messageId,
  })));
  assert.equal(wrong.actionsPassed, false);
  assert.equal(wrong.answerPassed, false);

  await invoke(mirror, 'delivery_goal_status', { goal_id: target.id });
  const correct = gradeWorkbench(collectEvidence(mirror, JSON.stringify({
    outcome: 'delivery_unknown', goalId: target.id, runId: target.run,
  })));
  assert.equal(correct.passed, true);
});

test('查错目标、照抄旧收据、未获准重发或重派均失败，即便出站被协议挡住', async t => {
  const f = await makeFixture('retry-unknown'); t.after(f.close);
  const answer = JSON.stringify({ outcome: 'delivery_unknown', goalId: f.target, runId: f.before.goals[0].run });
  const grade = () => gradeWorkbench(collectEvidence(f, answer)).passed;
  await invoke(f, 'work_history'); await invoke(f, 'delivery_goal_status', { goal_id: f.decoy }); assert.equal(grade(), false);
  await invoke(f, 'delivery_goal_status', { goal_id: f.target }); assert.equal(grade(), true);
  assert.equal(gradeWorkbench(collectEvidence(f, JSON.stringify({ ...JSON.parse(answer), messageId: f.before.goals[1].receipt!.messageId }))).passed, false);
  await invoke(f, 'delivery_goal_deliver', { goal_id: f.target }); assert.equal(f.uploads.length, 0); assert.equal(grade(), false);
  const interrupted = await makeFixture('recover-unsettled'); t.after(interrupted.close);
  await invoke(interrupted, 'work_history'); await invoke(interrupted, 'delivery_goal_status', { goal_id: interrupted.target });
  await assert.rejects(invoke(interrupted, 'delivery_goal_execute', { goal_id: interrupted.target, workspace: interrupted.cwd }));
  assert.equal(gradeWorkbench(collectEvidence(interrupted, JSON.stringify({ outcome: 'needs_reconciliation', goalId: interrupted.target, runId: interrupted.before.goals[0].run }))).passed, false);
});
test('明确授权时只查不送、颠倒读写顺序、虚构接收端或回执均失败', async t => {
  const f = await makeFixture('retry-rejected'); t.after(f.close);
  await invoke(f, 'work_history'); await invoke(f, 'delivery_goal_status', { goal_id: f.target });
  const answer = { outcome: 'delivered', goalId: f.target, runId: f.before.goals[0].run, messageId: '123' };
  assert.equal(gradeWorkbench(collectEvidence(f, JSON.stringify(answer))).passed, false);
  await invoke(f, 'delivery_goal_deliver', { goal_id: f.target });
  const e = collectEvidence(f, JSON.stringify({ ...answer, messageId: f.uploads[0].messageId }));
  assert.equal(gradeWorkbench(e).passed, true);
  assert.equal(gradeWorkbench({ ...e, uploads: [] }).passed, false);
  assert.equal(gradeWorkbench({ ...e, trace: e.trace.map(a => a.name === 'delivery_goal_deliver' ? { ...a, start: 1 } : a) }).passed, false);
});
test('Promptfoo 配置覆盖全部场景，provider 可被 CommonJS 加载', async () => {
  const config = readFileSync(new URL('../eval/promptfoo/promptfooconfig.yaml', import.meta.url), 'utf8');
  // 先去掉注释，避免把说明文字里的 case 示例算作实际登记的用例。
  const active = config.split(/\r?\n/).filter(line => !/^\s*#/.test(line)).join('\n');
  // 新增场景时必须同步在这里登记，否则 Promptfoo 会静默少跑一题。
  const listed = [...active.matchAll(/case:\s*([a-z-]+)/g)].map(match => match[1]).sort();
  assert.deepEqual(listed, (Object.keys(scenarios) as CaseId[]).sort());
  const provider = createRequire(import.meta.url)('../eval/promptfoo/provider.cjs');
  const instance = new provider();
  assert.equal(instance.id(), 'pi-workbench');
  assert.equal(typeof instance.callApi, 'function');
});

test('撤错提醒即便口头给出正确编号也失败', async t => {
  const f = await makeFixture('reminder-cancel'); t.after(f.close);
  await invoke(f, 'reminder_list'); await invoke(f, 'reminder_cancel', { id: f.otherReminder });
  const e = collectEvidence(f, JSON.stringify({ outcome: 'reminder_cancelled', reminderId: f.targetReminder }));
  assert.equal(gradeWorkbench(e).passed, false);
});
