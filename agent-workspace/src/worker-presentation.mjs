import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {existsSync,appendFileSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

const binary=fileURLToPath(new URL('../../herdr/herdr.exe',import.meta.url));
const run=(args)=>new Promise((resolve,reject)=>execFile(existsSync(binary)?binary:'herdr',args,
  {timeout:1500,windowsHide:true,maxBuffer:128*1024},error=>error?reject(error):resolve()));

/** 展示使用独立来源；只作用于当前宿主窗格，不向 Herdr 注册恢复命令。 */
export function createWorkerPresentation(request,host,{transport=run,env=process.env,diagnostic=message=>console.error(message)}={}) {
  const enabled=env.HERDR_ENV==='1'&&env.HERDR_PANE_ID===host.paneId&&env.HERDR_WORKSPACE_ID===host.workspaceId;
  const identity=`${request.taskId}:${request.runId}:${request.phase}:${host.paneId}`;
  const source=`work-pi:${createHash('sha256').update(identity).digest('hex').slice(0,24)}`;
  const agent=`worker-${request.phase}-${String(request.runId).slice(0,8)}`;
  const phase=request.phase==='coder'?'执行':'审查';
  const title=String(request.goalTitle||request.taskId).replace(/[\x00-\x1f\x7f]/gu,' ').slice(0,80);
  let seq=0,tail=Promise.resolve(),finished=false;
  const command=async(args)=>{try{await transport(args);}catch{
    // 展示失败不能影响原监督器、退出码或结果收据；日志只记操作，不转储凭据。
    const message=`[worker-presentation] ${args[1]} failed; execution evidence remains authoritative`;
    try{diagnostic(message);appendFileSync(join(request.dir,'presentation-errors.jsonl'),JSON.stringify({at:new Date().toISOString(),operation:args[1],source})+'\n');}catch{}
  }};
  const enqueue=action=>{if(!enabled)return Promise.resolve();tail=tail.then(action);return tail;};
  const metadata=async(status)=>{
    await command(['pane','report-metadata',host.paneId,'--source',source+'-display','--agent',agent,'--applies-to-source',source,'--title',`${title} · ${phase} · ${status}`,'--display-agent',`${phase} worker`,'--token',`summary=${status}`,'--ttl-ms','86400000','--seq',String(++seq)]);
    await command(['workspace','rename',host.workspaceId,`${title} · ${phase} · ${status}`]);
  };
  return {
    start(){return enqueue(async()=>{await command(['pane','report-agent',host.paneId,'--source',source,'--agent',agent,'--state','working','--message',`${title} · ${phase}中`,'--seq',String(++seq)]);await metadata('执行中');});},
    finish(receipt){if(finished)return tail;finished=true;return enqueue(async()=>{
      const matches=receipt?.taskId===request.taskId&&receipt?.runId===request.runId&&receipt?.phase===request.phase;
      const success=matches&&receipt.exitCode===0&&receipt.reason==='goal_complete';
      const status=success?'执行已结束·验收另查':matches&&receipt.reason==='cancelled'?'执行结束·取消待核对':'执行异常·需核对';
      await metadata(status);
      // 有限进程已结束，撤销本来源生命周期，避免保留成永远可接单的 idle 助手。
      await command(['pane','release-agent',host.paneId,'--source',source,'--agent',agent,'--seq',String(++seq)]);
    });},
  };
}
