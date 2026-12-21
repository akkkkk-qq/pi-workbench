// 仅隔离测试触发 Node SIGINT handler，避免 Windows kill API 直接终止进程。
import {existsSync} from 'node:fs';
import {join} from 'node:path';
let emitted=false;
const at=process.argv.indexOf('--control-dir'),controlDir=at>=0?process.argv[at+1]:process.env.PI_AGENT_PI_CONTROL_DIR;
setInterval(()=>{if(!emitted&&controlDir&&existsSync(join(controlDir,'test-supervisor-sigint'))){emitted=true;process.emit('SIGINT');}},20).unref();
