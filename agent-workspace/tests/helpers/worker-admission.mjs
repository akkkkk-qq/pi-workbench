import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export async function waitForWorkerAdmission() {
  const path = join(dirname(process.env.TASK_RESULT_PATH), 'process.json');
  const deadline = Date.now() + 30_000;
  // Windows 身份查询可能晚于夹具完成，只有监督器记录本次进程身份后才允许有限夹具退出。
  while (Date.now() < deadline) {
    let admission;
    try { admission = JSON.parse(readFileSync(path, 'utf8')); }
    catch (error) {
      if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
    }
    if (admission?.taskId === process.env.TASK_ID && admission?.runId === process.env.TASK_RUN_ID
      && admission?.identity?.pid === process.pid
      && typeof admission.identity.creationTime === 'string'
      && Number.isFinite(Date.parse(admission.identity.creationTime))) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw Error(`Fixture worker admission unavailable: ${path}`);
}
