import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {EgoTaskRegistry} from '../src/ego-task-registry.mjs';

// 有限 Worker 不加载扩展，通过同一登记模块保存任务归属；不启动 ego。
try {
  const flag=name=>{const i=process.argv.indexOf(name);if(i<0||!process.argv[i+1])throw Error(`缺少 ${name}`);return process.argv[i+1];};
  const databasePath=flag('--task-db'),kind=flag('--task-kind');
  if(!['goal','delegation','legacy'].includes(kind))throw Error('Worker 任务类型无效。');
  const request=JSON.parse(readFileSync(process.argv[2],'utf8').replace(/^\uFEFF/,''));
  const identity={task_id:request.task_id,run_id:request.run_id,
    owner_session_id:`worker:${request.task_id}:${request.run_id}`,source:{kind,databasePath}};
  const registry=new EgoTaskRegistry(join(process.env.PI_CODING_AGENT_DIR||'', 'ego-task-bindings.db'));
  try {
    const result=request.operation==='reserve'?registry.reserve(identity):request.operation==='status'?{binding:registry.current(identity),mayCreate:false}:
      request.operation==='bind'?registry.bind(identity,request.token,request.space_id):request.operation==='unknown'?registry.markUnknown(identity,request.token):null;
    if(result===null&&request.operation!=='status')throw Error('不支持的登记操作。');
    console.log(JSON.stringify(result));
  }finally{registry.close();}
}catch(error){console.error(error.message);process.exitCode=1;}
