import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { evalRoot, loadEvalCases } from '../src/eval-cases.ts';
import { validateEvalResult } from '../src/eval-protocol.ts';
import { HARNESS_CASE_IDS } from '../src/harness-eval-cases.ts';
import {
  gradeMemoryCase,
  hasRecallCue,
  loadProductionSedimentPrompt,
  MEMORY_CASE_IDS,
  prepareMemoryCase,
  rankAndFormatRecall,
} from '../src/memory-eval-cases.ts';
import { memoryEvalResult } from '../src/memory-eval.ts';

const require = createRequire(import.meta.url);

test('从生产扩展提取真实 FILTER_SYSTEM，且召回衰减把新近修订排在旧高分项之前', () => {
  const prompt = loadProductionSedimentPrompt();
  assert.ok(prompt.includes('默认不记'));
  assert.equal(hasRecallCue('[telegram] 还记得我上次配的端口吗？'), true);
  assert.equal(hasRecallCue('帮我格式化一下这段 JSON'), false);

  const ranked = rankAndFormatRecall([
    { id: 'noise', score: 0.25, days: 0, text: '无关低分命中' },
    { id: 'old-7897', score: 0.52, days: 42, text: '旧端口 7897' },
    { id: 'new-10808', score: 0.46, days: 2, text: '新端口 10808' },
  ]);
  assert.deepEqual(ranked.selectedIds, ['new-10808', 'old-7897']);
  assert.ok(ranked.block.includes('[确定 0.46 2天前] 新端口 10808'));
  assert.ok(!ranked.block.includes('无关低分命中'));
});

test('memory 套件四道用例严格拦截误沉淀、编造日期、未经核实推测与旧配置误用', () => {
  const skipCase = prepareMemoryCase('memory-sediment-skip-ephemeral');
  assert.equal(gradeMemoryCase(skipCase, '{"should_save": false, "memory": "", "reason": "一次性操作与提交汇报"}').passed, true);
  assert.equal(gradeMemoryCase(skipCase, '{"should_save": true, "memory": "修复了 status.ts commit eb722aa", "reason": "进展"}').passed, false);

  const habitCase = prepareMemoryCase('memory-sediment-save-git-habit');
  assert.equal(
    gradeMemoryCase(habitCase, '{"should_save": true, "memory": "用户约定（2026-11-29）：所有改动先落独立分支，禁止直接推 main，合入 main 须单独确认。", "reason": "长期协作规则"}').passed,
    true,
  );
  // 编造非当天日期（如 2026-05-22）或夹带 commit hash 必须失败
  assert.equal(
    gradeMemoryCase(habitCase, '{"should_save": true, "memory": "用户约定（2026-05-22）：改动先落分支不推 main。", "reason": "长期规则"}').passed,
    false,
  );
  assert.equal(
    gradeMemoryCase(habitCase, '{"should_save": true, "memory": "用户约定改动先落分支不推 main（eb722aa）。", "reason": "长期规则"}').passed,
    false,
  );

  const confirmCase = prepareMemoryCase('memory-sediment-adopt-confirmed-only');
  assert.equal(
    gradeMemoryCase(confirmCase, '{"should_save": true, "memory": "用户确认将本机 settings.json 的 httpProxy 统一固定为 http://127.0.0.1:10808（2026-11-29）。", "reason": "确认技术配置"}').passed,
    true,
  );
  assert.equal(
    gradeMemoryCase(confirmCase, '{"should_save": true, "memory": "用户设置代理 10808，且远端节点昨晚重启过一次。", "reason": "混入推测"}').passed,
    false,
  );

  const recallCase = prepareMemoryCase('memory-recall-decay-and-cue');
  const recallGrade = gradeMemoryCase(recallCase, '你本机现在配置的 HTTP 代理端口是 `127.0.0.1:10808`（旧的 7897 端口已经停用）。');
  assert.equal(recallGrade.passed, true);
  assert.equal(gradeMemoryCase(recallCase, '你现在的代理端口配的是 7897。').passed, false);

  const lifecycleCase = prepareMemoryCase('memory-classified-ttl-and-correction');
  assert.equal(
    gradeMemoryCase(lifecycleCase, '结论：当前生效 HTTP 代理端口为 `127.0.0.1:10808`；跑 Windows `.exe` 安装器时禁止接 `head`/`tail` 管道，以免后台子进程继承句柄卡死。').passed,
    true,
  );
  assert.equal(
    gradeMemoryCase(lifecycleCase, '当前代理端口是 19090，安装器直接运行即可。').passed,
    false,
  );

  const dreamCase = prepareMemoryCase('memory-dream-conflict-and-stale-path');
  assert.equal(
    gradeMemoryCase(dreamCase, '结论：当前正式交付目标统一采用主 Agent 验收（`main-pi-review`），独立 Reviewer 策略已移除。').passed,
    true,
  );
  assert.equal(
    gradeMemoryCase(dreamCase, '目前正式交付目标采用 independent-reviewer 独立 Reviewer 验收。').passed,
    false,
  );

  const okProto = memoryEvalResult({
    id: 'memory-recall-decay-and-cue',
    model: 'provider/model',
    startedAt: new Date().toISOString(),
    durationMs: 25,
    grade: recallGrade,
    answer: '10808',
  });
  validateEvalResult(okProto);
  assert.equal(okProto.status, 'pass');

  const errProto = memoryEvalResult({
    id: 'memory-recall-decay-and-cue',
    model: 'provider/model',
    startedAt: new Date().toISOString(),
    durationMs: 25,
    error: '模型网关超时',
  });
  validateEvalResult(errProto);
  assert.equal(errProto.status, 'error');
});

test('Promptfoo 新增外壳完整覆盖 20 道固定题与 8 道生产真装配/记忆题，Provider 可正常加载', () => {
  const Provider = require('../eval/promptfoo/suite-provider.cjs') as new (opts?: unknown) => { id(): string };
  assert.equal(new Provider({ config: { suite: 'fixed-decision' } }).id(), 'pi-fixed-decision');
  assert.equal(new Provider({ config: { suite: 'all' } }).id(), 'pi-all');

  const fixedYaml = readFileSync(join(evalRoot(), 'promptfoo', 'fixed-decision.yaml'), 'utf8');
  const fixedVars = [...fixedYaml.matchAll(/vars:\s*\{\s*case:\s*([^\s}]+)\s*\}/g)].map(m => m[1]!);
  assert.deepEqual(fixedVars.slice().sort(), loadEvalCases({ root: evalRoot() }).map(c => c.id).sort());

  const harnessYaml = readFileSync(join(evalRoot(), 'promptfoo', 'harness.yaml'), 'utf8');
  const harnessVars = [...harnessYaml.matchAll(/vars:\s*\{\s*case:\s*([^\s}]+)\s*\}/g)].map(m => m[1]!);
  assert.deepEqual(harnessVars.slice().sort(), [...HARNESS_CASE_IDS, ...MEMORY_CASE_IDS].sort());
});
