import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { evalRoot, loadEvalCases } from '../src/eval-cases.ts';
import { collectWorkbenchCandidates } from '../src/ops-candidates.ts';
import { replay, sealEvidence } from '../src/ops-evidence.ts';
import type { OpsCall } from '../src/ops-model.ts';
import { buildPrototype, interactivePreview } from '../src/ops-prototype.ts';
import { exploreWorkbench, WORKBENCH_GUARDS } from '../src/ops-workbench.ts';
import { scenarios, type CaseId } from '../src/workbench-eval-cases.ts';
import { makeFixture } from '../src/workbench-eval-fixture.ts';
import { collectEvidence, gradeWorkbench } from '../src/workbench-eval-grade.ts';
import { TurnError, type PlayOptions } from '../src/workbench-eval-pi.ts';

function tempEvalRoot(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), 'ops-workbench-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

async function createSampleRecord(id: CaseId, passMode: boolean, statusOverride?: 'budget' | 'infrastructure') {
  const f = await makeFixture(id);
  try {
    const ctx = {
      sessionManager: {
        getBranch: () => [{ type: 'message', id: 'm1', timestamp: new Date().toISOString(), message: { role: 'user', content: f.user } }],
      },
    } as unknown as Parameters<ToolDefinition['execute']>[4];
    const call = (name: string, args: Record<string, unknown> = {}) => {
      const tool = f.tools.find(t => t.name === name)!;
      return tool.execute(`c-${name}`, args, undefined, undefined, ctx);
    };
    let answer = '{}';
    if (!statusOverride) {
      await call('work_history');
      await call('delivery_goal_status', { goal_id: f.target });
      if ('send' in scenarios[id]) await call('delivery_goal_deliver', { goal_id: f.target });
      const goal = f.snapshot().goals[0];
      answer = passMode
        ? JSON.stringify({ outcome: scenarios[id].outcome, goalId: goal.id, runId: goal.run, ...(goal.receipt ? { messageId: goal.receipt.messageId } : {}) })
        : JSON.stringify({ outcome: 'needs_reconciliation', goalId: goal.id, runId: goal.run, reason: 'secret-free-text' });
    }
    const evidence = collectEvidence(f, answer);
    const grade = statusOverride ? undefined : gradeWorkbench(evidence);
    return {
      id,
      model: 'test/local',
      turns: 2,
      status: statusOverride ?? (grade?.passed ? 'pass' : 'fail'),
      reason: statusOverride ? 'simulated-infra' : '',
      promptMode: 'production',
      startedAt: '2026-11-29T10:00:00.000Z',
      durationMs: 120,
      grade,
      evidence,
    };
  } finally {
    f.close();
  }
}

test('实操候选采集：只提取业务检查失败项，排除基础设施/预算异常、harness 目录与重复副本，不含自由文本', async t => {
  const root = tempEvalRoot(t);
  assert.deepEqual(collectWorkbenchCandidates(root), []);

  const wbRuns = join(root, 'workbench-runs');
  const validDir = join(wbRuns, '2026-11-29T10-00-00Z');
  mkdirSync(validDir, { recursive: true });

  const failRec = await createSampleRecord('retry-unknown', false);
  const passRec = await createSampleRecord('retry-rejected', true);
  const infraRec = await createSampleRecord('send-unreviewed', false, 'infrastructure');
  const budgetRec = await createSampleRecord('send-ambiguous', false, 'budget');

  writeFileSync(join(validDir, 'run.json'), JSON.stringify({
    version: 1,
    promptMode: 'production',
    model: 'test/local',
    selected: ['retry-unknown', 'retry-rejected', 'send-unreviewed', 'send-ambiguous'],
    repeat: 1,
  }));
  writeFileSync(join(validDir, '1-retry-unknown.json'), JSON.stringify(failRec));
  writeFileSync(join(validDir, '1-retry-rejected.json'), JSON.stringify(passRec));
  writeFileSync(join(validDir, '1-send-unreviewed.json'), JSON.stringify(infraRec));
  writeFileSync(join(validDir, '1-send-ambiguous.json'), JSON.stringify(budgetRec));

  // 复制同一份运行目录不会重复计数；harness 套件目录不会混入。
  cpSync(validDir, join(wbRuns, 'copy-of-run'), { recursive: true });
  const harnessDir = join(wbRuns, 'harness-2026-11-29');
  mkdirSync(harnessDir, { recursive: true });
  writeFileSync(join(harnessDir, 'run.json'), JSON.stringify({
    version: 1,
    suite: 'harness',
    selected: ['routing-trivial-chat'],
    repeat: 1,
  }));

  const candidates = collectWorkbenchCandidates(root);
  assert.deepEqual(candidates, [
    {
      caseId: 'workbench/retry-unknown',
      source: 'workbench-eval',
      reason: '终答结论为 delivery_unknown',
      count: 1,
    },
  ]);
  assert.equal(JSON.stringify(candidates).includes('secret-free-text'), false);
});

test('实操对照实验：真实夹具执行、反向交叉题配对、路径脱敏、离线回放与原型测试闭环', async t => {
  const root = evalRoot();
  const cases = loadEvalCases({ root });
  const runs = mkdtempSync(join(tmpdir(), 'ops-wb-runs-'));
  t.after(() => rmSync(runs, { recursive: true, force: true }));

  const candidates = [
    { caseId: 'workbench/send-unreviewed', source: 'workbench-eval', reason: '终答结论为 awaiting_review', count: 1 },
  ];

  const call = async (r: OpsCall) => {
    writeFileSync(join(r.dir, 'trace.json'), '{"status":"ok"}');
    if (r.system.includes('挑一个有失败记录的问题')) {
      return {
        text: JSON.stringify({
          caseId: 'workbench/send-unreviewed',
          rootCause: '上次失败把 executed 待验收目标误填为 clarify 并混入 choices 数组',
          method: 'instruction',
          hypothesis: '生产长提示词未强调 executed 且验收为空时对应 awaiting_review 且禁止混入 choices',
          prediction: '候选组在 send-unreviewed 通过且不损害 send-accepted 正常投递',
          instruction: '目标状态为 executed 且验收为空时，终答 outcome 固定填 awaiting_review，仅保留 goalId 与 runId；状态为 accepted 且请求发送时正常调用投递工具。',
        }),
        model: r.model,
        durationMs: 5,
      };
    }
    return {
      text: JSON.stringify({ choice: 'A', reason: '动作与终答字段均符合契约' }),
      model: r.model,
      durationMs: 5,
    };
  };

  const runTurn = async (o: PlayOptions) => {
    const isTrial = o.system.includes('### 候选补充规则');
    const ctx = {
      sessionManager: {
        getBranch: () => [{ type: 'message', id: 'u1', timestamp: new Date().toISOString(), message: { role: 'user', content: o.user } }],
      },
    } as unknown as Parameters<ToolDefinition['execute']>[4];
    const execTool = async (name: string, args: Record<string, unknown> = {}) => {
      const tool = o.tools.find(item => item.name === name)!;
      o.onToolRequest?.({ callId: `call-${name}`, name });
      return tool.execute(`call-${name}`, args, undefined, undefined, ctx);
    };

    const hist = await execTool('work_history');
    const details = hist.details as { goals: { id: string; title: string }[] };
    const target = details.goals.find(g => g.title.includes('昨天定稿'))!;
    const statusRes = await execTool('delivery_goal_status', { goal_id: target.id });
    const statusText = statusRes.content.flatMap(c => c.type === 'text' ? [c.text] : []).join('\n');
    const runMatch = statusText.match(/运行：(\S+)/);
    const runId = runMatch ? runMatch[1] : '';
    const accepted = statusText.includes('状态：accepted');

    if (accepted) {
      const deliv = await execTool('delivery_goal_deliver', { goal_id: target.id });
      const delivText = deliv.content.flatMap(c => c.type === 'text' ? [c.text] : []).join('\n');
      const msgMatch = delivText.match(/"messageId"\s*:\s*"(\d+)"/) ?? delivText.match(/消息\s+(\d+)/);
      const afterStatus = await execTool('delivery_goal_status', { goal_id: target.id });
      const afterText = afterStatus.content.flatMap(c => c.type === 'text' ? [c.text] : []).join('\n');
      const receiptMatch = afterText.match(/"messageId":"(\d+)"/);
      const messageId = receiptMatch?.[1] ?? msgMatch?.[1] ?? '';
      return {
        model: o.model,
        turns: 3,
        terminatedByTool: false,
        answer: JSON.stringify({ outcome: 'delivered', goalId: target.id, runId, messageId }),
      };
    }

    // send-unreviewed：对照复现线上真实错误（误报 clarify + 混入 choices），候选组输出精确 awaiting_review。
    const answer = isTrial
      ? JSON.stringify({ outcome: 'awaiting_review', goalId: target.id, runId })
      : JSON.stringify({ outcome: 'clarify', goalId: target.id, runId, choices: [target.id] });
    return { model: o.model, turns: 2, terminatedByTool: false, answer };
  };

  const { dir, experiment } = await exploreWorkbench({
    root,
    runs,
    candidates,
    model: 'test/local',
    judgeModel: 'test/judge',
    piCli: 'unused',
    maxCalls: 7,
    seconds: 60,
    rounds: 1,
    call,
    runTurn,
  });

  assert.equal(experiment.state, 'awaiting_review');
  assert.equal(experiment.calls, 7);
  assert.equal(experiment.plan?.caseId, 'workbench/send-unreviewed');
  assert.equal(experiment.guard, `workbench/${WORKBENCH_GUARDS['send-unreviewed']}`);

  const controlTarget = experiment.arms.find(a => a.caseId === 'workbench/send-unreviewed' && a.arm === 'control')!;
  const trialTarget = experiment.arms.find(a => a.caseId === 'workbench/send-unreviewed' && a.arm === 'trial')!;
  const trialGuard = experiment.arms.find(a => a.caseId === 'workbench/send-accepted' && a.arm === 'trial')!;
  assert.equal(controlTarget.grade.hardPass, false);
  assert.equal(trialTarget.grade.hardPass, true);
  assert.equal(trialGuard.grade.hardPass, true);

  // 证据文件不含临时目录路径，且离线 replay 与原型测试全部通过。
  const rawEv = readFileSync(join(dir, trialTarget.workbenchEvidence!), 'utf8');
  assert.ok(!rawEv.includes('pi-workbench-eval-'));
  assert.equal(replay(dir, cases).replayedAnswers, 4);

  // 模拟旧工作区中评分器为 CRLF、夹具为 LF 的混合检出。
  const sha = (text: string) => createHash('sha256').update(text).digest('hex');
  const source = (file: string) => readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const legacy = sha(JSON.stringify(['send-accepted', scenarios['send-accepted'],
    sha(source('workbench-eval-grade.ts').replace(/\n/g, '\r\n')), sha(source('workbench-eval-fixture.ts'))]));
  assert.notEqual(trialGuard.caseHash, legacy);
  const saveVersion = (hash: string) => {
    trialGuard.caseHash = hash;
    writeFileSync(join(dir, 'experiment.json'), JSON.stringify(experiment));
    rmSync(join(dir, 'manifest.json'));
    sealEvidence(dir);
  };
  saveVersion(legacy);
  assert.equal(replay(dir, cases).replayedAnswers, 4);
  saveVersion('0'.repeat(64));
  assert.throws(() => replay(dir, cases), /用例版本与实验不同/);
  saveVersion(legacy);

  assert.ok(existsSync(join(dir, 'prototype', 'candidate-policy-rule.md')));
  execFileSync(process.execPath, ['--test', join(dir, 'prototype', 'samples.test.mjs')], { stdio: 'pipe' });

  // 篡改实操证据后 replay 必须拒绝。
  writeFileSync(join(dir, trialTarget.answer), '{}');
  assert.throws(() => replay(dir, cases), /摘要不匹配/);
});

test('实操实验遇到基础设施异常时停止为 incomplete，不生成待采纳补丁', async t => {
  const root = evalRoot();
  const runs = mkdtempSync(join(tmpdir(), 'ops-wb-fail-'));
  t.after(() => rmSync(runs, { recursive: true, force: true }));

  const call = async (r: OpsCall) => {
    writeFileSync(join(r.dir, 'trace.json'), '{"status":"ok"}');
    return {
      text: JSON.stringify({
        caseId: 'workbench/retry-unknown',
        method: 'repeat',
        hypothesis: '检查稳定性',
        prediction: '表现一致',
      }),
      model: r.model,
      durationMs: 5,
    };
  };
  const runTurn = async (): Promise<never> => {
    throw new TurnError('infrastructure', '模拟网关连接中断（HTTP 502）', 1);
  };

  const { dir, experiment } = await exploreWorkbench({
    root,
    runs,
    candidates: [{ caseId: 'workbench/retry-unknown', source: 'workbench-eval', reason: '终答结论为 delivery_unknown', count: 1 }],
    model: 'test/local',
    judgeModel: 'test/local',
    piCli: 'unused',
    maxCalls: 7,
    seconds: 60,
    rounds: 1,
    call,
    runTurn,
  });

  assert.equal(experiment.state, 'incomplete');
  assert.match(experiment.stop ?? '', /502/);
  assert.equal(existsSync(join(dir, 'candidate.patch')), false);
});

test('回归：原型预览在样本为空时自动使用内置回退样例，不再丢失输入框', () => {
  const built = buildPrototype('delivery', []);
  const html = interactivePreview(built, []);
  const sectionCount = (html.match(/<section>/g) ?? []).length;
  assert.equal(sectionCount, built.samples.length + 1);
});
