import test from 'node:test';
import assert from 'node:assert/strict';
import { browserWorkerInstructions } from '../src/browser-worker.ts';
import { egoBrowserPolicy } from '../src/ego-browser-policy.ts';

test('新 Worker 使用 ego，身份留存且不依赖旧账号路由配置', () => {
  const previous=process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR='Z:/nonexistent-ego-test';
  try {
    const prompt=browserWorkerInstructions({task_id:'ego-task',run_id:'ego-run'},true);
    assert.ok(prompt.startsWith(egoBrowserPolicy));
    assert.match(prompt,/ego-browser skill/);
    assert.match(prompt,/"task_id":"ego-task","run_id":"ego-run"/);
    assert.match(prompt,/有限 Worker/);
    assert.match(prompt,/不声明 goal_complete/);
    assert.doesNotMatch(prompt,/--scope|acquire 领取|主 Pi 的网页操作必须使用 agent_browser/);
  } finally {
    if(previous===undefined)delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR=previous;
  }
});

test('截图遵循上游当前模型验图，保留旧任务恢复和未知提交边界', () => {
  assert.match(egoBrowserPolicy,/当前模型直接读图/);
  assert.match(egoBrowserPolicy,/最多重试三次/);
  assert.match(egoBrowserPolicy,/不静默换模型/);
  assert.match(egoBrowserPolicy,/不自动迁移到 ego/);
  assert.match(egoBrowserPolicy,/旧 work\/personal 绑定不代表 ego 账号已绑定/);
});

test('自有邮箱验证码与常规协议允许自动完成，个人凭据、CAPTCHA 与付款仍须人工接管', () => {
  assert.match(egoBrowserPolicy,/自身已配置邮箱.*mail_list\/mail_read.*回填提交/);
  assert.match(egoBrowserPolicy,/常规用户协议\/服务条款\/隐私政策复选框.*自动勾选/);
  assert.match(egoBrowserPolicy,/付费、自动续费.*拦截/);
  assert.match(egoBrowserPolicy,/图形或滑块 CAPTCHA.*handOff/);
});
