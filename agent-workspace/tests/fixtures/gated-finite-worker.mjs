import {writeFileSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {waitForWorkerAdmission} from '../helpers/worker-admission.mjs';
await waitForWorkerAdmission();
const phase=process.env.TASK_RESULT_PATH.endsWith('review-result.json')?'reviewer':'coder';
writeFileSync(join(process.cwd(),`fixture-${phase}-ready.json`),JSON.stringify({pid:process.pid,phase}));
while(!existsSync(join(process.cwd(),`fixture-${phase}-release`)))await new Promise(resolve=>setTimeout(resolve,25));
process.argv[2]='success';
await import('./finite-worker.mjs');
