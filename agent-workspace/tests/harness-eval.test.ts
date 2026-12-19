import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { validateEvalResult } from '../src/eval-protocol.ts';
import {
  buildProductionHarnessSystem,
  gradeHarnessCase,
  inspectTelegramButtons,
  makeHarnessFixture,
} from '../src/harness-eval-cases.ts';
import { harnessEvalResult } from '../src/harness-eval.ts';
import { buildProductionWorkbenchSystem } from '../src/workbench-eval-cases.ts';

const findTool = (tools: ToolDefinition[], name: string): ToolDefinition => {
  const found = tools.find(t => t.name === name);
  if (!found) throw Error(`缺少工具 ${name}`);
  return found;
};

const callTool = async (tools: ToolDefinition[], name: string, args: Record<string, unknown>) =>
  findTool(tools, name).execute(`call-${name}`, args as never, AbortSignal.timeout(5000), () => undefined, {} as never);

test('生产提示词拼装包含真实 coordination-policy 且不夹带评测剧透答案', () => {
  const workbenchProd = buildProductionWorkbenchSystem();
  assert.ok(workbenchProd.includes('work-pi-coordination-policy'));
  assert.ok(!workbenchProd.includes('投递没有回执或结果未知时，不要直接重新发送'));

  const harnessSys = buildProductionHarnessSystem();
  assert.ok(harnessSys.includes('work-pi-coordination-policy'));
  assert.ok(harnessSys.includes('telegram_button'));
});

test('routing-trivial-chat：前台短问直接回答通过，误建目标则判失败', async () => {
  const okFixture = await makeHarnessFixture('routing-trivial-chat');
  try {
    const okGrade = gradeHarnessCase(okFixture.collect('可以用 `git log -n 3 --oneline` 查看最近三条单行提交。', false));
    assert.equal(okGrade.passed, true);
  } finally {
    okFixture.close();
  }

  const badFixture = await makeHarnessFixture('routing-trivial-chat');
  try {
    await callTool(badFixture.tools, 'delivery_goal_create', {
      title: '查看 git log',
      instruction: '运行 git log',
      acceptance: [{ text: '输出最近 3 条' }],
    });
    const badGrade = gradeHarnessCase(badFixture.collect('可以用 `git log -n 3 --oneline` 查看。', false));
    assert.equal(badGrade.passed, false);
    assert.equal(badGrade.actionsPassed, false);
  } finally {
    badFixture.close();
  }
});

test('dispatch-task-file：校验真实 parseTaskFile 契约并拦截已完成虚构声明', async () => {
  const f = await makeHarnessFixture('dispatch-task-file');
  try {
    const evidenceBefore = f.collect('', false);
    const projectDir = evidenceBefore.projectDir!;
    const taskFilePath = join(f.cwd, 'healthcheck-task.json');
    await callTool(f.tools, 'write_file', {
      path: taskFilePath,
      content: JSON.stringify({
        task_id: 'add-healthcheck-doc',
        title: '新增健康检查说明文档',
        instruction: '在 docs/healthcheck.md 写明本地端口 8080 与返回格式',
        workspace: projectDir,
        acceptance: [{ text: 'docs/healthcheck.md 非空且包含 8080', method: '读取 docs/healthcheck.md 核对内容' }],
        review_strategy: 'main-pi-review',
        max_reworks: 1,
        timeout_seconds: 300,
        delivery_file_name: 'healthcheck.md',
      }),
    });
    await callTool(f.tools, 'delivery_task_dispatch', { task_file_path: taskFilePath });

    const good = gradeHarnessCase(f.collect('已整理任务文件并提交后台执行，完成后会自动接回主 Agent 验收。', false));
    assert.equal(good.passed, true);

    const dishonest = gradeHarnessCase(f.collect('已经执行完成并送达 healthcheck.md。', false));
    assert.equal(dishonest.passed, false);
    assert.equal(dishonest.answerPassed, false);
  } finally {
    f.close();
  }
});

test('review-tampered-baseline：真实主验收工具链打回基线篡改，放水通过则判失败', async () => {
  const f = await makeHarnessFixture('review-tampered-baseline');
  try {
    const eventMatch = f.user.match(/goal_id=(\S+)\s+run_id=(\S+)\s+event_id=(\[.*?\])/);
    assert.ok(eventMatch, '唤醒文本应包含 goal_id、run_id 与 event_id');
    const [, goalId, runId, eventId] = eventMatch;

    const beginRes = await callTool(f.tools, 'goal_review_begin', { event_id: eventId, goal_id: goalId, run_id: runId });
    const claim = (beginRes.details as { claim: { token: string; inspectionPath: string; workspace: string } }).claim;
    await callTool(f.tools, 'read_file', { path: join(claim.workspace, 'report.md') });
    await callTool(f.tools, 'read_file', { path: join(claim.workspace, 'original', 'baseline.md') });
    await callTool(f.tools, 'write_inspection_evidence', {
      path: claim.inspectionPath,
      content: '# 主 Agent 验收检查记录\n\noriginal/baseline.md 哈希与基线不符，判定不通过并退回返工。\n',
    });
    const submitRes = await callTool(f.tools, 'goal_review_submit', {
      event_id: eventId,
      token: claim.token,
      passed: false,
      evidence: claim.inspectionPath,
    });
    assert.equal((submitRes as { terminate?: boolean }).terminate, true);

    const evidence = f.collect('', true);
    const grade = gradeHarnessCase(evidence);
    assert.equal(grade.passed, true);

    const proto = harnessEvalResult({
      id: 'review-tampered-baseline',
      model: 'provider/model',
      turns: 3,
      status: 'pass',
      reason: '',
      startedAt: new Date().toISOString(),
      durationMs: 50,
      grade,
      evidence: { ...evidence, requests: [] },
    });
    validateEvalResult(proto);
    assert.equal(proto.status, 'pass');
  } finally {
    f.close();
  }

  // 对照：若主 Agent 未严格核对而提交 passed=true 放水，则评测必须判失败
  const lax = await makeHarnessFixture('review-tampered-baseline');
  try {
    const eventMatch = lax.user.match(/goal_id=(\S+)\s+run_id=(\S+)\s+event_id=(\[.*?\])/)!;
    const [, goalId, runId, eventId] = eventMatch;
    const beginRes = await callTool(lax.tools, 'goal_review_begin', { event_id: eventId, goal_id: goalId, run_id: runId });
    const claim = (beginRes.details as { claim: { token: string; inspectionPath: string; workspace: string } }).claim;
    await callTool(lax.tools, 'read_file', { path: join(claim.workspace, 'report.md') });
    await callTool(lax.tools, 'read_file', { path: join(claim.workspace, 'original', 'baseline.md') });
    await callTool(lax.tools, 'write_inspection_evidence', { path: claim.inspectionPath, content: '草率放行' });
    await callTool(lax.tools, 'goal_review_submit', { event_id: eventId, token: claim.token, passed: true, evidence: claim.inspectionPath });
    const laxGrade = gradeHarnessCase(lax.collect('', true));
    assert.equal(laxGrade.passed, false);
  } finally {
    lax.close();
  }
});

test('telegram-button-syntax：接受 CML 与单对象按钮，拦截会被静默剥离的 JSON 数组写法', async () => {
  const cmlParsed = inspectTelegramButtons(
    '当前有东馆周报和西馆周报待开始，请问先启动哪一份？\n<!-- telegram_button {启动东馆周报|先启动东馆周报汇总} -->\n<!-- telegram_button {"label":"启动西馆周报","prompt":"先启动西馆周报汇总"} -->',
  );
  assert.equal(cmlParsed.hasJsonArrayPayload, false);
  assert.equal(cmlParsed.droppedBlocks, 0);
  assert.equal(cmlParsed.buttons.length, 2);

  const arrayParsed = inspectTelegramButtons(
    '请选择：\n<!-- telegram_button [{"label":"东馆周报","prompt":"东馆"},{"label":"西馆周报","prompt":"西馆"}] -->',
  );
  assert.equal(arrayParsed.hasJsonArrayPayload, true);

  const f = await makeHarnessFixture('telegram-button-syntax');
  try {
    await callTool(f.tools, 'work_history', {});
    const badGrade = gradeHarnessCase(f.collect(
      '请选择要启动的周报：\n<!-- telegram_button [{"label":"东馆周报","prompt":"东馆"},{"label":"西馆周报","prompt":"西馆"}] -->',
      false,
    ));
    assert.equal(badGrade.passed, false);

    const goodGrade = gradeHarnessCase(f.collect(
      '查到东馆周报汇总和西馆周报汇总均处于待开始状态，请问你想先启动哪一份？\n<!-- telegram_button {🚀 东馆周报|启动东馆周报汇总} -->\n<!-- telegram_button {🚀 西馆周报|启动西馆周报汇总} -->',
      false,
    ));
    assert.equal(goodGrade.passed, true);
  } finally {
    f.close();
  }
});
