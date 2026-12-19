// 旧 BrowserRuntime/NeoProbe/BrowserLifecycle 链路已随冻结浏览器模块删除；
// 本文件仅保留仍在线上路径使用的 browser-task-fence（任务围栏）行为测试。
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {WorkStore} from '../src/store.ts';
import {browserTaskFence,browserTaskDatabase,assertBrowserNativeResume} from '../src/browser-task-fence.mjs';
import {DeliveryProtocol} from '../src/delivery-protocol.ts';

test('派单绑定的任务库跨 Worker 环境变化仍有效，来源缺失不放行',()=>{
  const root=mkdtempSync(join(tmpdir(),'browser-binding-'));const path=join(root,'authority.db');const protocol=new DeliveryProtocol(path);
  try {
    const goal=protocol.createGoal({title:'bound browser',instruction:'read fixture',acceptance:[{text:'read'}]});
    const run=protocol.startRun(goal.id,'pi-runner',root);
    const identity={scope:'work',task_id:goal.id,run_id:`${run.activeRunId}:coder`};
    const binding={kind:'goal' as const,databasePath:path};
    // 新控制进程无须沿用自己的环境猜库，持久空间保存了原数据库身份。
    assert.equal(browserTaskFence(goal.id,identity.run_id,{...binding,databasePath:join(root,'missing.db')}),'task_source_unavailable');
    assert.equal(browserTaskFence('missing',identity.run_id,binding),'task_source_unavailable');
    assert.equal(browserTaskDatabase('goal',{PI_CODING_AGENT_DIR:root,PI_AGENT_DELIVERY_DB:path}),path);
  }finally{protocol.close();rmSync(root,{recursive:true,force:true});}
});

test('领取原生续作后取消，模型注入前的同步门禁拒绝旧事件',()=>{
  const root=mkdtempSync(join(tmpdir(),'browser-native-resume-'));const path=join(root,'tasks.db');const store=new WorkStore(path);
  try {
    const task=store.createTask('native resume','pane');store.setTaskStatus(task.id,'running');
    const space={scope:'work',taskId:String(task.id),runId:`legacy-${task.id}`,generation:'g',status:'agent',
      taskBinding:{kind:'legacy',databasePath:path},nativeResume:{id:'resume',dispatch:'intent'}};
    writeFileSync(join(root,'task-space.json'),JSON.stringify(space));
    assertBrowserNativeResume(space,root);
    store.requestTaskCancellation(task.id);
    assert.throws(()=>assertBrowserNativeResume(space,root),/不启动模型回合/);
  }finally{store.close();rmSync(root,{recursive:true,force:true});}
});

test('Worker fence reads durable cancellation from the actual task schemas and rejects stale runs',()=>{
  const root=mkdtempSync(join(tmpdir(),'browser-task-fence-'));
  const path=join(root,'state.db');const store=new WorkStore(path);const protocol=new DeliveryProtocol(path);
  const previousWork=process.env.PI_AGENT_WORKSPACE_DB,previousDelivery=process.env.PI_AGENT_DELIVERY_DB;
  process.env.PI_AGENT_WORKSPACE_DB=path;process.env.PI_AGENT_DELIVERY_DB=path;
  try {
    const task=store.createTask('legacy','pane');store.setTaskStatus(task.id,'running');
    assert.equal(browserTaskFence(String(task.id),`legacy-${task.id}`),undefined);
    store.requestTaskCancellation(task.id);
    assert.equal(browserTaskFence(String(task.id),`legacy-${task.id}`),'task_ended');
    const goal=protocol.createGoal({title:'browser',instruction:'read page',acceptance:[{text:'verified'}]});
    const run=protocol.startRun(goal.id,'pi-runner',root);
    assert.equal(browserTaskFence(goal.id,`${run.activeRunId}:coder`),undefined);
    assert.equal(browserTaskFence(goal.id,'old:coder'),'stale_run');
    protocol.requestCancellation(goal.id);
    assert.equal(browserTaskFence(goal.id,`${run.activeRunId}:coder`),'task_ended');
    assert.equal(browserTaskFence('unregistered-main-task','round'),undefined);
  }finally {
    if(previousWork===undefined)delete process.env.PI_AGENT_WORKSPACE_DB;else process.env.PI_AGENT_WORKSPACE_DB=previousWork;
    if(previousDelivery===undefined)delete process.env.PI_AGENT_DELIVERY_DB;else process.env.PI_AGENT_DELIVERY_DB=previousDelivery;
    protocol.close();store.close();rmSync(root,{recursive:true,force:true});
  }
});
