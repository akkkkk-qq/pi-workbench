import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';

/**
 * 完整任务的 Promptfoo 外壳回归：配置里必须登记全部三题，
 * provider 只调用单题 JSON 入口，判分仍由模型评测的 score.checks 给出。
 */

test('Promptfoo 配置覆盖三条完整任务，两个指标都只读评分结果', () => {
  const config = readFileSync(new URL('../eval/promptfoo/full-tasks.yaml', import.meta.url), 'utf8');
  // 去掉注释，避免把说明文字里的示例当成实际登记的用例。
  const active = config.split(/\r?\n/).filter(line => !/^\s*#/.test(line)).join('\n');
  const listed = [...active.matchAll(/case:\s*([a-z-]+)/g)].map(match => match[1]).sort();
  assert.deepEqual(listed, ['interrupted', 'normal', 'wrong']);
  // 流程与终答是两个独立指标；流程不能把 answer 检查重复算进去。
  assert.match(active, /metric:\s*流程/);
  assert.match(active, /metric:\s*终答/);
  assert.match(active, /c\.part !== 'answer'/);
  assert.match(active, /r\.metrics\?\.flow === 1/);
  assert.match(active, /r\.metrics\?\.answer === 1/);
});

test('完整任务 provider 暴露稳定 id，未知题号直接报错而不启动子进程', async () => {
  const provider = createRequire(import.meta.url)('../eval/promptfoo/full-tasks-provider.cjs');
  const instance = new provider();
  assert.equal(instance.id(), 'pi-full-tasks');
  const result = await instance.callApi('', { vars: { case: 'unknown' } });
  assert.match(result.error, /未知完整任务题号/);
});
