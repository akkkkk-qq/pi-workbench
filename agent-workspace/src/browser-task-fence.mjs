import {existsSync,readFileSync} from 'node:fs';
import {join,isAbsolute,resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';

// 任务来源在派单时解析，Worker 和 Herdr 不再各自猜测另一份默认数据库。
export function browserTaskDatabase(kind,env=process.env) {
  const override=kind==='legacy'?env.PI_AGENT_WORKSPACE_DB:env.PI_AGENT_DELIVERY_DB;
  const path=override || (env.PI_CODING_AGENT_DIR?join(env.PI_CODING_AGENT_DIR,'agent-workspace.db'):undefined);
  if(!path || path===':memory:')throw Error('浏览器 Worker 需要可持久读取的任务数据库。');
  return resolve(path);
}

// 清理与操作门禁共享状态解释；阶段结束只证明应停止操作，不代表业务验收。
export function browserEndStateForStatus(status,kind,phase,cancelRequested=false) {
  if(kind==='legacy')return cancelRequested || status==='cancelled'?'cancelled':status==='failed'?'failed':undefined;
  if(['cancelling','cancelled','abandoned'].includes(status))return 'cancelled';
  if(status==='blocked')return 'failed';
  if((kind==='delegation' || phase==='coder') && ['executed','verifying'].includes(status))return 'phase_ended';
  if(['accepted','delivered'].includes(status))return 'completed';
}

// 派发模型回合前的同步准入检查；领取后的异步窗口不能使用旧空间或取消状态。
export function assertBrowserNativeResume(space,base) {
  if(!['work','personal'].includes(space?.scope))throw Error('原生续作账号无效。');
  const path=join(space.scope==='work'?base:join(base,'spaces','personal'),'task-space.json');
  const current=JSON.parse(readFileSync(path,'utf8'));
  if(current.taskId!==space.taskId || current.runId!==space.runId || current.generation!==space.generation ||
    !space.nativeResume?.id || current.nativeResume?.id!==space.nativeResume.id || current.nativeResume.dispatch!=='intent' ||
    current.status!=='agent' || current.cancelled || current.pending || current.cleanup ||
    browserTaskFence(current.taskId,current.runId,current.taskBinding))throw Error('原生续作已取消、来源失效或空间已变化；不启动模型回合。');
}

// 已登记任务查不到可信来源时保持不确定性，不能把“查不到”当作“未取消”。
export function browserTaskFence(task,run,binding) {
  const agentDir=process.env.PI_CODING_AGENT_DIR;
  const legacy=/^\d+$/.test(task) && run===`legacy-${task}`;
  const phase=run.match(/^(.*):(coder|reviewer)$/);
  const kind=binding?.kind || (legacy?'legacy':phase?'goal':undefined);
  if(binding && (!['legacy','goal','delegation'].includes(kind) || !isAbsolute(binding.databasePath || '')))return 'task_source_unavailable';
  if(!binding && !agentDir)return kind?'task_source_unavailable':undefined;
  const path=binding?.databasePath || browserTaskDatabase(legacy?'legacy':'goal');
  if(!existsSync(path))return kind?'task_source_unavailable':undefined;
  const db=new DatabaseSync(path,{readOnly:true});
  const has=table=>Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table));
  try {
    if(kind==='legacy') {
      if(!legacy || !has('tasks'))return 'task_source_unavailable';
      const row=db.prepare('SELECT * FROM tasks WHERE id=?').get(Number(task));
      if(!row)return 'task_source_unavailable';
      return browserEndStateForStatus(row.status,'legacy',undefined,row.cancel_requested)?'task_ended':undefined;
    }
    if(kind==='goal' && !phase)return 'task_source_unavailable';
    let goalId=kind==='delegation'?null:phase?task:null;
    if(!phase && has('delegations')) {
      const record=db.prepare('SELECT * FROM delegations WHERE id=?').get(task);
      if(!record)return kind?'task_source_unavailable':undefined;
      if((record.run_id || record.id)!==run)return 'stale_run';
      if(['resolved','rejected'].includes(record.submit_state))return 'task_ended';
      if(has('herdr_goal_bindings')) {
        const linked=db.prepare('SELECT b.goal_id FROM herdr_goal_bindings b JOIN delegations d ON d.goal_id=b.goal_id WHERE d.id=?').get(task);
        goalId=linked?.goal_id;
      }
      if(!goalId)return;
    }
    if(!goalId)return kind?'task_source_unavailable':undefined;
    if(!has('delivery_goals'))return 'task_source_unavailable';
    const row=db.prepare('SELECT status,active_run_id FROM delivery_goals WHERE id=?').get(goalId);
    if(!row)return 'task_source_unavailable';
    if(row.active_run_id!==(phase?phase[1]:run))return 'stale_run';
    if(browserEndStateForStatus(row.status,phase?'goal':'delegation',phase?.[2]))return 'task_ended';
  }finally{db.close();}
}
