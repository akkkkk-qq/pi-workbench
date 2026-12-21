import { writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { waitForWorkerAdmission } from '../helpers/worker-admission.mjs';
const mode = process.argv[2];
if (mode === 'hang') await new Promise(() => { setInterval(() => {}, 1000); });
await waitForWorkerAdmission();
if (mode === 'missing') process.exit(0);
const path = join(process.cwd(), 'page.html');
if (mode !== 'unchanged') writeFileSync(path, '<h1>WorkPi</h1>' + (mode === 'main-rework' ? process.env.TASK_RUN_ID : ''));
if(mode==='title-information'){
  const request=JSON.parse(readFileSync(join(process.env.TASK_RESULT_PATH,'..','request.json'),'utf8'));
  const answers=[...request.prompt.matchAll(/"answer":"([^"]+)"/g)];
  writeFileSync(path,`<h1>${answers.at(-1)?.[1]||'标题待确认'}</h1>`);
}
writeFileSync(process.env.TASK_RESULT_PATH, JSON.stringify({
  taskId: process.env.TASK_ID, runId: mode === 'wrong' ? 'old-run' : process.env.TASK_RUN_ID,
  reason: 'goal_complete', summary: 'built', artifacts: [path],
  ...(mode==='formal-review-self-check-failed'?{checks:[{name:'等待用户标题',passed:false,details:'草稿已完成，尚缺用户输入'}]}:{}),
}));
process.exit(mode === 'failed' ? 7 : 0);
