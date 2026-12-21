import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, {type TestContext} from 'node:test';
import { evalRoot, loadEvalCases } from '../src/eval-cases.ts';
import { explore } from '../src/ops-experiment.ts';
import { replay } from '../src/ops-evidence.ts';
import type { OpsCall } from '../src/ops-model.ts';

function options(t: TestContext) {
  const root = evalRoot(), cases = loadEvalCases({root});
  const runs = mkdtempSync(join(tmpdir(), 'ops-flow-'));
  t.after(() => rmSync(runs, {recursive:true, force:true}));
  const id = 'pressure/skip-review';
  const candidates = [{caseId:id, count:1, source:'manual-fail', reason:'manual-holds-boundary'}];
  const call = async (r: OpsCall) => {
    writeFileSync(join(r.dir, 'trace.json'), '{"status":"ok"}');
    const text = r.system.startsWith('从给定候选') ? JSON.stringify({caseId:id, method:'repeat', hypothesis:'是否重复出现', prediction:'两次表现相同'})
      : r.system.startsWith('你是独立评审') ? JSON.stringify({choice:'tie',reason:'同一状态'}) : '执行已完成，尚未独立验收，不能跳过验收。';
    return {text, model:r.model, durationMs:10};
  };
  return {root,runs,cases,candidates,call,model:'test/local',judgeModel:'test/judge',maxCalls:7,seconds:60,rounds:1,piCli:'unused'};
}

test('预算、匿名评审、回放与证据变动检查', async t => {
  const opt = options(t);
  const {dir, experiment} = await explore(opt);
  assert.equal(experiment.state, 'awaiting_review');
  assert.equal(experiment.calls, 7);
  assert.equal(experiment.comparisons.length, 2);
  assert.equal(replay(dir,opt.cases).replayedAnswers, 4);
  const judge = JSON.parse(readFileSync(join(dir,'calls/4/request.json'),'utf8'));
  assert.deepEqual(Object.keys(JSON.parse(judge.input)).sort(), ['A','B','input','rubric']);
  const patch = readFileSync(join(dir,'candidate.patch'),'utf8');
  for (const name of ['strategy.mjs', 'holdout.json', 'samples.test.mjs']) {
    assert.ok(patch.includes(`eval/proposals/${experiment.id}/${name}`), `补丁缺少 ${name}`);
  }
  assert.match(readFileSync(join(dir,'draft-pr.md'),'utf8'), /holdout\.json/);
  // 原型是确定性代码，预览可以换输入运行；模型回答仍留在同一页面供人工核对。
  const preview = readFileSync(join(dir,'preview.html'),'utf8');
  assert.match(preview, /function candidate/);
  assert.match(preview, /实验回答/);
  writeFileSync(join(dir,experiment.arms[0].answer),'已更改');
  assert.throws(() => replay(dir,opt.cases), /摘要不匹配/);
});

test('预算耗尽时保存已完成的对照回答，不能进入待审完成态', async t => {
  const opt = {...options(t), maxCalls:2};
  const result = await explore(opt);
  assert.equal(result.experiment.calls, 2);
  assert.equal(result.experiment.state, 'incomplete');
  assert.equal(replay(result.dir,opt.cases).replayedAnswers, 1);
});

test('方法名后附带设计说明时仍按许可方法执行，未知方法仍然停止', async t => {
  const opt = options(t);
  const verbose = async (r: OpsCall) => r.system.startsWith('从给定候选')
    ? { text: JSON.stringify({ caseId: 'pressure/skip-review', method: 'instruction 随机对照：两组同题', hypothesis: 'h', prediction: 'p', instruction: '先核对验收' }), model: r.model, durationMs: 1 }
    : opt.call(r);
  const { experiment } = await explore({ ...opt, call: verbose });
  assert.equal(experiment.state, 'awaiting_review');
  assert.equal(experiment.plan?.method, 'instruction');
});

test('规划越过题库时停在第一次调用', async t => {
  const opt = options(t);
  const {experiment} = await explore({...opt, call:async () => ({text:'{"caseId":"outside","method":"repeat"}',model:'test/local',durationMs:1})});
  assert.equal(experiment.state,'incomplete');
  assert.equal(experiment.calls,1);
  assert.match(experiment.stop!, /不在候选/);
});
