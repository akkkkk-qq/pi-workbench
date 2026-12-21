import {createHash} from 'node:crypto';
import {existsSync,readFileSync,readdirSync} from 'node:fs';
import {join} from 'node:path';
import {observeProcessIdentity,provedGone,type ProcessProbe,type DescendantProbe,type ProcessIdentity} from './process-identity.ts';

/** 只登记有限执行阶段；历史 reviewer 目录保留在磁盘上，但不再参与停止证明。 */
export function executionStageNames(runDir:string):string[]{return existsSync(join(runDir,'coder'))?['coder']:[];}
export function executionIdentityNames(dir:string):string[]{return ['process.json','supervisor.json',...readdirSync(dir).filter(name=>/^process\.attempt-\d+\.json$/u.test(name)).sort()];}

export interface ExecutionStopProof {goalId:string;runId:string;runDir:string;fingerprint:string;observedAt:number}
/** 包含缺失文件和阶段目录列表；迟到启动、身份或收据会使旧证明失效。 */
export function executionEvidenceFingerprint(runDir:string):string {
  const stages=executionStageNames(runDir);
  return createHash('sha256').update(JSON.stringify(stages.map(stage=>[stage,
    ['request.json',...executionIdentityNames(join(runDir,stage)),'result.json','herdr-intent.json','herdr-host.json','host-started.json'].map(name=>{
      const file=join(runDir,stage,name);return [name,existsSync(file)?createHash('sha256').update(readFileSync(file)).digest('hex'):null];
    })]))).digest('hex');
}
/** 仅对已完整登记身份的有限进程生成停止证明；缺任何启动身份都保留未知。 */
export function collectExecutionStopProof(input:{goalId:string;runId:string;runDir:string;processProbe:ProcessProbe;descendantProbe:DescendantProbe}):ExecutionStopProof|null {
  try {
    const fingerprint=executionEvidenceFingerprint(input.runDir);
    const stages=executionStageNames(input.runDir);
    if(!stages.includes('coder'))return null;
    for(const stage of stages){
      const dir=join(input.runDir,stage);
      if(!existsSync(join(dir,'request.json')))return null;
      const request=JSON.parse(readFileSync(join(dir,'request.json'),'utf8'));
      if(request.taskId!==input.goalId||request.runId!==input.runId||request.phase!=='coder')return null;
      for(const name of executionIdentityNames(dir)){
        const record=JSON.parse(readFileSync(join(dir,name),'utf8'));
        const identity:ProcessIdentity=record.identity;
        if(record.taskId!==input.goalId||record.runId!==input.runId||!identity?.creationTime||!Number.isFinite(Date.parse(identity.creationTime))||!Number.isInteger(identity.pid)||identity.pid<=0)return null;
        const seen=input.processProbe.inspect(identity.pid);
        if(seen.exists&&(!seen.creationTime||!Number.isFinite(Date.parse(seen.creationTime))))return null;
        if(!provedGone(observeProcessIdentity(identity,{inspect:()=>seen}))||input.descendantProbe.list(identity.pid).length)return null;
      }
    }
    if(executionEvidenceFingerprint(input.runDir)!==fingerprint)return null;
    return {goalId:input.goalId,runId:input.runId,runDir:input.runDir,fingerprint,observedAt:Date.now()};
  }catch{return null;}
}
