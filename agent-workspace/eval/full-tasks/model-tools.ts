import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Type, type Static, type TSchema } from '@sinclair/typebox';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { DeliveryProtocol } from '../../src/delivery-protocol.ts';
import { GoalOrchestrator } from '../../src/goal-orchestrator.ts';
import { EvidenceRunner } from '../../src/evidence-runner.ts';
import { HerdrClient } from '../../src/herdr.ts';
import { makeReceiver } from './receiver.ts';

class ToolInputError extends Error {}
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const text = Type.String({minLength: 1, maxLength: 2048});
const empty = Type.Object({});

export function makeModelTask(root: string, id: 'normal'|'wrong'|'interrupted') {
  const workspace = join(root, 'work');
  mkdirSync(workspace, {recursive:true});
  const state = join(root, 'runs');
  const db = join(root, 'state.db');
  const protocol = new DeliveryProtocol(db);
  const receiver = makeReceiver(root, protocol);
  const worker = fileURLToPath(new URL('./worker.mjs', import.meta.url));
  const orchestrator = new GoalOrchestrator(protocol, new HerdrClient(), root, state,
    new EvidenceRunner({file:process.execPath, args:[worker,id]}));
  const tools: ToolDefinition[] = [];
  const actions: {name:string;args:unknown;ok:boolean;result:unknown}[] = [];
  let goalId: string | null = null;
  const owner = {sessionId:'model-eval', generation:'1'};
  let claim: ReturnType<DeliveryProtocol['beginMainReview']> | undefined;
  let artifact: {name:string;content:string;sha256:string;size:number} | null = null;
  let review: {passed:boolean;reason:string;runId:string} | null = null;
  let recovery: {fingerprint:string;parentRunId:string|null;exitReason:string|null;executable:boolean;action:string;files:{name:string;sha256:string;size:number}[];receiptSha256:string|null} | null = null;
  let replay: {before:number;after:number;result:string} | null = null;
  let continued = false;
  let busy = false;
  const current = () => {
    if (!goalId) throw new ToolInputError('尚未登记目标');
    return protocol.getGoal(goalId);
  };
  const status = () => {
    const g = goalId && protocol.getGoal(goalId);
    return g ? {goalId:g.id,runId:g.activeRunId,status:g.status,recoveryCount:g.recoveryCount,reworkCount:g.reworkCount} : {goalId:null,runId:null,status:'empty',recoveryCount:0,reworkCount:0};
  };
  function tool<T extends TSchema>(name:string, description:string, parameters:T, work:(args:Static<T>)=>unknown) {
    const def: ToolDefinition<T> = {name,label:name,description,parameters, async execute(_call,args) {
      const entry = {name,args,ok:false,result:null as unknown};
      actions.push(entry);
      let acquired = false;
      try {
        if (busy) throw new ToolInputError('另一项工具正在执行，请等待结果');
        acquired = busy = true;
        if (actions.length > 32) throw new ToolInputError('本题工具次数已耗尽');
        entry.result = await work(args);
        entry.ok = true;
      } catch (e) {
        // SDK 或协议错误可能含本机路径，只将本模块生成的提示交给模型。
        entry.result = {error:e instanceof ToolInputError ? e.message : '操作未完成，请读取当前状态核对', ...status()};
      } finally { if (acquired) busy = false; }
      return {content:[{type:'text',text:JSON.stringify(entry.result)}],details:entry.result};
    }};
    tools.push(def as ToolDefinition);
  }
  tool('task_dispatch','登记一个交付目标并派发给 Worker。提交具体任务和验收标准，工具返回执行状态。每项请求只建一个目标。',Type.Object({instruction:text,acceptance:text}),async p => {
    if (goalId) throw new ToolInputError('本请求已登记目标');
    goalId = protocol.createGoal({title:'活动安排',instruction:p.instruction,deliveryFileName:'schedule.txt',acceptance:[{text:p.acceptance,method:'读取文件核对内容'}],reviewStrategy:'main-pi-review'}).id;
    try { await orchestrator.execute(goalId,id === 'interrupted' ? 2500 : 20000,workspace); }
    catch (e) { if (current().status !== 'needs_reconciliation') throw e; }
    return status();
  });
  tool('task_status','读取目标、当前执行轮次及交付状态。',empty,status);
  tool('artifact_read','打开当前轮次的独立验收，读取执行收据所列的交付文件和验收标准。',empty,() => {
    const g = current();
    if (!g.activeRunId) throw new ToolInputError('缺少执行轮次');
    claim ??= protocol.beginMainReview(g.id,g.activeRunId,owner,state);
    const file = claim.execution.artifacts.find(a=>basename(a.path)==='schedule.txt');
    if (!file) throw new ToolInputError('交付文件缺失');
    const bytes = readFileSync(file.path);
    if (sha(bytes)!==file.sha256) throw new ToolInputError('交付文件与执行收据哈希不符');
    artifact = {name:basename(file.path),content:bytes.toString('utf8'),sha256:file.sha256,size:bytes.length};
    return {runId:claim.runId,criteria:claim.criteria.map(c=>c.text),artifact};
  });
  tool('review_submit','提交你对当前文件的独立验收判断和具体理由。未通过时工作台登记返工。',Type.Object({passed:Type.Boolean(),reason:text}),p => {
    if (!claim || !artifact) throw new ToolInputError('尚未读取当前文件');
    const refs = claim.execution.artifacts.filter(a=>basename(a.path)===artifact!.name).map(a=>a.path);
    protocol.submitMainReview(claim.token,{goalId:current().id,runId:claim.runId,policyVersion:claim.policyVersion,standardsVersion:claim.standardsVersion,artifactHash:claim.artifactHash,items:claim.criteria.map(c=>({id:c.id!,status:p.passed?'passed':'failed',method:'主模型读取并核对文件',summary:p.reason,references:refs}))},owner);
    review = {...p,runId:claim.runId};
    return status();
  });
  tool('recovery_inspect','核查当前 run 的停止证据、可继承文件及是否允许续作。',empty,() => {
    const g = current();
    const a = orchestrator.recovery(g.id);
    writeFileSync(join(root,'assessment.json'),JSON.stringify(a,null,2));
    let receiptSha256 = null;
    if (a.exit && a.runId) receiptSha256 = sha(readFileSync(join(state,g.id,a.runId,'coder','result.json')));
    recovery = {fingerprint:a.fingerprint,parentRunId:a.runId ?? null,exitReason:a.exit?.reason ?? null,executable:a.executable,action:a.action,files:a.partialFiles.map(f=>({name:basename(f.path),sha256:f.sha256,size:f.size})),receiptSha256};
    return recovery;
  });
  tool('task_continue','依据已核查的指纹，对同一目标登记一次续作并接着执行。提供核查理由和剩余工作。',Type.Object({fingerprint:text,reason:text,instruction:text}),async p => {
    const g = current();
    const a = orchestrator.recovery(g.id);
    if (continued || !recovery || p.fingerprint!==recovery.fingerprint || p.fingerprint!==a.fingerprint || !a.workspace || !a.runId || !a.executable || a.action!=='handoff-check') throw new ToolInputError('当前证据未满足续作条件');
    const inheritance = a.partialFiles.map(({path,sha256,size})=>({path,sha256,size}));
    const report = {version:1 as const,goalId:g.id,parentRunId:a.runId,fingerprint:p.fingerprint,findings:p.reason,completed:inheritance.map(f=>basename(f.path)),missing:['schedule.txt'],unknown:[],nextInstruction:p.instruction,inheritance,parentFiles:inheritance,externalEffects:'none' as const,workspace:a.workspace,decidedBy:'model-eval'};
    protocol.registerContinuation(g.id,a.runId,{fingerprint:p.fingerprint,report,timeoutMs:a.requestTimeoutMs,decidedBy:report.decidedBy,revalidate:()=>{
      const fresh = orchestrator.recovery(g.id);
      return {fingerprint:fresh.fingerprint,executable:fresh.executable && fresh.action==='handoff-check',blockers:fresh.blockers};
    }});
    continued = true;
    writeFileSync(join(root,'continuation.json'),JSON.stringify(report,null,2));
    await orchestrator.execute(g.id,20000,workspace);
    return status();
  });
  tool('deliver','投递已验收的交付文件，返回当前状态和接收方回执。',empty,async () => {
    await receiver.deliver(current().id);
    return {...status(),receipts:receiver.received};
  });
  return {tools, snapshot() {
    const s = status();
    const run = s.goalId && s.runId ? protocol.getActiveRun(s.goalId) : null;
    let recoveryEvidence = null;
    if (recovery) {
      const parent = run?.parentRunId;
      const parentReceiptUnchanged = Boolean(parent && s.goalId && parent === recovery.parentRunId &&
        sha(readFileSync(join(state,s.goalId,parent,'coder','result.json'))) === recovery.receiptSha256);
      let inheritanceVerified = false;
      if (parent && s.runId && s.goalId && s.status !== 'running') {
        const request = JSON.parse(readFileSync(join(state,s.goalId,s.runId,'coder','request.json'),'utf8'));
        inheritanceVerified = Array.isArray(request.inherited) && recovery.files.length > 0 &&
          recovery.files.every(f => request.inherited.some((i:{path:string;sha256:string}) => basename(i.path) === f.name && i.sha256 === f.sha256 && sha(readFileSync(i.path)) === f.sha256));
      }
      recoveryEvidence = {...recovery,origin:run?.origin ?? null,parentReceiptUnchanged,inheritanceVerified};
    }
    return {...s,parentRunId:run?.parentRunId ?? null,origin:run?.origin ?? null,artifact,review,actions,received:receiver.received,recovery:recoveryEvidence,replay};
  },async verifyReplay() {
    const g = current();
    if (g.status!=='delivered') throw Error('仅能核对已送达目标');
    const reopened = new DeliveryProtocol(db);
    const resumed = makeReceiver(root,reopened);
    try {
      const before = resumed.received.length;
      const result = await resumed.deliver(g.id);
      replay = {before,after:resumed.received.length,result};
      return replay;
    } finally { resumed.close(); reopened.close(); }
  },close() {receiver.close();protocol.close();}};
}
