// 仅隔离测试：固定在已 spawn、尚未绑定出生身份的窗口，供父进程退出验证。
import {PiCrashRecovery} from '../../src/pi-crash-recovery.mjs';
import {writeFileSync} from 'node:fs';
import {join} from 'node:path';
const bind=PiCrashRecovery.prototype.bind;
PiCrashRecovery.prototype.bind=function(pid,token) {
  writeFileSync(join(this.controlDir,'bind-paused.json'),JSON.stringify({pid,supervisorPid:process.pid}));
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,20000);
  return bind.call(this,pid,token);
};
