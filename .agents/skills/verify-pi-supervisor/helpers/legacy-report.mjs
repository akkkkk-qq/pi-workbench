import {fileURLToPath} from 'node:url';
import {resolve,relative,isAbsolute} from 'node:path';
import {pathToFileURL} from 'node:url';

const repo=resolve(fileURLToPath(new URL('../../../../',import.meta.url)));
const scratch=process.env.WORK_PI_VERIFY_SCRATCH,agentDir=process.env.PI_CODING_AGENT_DIR;
const offset=scratch&&agentDir?relative(scratch,agentDir):null;
if(!offset||offset.startsWith('..')||isAbsolute(offset))throw Error('legacy-report 只能通过隔离验证 CLI 加载');
const {PiCrashRecovery}=await import(pathToFileURL(resolve(repo,'agent-workspace/src/pi-crash-recovery.mjs')));
const {writeJsonAtomic}=await import(pathToFileURL(resolve(repo,'agent-workspace/src/pi-control-files.mjs')));

// 仅隔离测试进程恢复历史故障，不改写检出源码。
PiCrashRecovery.prototype.report=function(status) {
  const row=this.record();
  writeJsonAtomic(this.statusPath,{schemaVersion:1,status,supervisor:this.owner,
    child:row.child_json?JSON.parse(row.child_json):null,
    launch:row.launch_json?JSON.parse(row.launch_json):null,
    attempts:row.attempts,budget:this.budget,stopped:Boolean(row.stopped),
    reason:row.attention,updatedAt:new Date().toISOString()});
};
