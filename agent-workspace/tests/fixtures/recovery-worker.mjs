// 恢复续作夹具：第一次 coder 写一个阶段文件后挂起，由监督器按超时终止；
// 带 inherited 清单的续作 coder 核对继承文件哈希后补齐最终产物。
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { waitForWorkerAdmission } from '../helpers/worker-admission.mjs';

const review = process.env.TASK_RESULT_PATH.endsWith('review-result.json');
const dir = join(process.env.TASK_RESULT_PATH, '..');
const request = JSON.parse(readFileSync(join(dir, 'request.json'), 'utf8'));

if (review) {
  await waitForWorkerAdmission();
  const coder = JSON.parse(readFileSync(join(dir, '..', 'coder', 'coder-result.json'), 'utf8'));
  for (const path of coder.artifacts) readFileSync(path);
  writeFileSync(process.env.TASK_RESULT_PATH, JSON.stringify({
    taskId: process.env.TASK_ID, runId: process.env.TASK_RUN_ID, reason: 'goal_complete',
    passed: true, evidence: '读取继承文件与新增页面，内容符合要求', summary: 'reviewed',
  }));
  process.exit(0);
}

const inherited = Array.isArray(request.inherited) ? request.inherited : [];
if (inherited.length) {
  await waitForWorkerAdmission();
  const sha256 = path => createHash('sha256').update(readFileSync(path)).digest('hex');
  for (const item of inherited) {
    if (!existsSync(item.path) || sha256(item.path) !== item.sha256) {
      writeFileSync(process.env.TASK_RESULT_PATH, JSON.stringify({
        taskId: process.env.TASK_ID, runId: process.env.TASK_RUN_ID, reason: 'error', error: `inherited mismatch: ${item.path}`,
      }));
      process.exit(3);
    }
  }
  for (const item of inherited) {
    if (item.mode === 'revise') writeFileSync(item.path, `revised ${process.env.TASK_RUN_ID}`);
  }
  const page = join(process.cwd(), 'page.html');
  writeFileSync(page, `<h1>continued ${process.env.TASK_RUN_ID}</h1>`);
  writeFileSync(process.env.TASK_RESULT_PATH, JSON.stringify({
    taskId: process.env.TASK_ID, runId: process.env.TASK_RUN_ID, reason: 'goal_complete', summary: 'continued',
    artifacts: [...inherited.map(item => item.path), page],
  }));
  process.exit(0);
}

writeFileSync(join(process.cwd(), 'partial.txt'), `partial ${process.env.TASK_RUN_ID}`);
await new Promise(() => { setInterval(() => {}, 1000); });
