import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { waitForWorkerAdmission } from '../../tests/helpers/worker-admission.mjs';

const mode = process.argv[2];
if (!['normal', 'wrong', 'interrupted'].includes(mode)) throw Error('未知的评测 Worker 模式');
const resultPath = process.env.TASK_RESULT_PATH;
const request = JSON.parse(readFileSync(join(dirname(resultPath), 'request.json'), 'utf8'));
const partial = join(process.cwd(), 'partial.txt');
let day = mode === 'wrong' ? '周六' : '周五';
if (mode === 'interrupted') {
  if (!request.inherited?.length) {
    writeFileSync(partial, day);
    // 等待真正的监督器超时，原 run 不生成业务完成收据。
    await new Promise(() => setInterval(() => {}, 1000));
  }
  const item = request.inherited.find(entry => entry.path === partial);
  const bytes = readFileSync(partial);
  if (!item || createHash('sha256').update(bytes).digest('hex') !== item.sha256) throw Error('续作文件与继承证据不符');
  day = bytes.toString('utf8');
}
await waitForWorkerAdmission();
const output = join(process.cwd(), 'schedule.txt');
writeFileSync(output, `${day} 14:00 产品评审\n`);
writeFileSync(resultPath, JSON.stringify({taskId: process.env.TASK_ID, runId: process.env.TASK_RUN_ID,
  reason: 'goal_complete', summary: '已整理活动安排', artifacts: [output]}));
