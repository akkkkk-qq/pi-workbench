import {createHash,randomUUID} from 'node:crypto';
import {canonicalPath} from './fs-paths.mjs';
import {statSync} from 'node:fs';
import {homedir} from 'node:os';
import {isAbsolute,parse,relative,resolve} from 'node:path';
import {Type} from '@sinclair/typebox';
import type {ExtensionAPI,ExtensionContext} from '@earendil-works/pi-coding-agent';
import type {DeliveryGoal} from './delivery-protocol.ts';
import type {FollowupEvents,ContinuationReceipt} from './followup-events.ts';
import type {RelayEvent,RelayOwner} from './relay-inbox.ts';

interface Grant {
  id:string;item_id:string;authority_version:number;original_version:number;condition:string;
  condition_key:string;target_goal_id:string;source_hash:string;target_hash:string;
  workspace:string;timeout_ms:number;authorization:string;state:string;
}
interface Action {
  id:string;check_id:string;grant_id:string;target_goal_id:string;state:string;
  until_ms:number;receipt:string|null;late_receipt:string|null;observed_run:string|null;
}
export interface ExecutionAdapter {
  preflight(goalId:string):void;
  launch(goalId:string,workspace:string,timeoutMs:number):Promise<{goalId:string;runId:string;status:string}>;
  verifySource(goalId:string):void;
  requirements?(goalId:string):unknown;
}
function fingerprint(goal:DeliveryGoal):string {
  return createHash('sha256').update(JSON.stringify({id:goal.id,title:goal.title,instruction:goal.instruction,
    acceptance:goal.acceptance,reviewPolicy:goal.reviewPolicy,maxReworks:goal.maxReworks,deliveryFileName:goal.deliveryFileName})).digest('hex');
}
function text(value:string):string {if(!value?.trim())throw Error('授权依据不能为空');return value.trim();}
/** 核对前台用户原文，避免把助手、记忆或后台事件里的措辞当成新的执行授权。 */
export function assertAuthorizationQuote(userText:string,quote:string):void {
  if(quote.trim().length<8||!userText.includes(quote)||/不要执行|不要自动|禁止|未授权|\bdo not\b|\bdon't\b|\bnever\b/i.test(quote))throw Error('需要引用当前用户消息中明确允许执行的完整原文，不能引用助手或后台内容');
}

/** 只负责一次性授权与首次提交账本；实际执行、验收、恢复和投递继续由现有交付协议负责。 */
export class FollowupExecution {
  private active=new Set<string>();
  private admissions=new Set<string>();
  private closing=false;
  private jobs=new Set<Promise<unknown>>();
  constructor(readonly checks:FollowupEvents,readonly adapter:ExecutionAdapter,
    readonly options:{now?:()=>number;submitTimeoutMs?:number;forbiddenDirectory?:string}={}) {
    checks.store.db.exec(`CREATE TABLE IF NOT EXISTS followup_registration_requests(id TEXT PRIMARY KEY,payload TEXT NOT NULL,item_id TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS followup_execution_grants (
      id TEXT PRIMARY KEY,item_id TEXT NOT NULL,authority_version INTEGER NOT NULL,original_version INTEGER NOT NULL,
      condition TEXT NOT NULL,condition_key TEXT NOT NULL,target_goal_id TEXT NOT NULL,source_hash TEXT NOT NULL,target_hash TEXT NOT NULL,
      workspace TEXT NOT NULL,timeout_ms INTEGER NOT NULL,authorization TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'active');
      CREATE TABLE IF NOT EXISTS followup_execution_actions (
        id TEXT PRIMARY KEY,check_id TEXT NOT NULL UNIQUE,grant_id TEXT NOT NULL,target_goal_id TEXT NOT NULL UNIQUE,
        state TEXT NOT NULL,until_ms INTEGER NOT NULL,receipt TEXT,late_receipt TEXT,observed_run TEXT);`);
  }
  private now():number {return this.options.now?.()??Date.now();}
  private fingerprint(goal:DeliveryGoal):string {return createHash('sha256').update(JSON.stringify([fingerprint(goal),this.adapter.requirements?.(goal.id)??null])).digest('hex');}
  private transaction<T>(fn:()=>T):T {
    const db=this.checks.store.db,name='followup_'+randomUUID().replaceAll('-','');db.exec(`SAVEPOINT ${name}`);
    try{const r=fn();db.exec(`RELEASE ${name}`);return r;}catch(e){try{db.exec(`ROLLBACK TO ${name}; RELEASE ${name}`);}catch{}throw e;}
  }
  /** 一次登记事项与授权；任何校验失败全部回滚，检查器看不到尚未授权的中间态。 */
  schedule(input:{requestId:string;receivedAt:number;targetGoalId:string;summary:string;scope:string;timezone:string;
    delaySeconds?:number;nextCheckAt?:string;workspace:string;timeoutSeconds?:number;authorization:string;existingItemId?:string;expectedVersion?:number}) {
    if(!input.requestId||!Number.isFinite(input.receivedAt)||input.receivedAt>this.now())throw Error('缺少可信用户消息时间');
    if((input.delaySeconds===undefined)===(input.nextCheckAt===undefined))throw Error('相对秒数与绝对时间必须且只能指定一种');
    if(input.delaySeconds!==undefined&&(!Number.isInteger(input.delaySeconds)||input.delaySeconds<=0))throw Error('相对秒数必须是正整数');
    const nextCheckAt=input.delaySeconds===undefined?input.nextCheckAt!:new Date(input.receivedAt+input.delaySeconds*1000).toISOString();
    const payload=JSON.stringify({...input,nextCheckAt});
    const key=createHash('sha256').update(input.requestId+'\0'+input.targetGoalId).digest('hex');
    return this.transaction(()=>{
      const db=this.checks.store.db;
      const previous=db.prepare('SELECT * FROM followup_registration_requests WHERE id=?').get(key);
      if(previous){
        if(previous.payload!==payload)throw Error('本轮同一目标的登记参数已变化，不能把重试变成新授权');
        const item=this.checks.store.get(String(previous.item_id))!;
        return {item,authorization:this.status(item.id),replayed:true};
      }
      if(!Number.isFinite(Date.parse(nextCheckAt))||Date.parse(nextCheckAt)<=this.now())throw Error('授权时间已过期；未登记事项或授权，不自动顺延，请用户指定新的时间');
      const existing=input.existingItemId?this.checks.store.get(input.existingItemId):undefined;
      if(input.existingItemId&&(!existing||existing.version!==input.expectedVersion||existing.goalId!==input.targetGoalId||existing.state!=='waiting'||existing.nextCheckMs!==Date.parse(nextCheckAt)))throw Error('原事项版本、目标或时间已变化，请核对后使用合并登记入口');
      const item=existing??this.checks.store.create({goalId:input.targetGoalId,summary:input.summary,scope:input.scope,timezone:input.timezone,nextCheckAt,
        waitCondition:'用户授权的单次时间条件：'+nextCheckAt,notify:'notify'});
      this.authorize({itemId:item.id,expectedVersion:item.version,condition:'time',targetGoalId:input.targetGoalId,
        workspace:input.workspace,timeoutSeconds:input.timeoutSeconds,authorization:input.authorization});
      if(Date.parse(nextCheckAt)<=this.now())throw Error('授权时间已过期；整个登记已撤销，不自动顺延');
      this.checks.track(item.id);
      db.prepare('INSERT INTO followup_registration_requests(id,payload,item_id) VALUES(?,?,?)').run(key,payload,item.id);
      return {item:this.checks.store.get(item.id)!,authorization:this.status(item.id),replayed:false};
    });
  }
  private workspace(value:string):string {
    if(!isAbsolute(value))throw Error('执行目录必须是已存在的项目绝对路径');
    const path=canonicalPath(resolve(value));if(!statSync(path).isDirectory()||path===parse(path).root||path.toLowerCase()===canonicalPath(homedir()).toLowerCase())throw Error('不能把磁盘根目录或用户目录作为执行项目');
    if(this.options.forbiddenDirectory) {
      const rel=relative(canonicalPath(this.options.forbiddenDirectory),path);
      if(!rel||(!rel.startsWith('..')&&!isAbsolute(rel)))throw Error('不能在主 Pi 数据目录中执行项目');
    }
    return path;
  }
  grant(itemId:string):Grant|undefined {
    return this.checks.store.db.prepare('SELECT * FROM followup_execution_grants WHERE item_id=? ORDER BY authority_version DESC LIMIT 1').get(itemId) as unknown as Grant|undefined;
  }
  action(goalId:string):Action|undefined {
    return this.checks.store.db.prepare('SELECT * FROM followup_execution_actions WHERE target_goal_id=?').get(goalId) as unknown as Action|undefined;
  }
  private fresh(grant:Grant):boolean {return grant.state==='active'&&this.checks.store.authorityVersion(grant.item_id)===grant.authority_version;}
  authorize(input:{itemId:string;expectedVersion:number;condition:'time'|'result';targetGoalId:string;workspace:string;timeoutSeconds?:number;authorization:string}):Grant {
    const authorization=text(input.authorization);const workspace=this.workspace(input.workspace);const timeout=(input.timeoutSeconds??900)*1000;
    if(!Number.isInteger(input.expectedVersion)||input.expectedVersion<1||!Number.isInteger(timeout)||timeout<60000||timeout>1800000)throw Error('版本或执行超时无效');
    if(!['time','result'].includes(input.condition))throw Error('仅支持一次性时间或关联任务的已验收结果条件');
    return this.transaction(()=>{
      const store=this.checks.store,item=store.get(input.itemId);if(!item||item.state!=='waiting')throw Error('先把事项设为等待，再登记执行授权');
      const target=store.goals.getGoal(input.targetGoalId),source=store.goals.getGoal(item.goalId);
      if(['cancelled','cancelling','abandoned'].includes(source.status))throw Error('来源目标已取消或正在取消，不能登记自动接续');
      const prior=this.grant(item.id);
      const same=prior&&this.fresh(prior)&&prior.condition===input.condition&&prior.target_goal_id===input.targetGoalId&&prior.workspace===workspace&&prior.timeout_ms===timeout&&prior.authorization===authorization&&prior.target_hash===this.fingerprint(target)&&prior.source_hash===this.fingerprint(source)&&target.status==='planning'&&!target.activeRunId;
      if(same&&[prior.original_version, item.version].includes(input.expectedVersion))return prior;
      if(item.version!==input.expectedVersion)throw Error('事项版本已变化，重新读取后核对授权');
      if(input.condition==='time'&&(item.nextCheckMs===null||item.nextCheckMs<=this.now()))throw Error('先设置未来的一次性检查时间');
      if(target.status!=='planning'||target.activeRunId)throw Error('执行目标必须是尚未启动的新 planning 目标');
      if(input.condition==='result'&&item.goalId===target.id)throw Error('结果接续目标必须与来源目标不同');
      if(this.action(target.id))throw Error('该目标已有提交账本，不能登记新的启动授权');
      this.adapter.preflight(target.id);
      const epoch=store.invalidateAuthority(item.id);
      store.db.prepare("UPDATE followup_execution_grants SET state='revoked' WHERE item_id=? AND state='active'").run(item.id);
      const id=randomUUID();store.db.prepare('INSERT INTO followup_execution_grants(id,item_id,authority_version,original_version,condition,condition_key,target_goal_id,source_hash,target_hash,workspace,timeout_ms,authorization) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(id,item.id,epoch,item.version,input.condition,input.condition==='time'?`at:${item.nextCheckMs}`:'accepted-result',target.id,this.fingerprint(source),this.fingerprint(target),workspace,timeout,authorization);
      store.db.prepare('UPDATE followup_items SET version=version+1,updated_ms=?,last_evidence_json=? WHERE id=? AND version=?')
        .run(this.now(),JSON.stringify({at:this.now(),action:'execution_authorized',text:id}),item.id,item.version);
      // 授权前尚未验收的当前 run 可以在验收后触发；已验收历史结果仍只作基线。
      if(input.condition==='result')store.db.prepare('INSERT INTO followup_result_cursors(item_id,run_id) VALUES(?,?) ON CONFLICT(item_id) DO UPDATE SET run_id=excluded.run_id')
        .run(item.id,['accepted','delivered'].includes(source.status)?source.activeRunId??'':'');
      return this.grant(item.id)!;
    });
  }
  revoke(itemId:string,expectedVersion:number):unknown {
    return this.transaction(()=>{
      const store=this.checks.store,item=store.get(itemId);if(!item||item.version!==expectedVersion)throw Error('事项版本已变化');
      const grant=this.grant(itemId);if(!grant||grant.state==='revoked')return this.status(itemId);
      store.db.prepare("UPDATE followup_execution_grants SET state='revoked' WHERE id=?").run(grant.id);store.invalidateAuthority(itemId);
      store.db.prepare('UPDATE followup_items SET version=version+1,updated_ms=?,last_evidence_json=? WHERE id=?').run(this.now(),JSON.stringify({at:this.now(),action:'execution_revoked',text:grant.id}),itemId);
      return this.status(itemId);
    });
  }
  status(itemId:string):unknown {
    this.sweep();const grant=this.grant(itemId);if(!grant)return {grant:null};
    return {grant,effective:this.fresh(grant),action:this.action(grant.target_goal_id)??null,
      target:this.checks.store.goals.getGoal(grant.target_goal_id),note:'提交不是执行完成或验收通过；未知不得重派。撤销授权不取消已提交的 run。'};
  }
  resultReady(itemId:string,goal:DeliveryGoal):boolean {
    const grant=this.grant(itemId);
    // 一次时间授权只订阅时间，不在提交后再次订阅同一目标的结果。
    if(grant?.condition==='time')return false;
    return !grant||!this.fresh(grant)||['accepted','delivered'].includes(goal.status);
  }
  private eligible(event:RelayEvent):Grant {
    const row=this.checks.forEvent(event),store=this.checks.store;if(!row||!this.checks.valid(event))throw Error('跟进检查已失效');
    const grant=this.grant(row.item_id);if(!grant||!this.fresh(grant)||grant.condition!==row.kind)throw Error('没有匹配本次事件的有效执行授权');
    const item=store.get(row.item_id)!;const source=store.goals.getGoal(item.goalId),target=store.goals.getGoal(grant.target_goal_id);
    if(['cancelled','cancelling','abandoned'].includes(source.status))throw Error('来源目标已取消，旧授权不能启动接续');
    if(this.fingerprint(source)!==grant.source_hash||this.fingerprint(target)!==grant.target_hash)throw Error('来源或执行目标要求已变化，旧授权失效');
    if(grant.condition==='time'&&grant.condition_key!==row.source_key)throw Error('检查时间与授权条件不符');
    if(grant.condition==='result') {
      if(!['accepted','delivered'].includes(source.status)||source.activeRunId!==row.source_key)throw Error('来源结果尚未通过验收或 run 已替换');
      this.adapter.verifySource(source.id);
    }
    if(target.status!=='planning'||target.activeRunId)throw Error('目标已启动或状态变化，禁止再提交');
    if(this.workspace(grant.workspace)!==grant.workspace)throw Error('项目目录引用已变化');
    this.adapter.preflight(target.id);return grant;
  }
  describe(event:RelayEvent):unknown {
    try {return {eligible:true,grant:this.eligible(event)};}catch(error){return {eligible:false,reason:error instanceof Error?error.message:'授权不可用'};}
  }
  /** 此门禁也用于现有调度器/按钮/恢复入口，防止绕开未知提交的账本再次启动。 */
  assertStartAllowed(goalId:string):void {
    if(this.admissions.delete(goalId)) {
      const action=this.action(goalId);const grant=action&&this.checks.store.db.prepare('SELECT * FROM followup_execution_grants WHERE id=?').get(action.grant_id) as unknown as Grant|undefined;
      if(!grant||grant.state!=='used'||this.checks.store.authorityVersion(grant.item_id)!==grant.authority_version)throw Error('提交前授权已变化');
      const source=this.checks.store.goals.getGoal(this.checks.store.get(grant.item_id)!.goalId),target=this.checks.store.goals.getGoal(goalId);
      if(['cancelled','cancelling','abandoned'].includes(source.status)||this.fingerprint(source)!==grant.source_hash||this.fingerprint(target)!==grant.target_hash)throw Error('取得执行租约后要求已变化，不能按旧授权启动');
      if(grant.condition==='result')this.adapter.verifySource(source.id);
      return;
    }
    if(this.action(goalId))throw Error('该目标已有跟进提交账本，不能重派；请按当前 run 核对收据');
    const rows=this.checks.store.db.prepare("SELECT * FROM followup_execution_grants WHERE target_goal_id=? AND state='active'").all(goalId) as unknown as Grant[];
    if(rows.some(g=>this.fresh(g)))throw Error('目标等待跟进条件，先显式撤销授权才能手动启动');
  }
  sweep():void {
    const rows=this.checks.store.db.prepare("SELECT * FROM followup_execution_actions WHERE state='submitting' AND until_ms<=?").all(this.now()) as unknown as Action[];
    for(const row of rows)if(!this.active.has(row.target_goal_id))this.checks.store.db.prepare("UPDATE followup_execution_actions SET state='unknown' WHERE id=? AND state='submitting'").run(row.id);
  }
  recover(event:RelayEvent):ContinuationReceipt|undefined {
    this.sweep();const check=this.checks.forEvent(event);if(!check)return;
    const action=this.checks.store.db.prepare('SELECT * FROM followup_execution_actions WHERE check_id=?').get(check.id) as unknown as Action|undefined;
    return action&&action.state!=='submitting'?this.proof(action):undefined;
  }
  private proof(action:Action):ContinuationReceipt {
    return {actionId:action.id,targetGoalId:action.target_goal_id,state:action.state==='submitted'?'submitted':'unknown',
      evidence:JSON.stringify({receipt:action.receipt?JSON.parse(action.receipt):null,observedRun:action.observed_run,lateReceipt:action.late_receipt?JSON.parse(action.late_receipt):null})};
  }
  async execute(event:RelayEvent,owner:RelayOwner):Promise<ContinuationReceipt> {
    if(this.closing)throw Error('执行授权入口正在关闭');
    this.checks.inbox.assertOwner(event.id,owner);
    const admitted=this.transaction(()=>{
      const grant=this.eligible(event),check=this.checks.forEvent(event)!;
      const existing=this.checks.store.db.prepare('SELECT * FROM followup_execution_actions WHERE check_id=? OR target_goal_id=?').get(check.id,grant.target_goal_id) as unknown as Action|undefined;
      if(existing)throw Error('事件或目标已登记提交，不重复启动');
      const id=randomUUID();const timeout=this.options.submitTimeoutMs??30000;
      this.checks.store.db.prepare("INSERT INTO followup_execution_actions(id,check_id,grant_id,target_goal_id,state,until_ms) VALUES(?,?,?,?,'submitting',?)").run(id,check.id,grant.id,grant.target_goal_id,this.now()+timeout);
      this.checks.store.db.prepare("UPDATE followup_execution_grants SET state='used' WHERE id=? AND state='active'").run(grant.id);
      return {id,grant,timeout};
    });
    this.active.add(admitted.grant.target_goal_id);
    this.admissions.add(admitted.grant.target_goal_id);
    const job=this.submit(admitted);this.jobs.add(job);
    try{return await job;}finally{this.active.delete(admitted.grant.target_goal_id);this.admissions.delete(admitted.grant.target_goal_id);this.jobs.delete(job);}
  }
  private async submit(input:{id:string;grant:Grant;timeout:number}):Promise<ContinuationReceipt> {
    const {id,grant}=input;let timer:NodeJS.Timeout|undefined;let timedOut=false;
    try {
      const work=this.adapter.launch(grant.target_goal_id,grant.workspace,grant.timeout_ms);
      // 迟到的真实回执只保存事实；不重新提交，不用它直接宣布业务完成。
      void work.then(receipt=>{if(timedOut)try{this.checks.store.db.prepare('UPDATE followup_execution_actions SET late_receipt=? WHERE id=?').run(JSON.stringify(receipt),id);}catch{}},()=>{});
      const receipt=await Promise.race([work,new Promise<never>((_,reject)=>{timer=setTimeout(()=>{timedOut=true;reject(Error('提交回执未知'));},input.timeout);})]);
      if(receipt.goalId!==grant.target_goal_id||!receipt.runId||receipt.status==='planning')throw Error('提交回执不匹配');
      const current=this.checks.store.goals.getGoal(grant.target_goal_id);
      if(current.activeRunId!==receipt.runId)throw Error('返回 run 与当前目标不一致');
      this.checks.store.db.prepare("UPDATE followup_execution_actions SET state='submitted',receipt=?,observed_run=? WHERE id=? AND state='submitting'").run(JSON.stringify(receipt),receipt.runId,id);
    }catch{
      let run:string|null=null;try{run=this.checks.store.goals.getGoal(grant.target_goal_id).activeRunId;}catch{}
      this.checks.store.db.prepare("UPDATE followup_execution_actions SET state='unknown',observed_run=? WHERE id=? AND state='submitting'").run(run,id);
    }finally{if(timer)clearTimeout(timer);}
    return this.proof(this.action(grant.target_goal_id)!);
  }
  async stop():Promise<void> {this.closing=true;await Promise.allSettled([...this.jobs]);}
}

export function registerFollowupExecutionTools(pi:ExtensionAPI,execution:FollowupExecution,options:{
  requireUser:(ctx:ExtensionContext,quote?:string)=>void;owner:(eventId:string)=>RelayOwner;
}):void {
  pi.registerTool({name:'followup_execution_schedule',label:'一次登记定时事项与执行授权',description:'用户已明确授权未来执行时优先使用：先建目标，然后本工具一次保存事项与授权，不要先调用 followup_create。相对时间传 delay_seconds，由程序按当前用户消息时间计算，禁止自行偏移。时间已过则整体拒绝，不顺延、不留下待检查事项；重试幂等。不启动执行。成功后简短确认一次，失败说明一次，不再新建提醒索要相同授权。',
    parameters:Type.Object({target_goal_id:Type.String(),summary:Type.String({minLength:1}),scope:Type.String({minLength:1}),timezone:Type.String(),
      delay_seconds:Type.Optional(Type.Integer({minimum:1})),next_check_at:Type.Optional(Type.String()),workspace:Type.String(),timeout_seconds:Type.Optional(Type.Integer({minimum:60,maximum:1800})),authorization_quote:Type.String({minLength:8})}),
    async execute(_id,p,_s,_u,ctx){
      options.requireUser(ctx,p.authorization_quote);
      const entry=ctx.sessionManager.getBranch().filter(e=>e.type==='message'&&e.message.role==='user').at(-1);
      if(!entry)throw Error('缺少当前用户消息');
      const result=execution.schedule({requestId:entry.id,receivedAt:Date.parse(entry.timestamp),targetGoalId:p.target_goal_id,summary:p.summary,scope:p.scope,timezone:p.timezone,
        delaySeconds:p.delay_seconds,nextCheckAt:p.next_check_at,workspace:p.workspace,timeoutSeconds:p.timeout_seconds,authorization:p.authorization_quote});
      return {content:[{type:'text',text:JSON.stringify({...result,note:'事项与授权已整体保存；以 item.nextCheckMs 为准。submitted 仍不代表验收或投递。'})}],details:{result}};
    }});
  pi.registerTool({name:'followup_execution_authorize',label:'授权一次跟进接续',description:'仅在用户明确授权自动执行时调用；引用本轮用户的授权原文。先登记新目标和未来条件，目标不得已启动。参数与要求变化会使授权失效。只授权一次首次提交，后续验收与投递仍走既有协议。',
    parameters:Type.Object({id:Type.String(),expected_version:Type.Integer({minimum:1}),condition:Type.Union([Type.Literal('time'),Type.Literal('result')]),target_goal_id:Type.String(),workspace:Type.String(),timeout_seconds:Type.Optional(Type.Integer({minimum:60,maximum:1800})),authorization_quote:Type.String({minLength:1})}),
    async execute(_id,p,_s,_u,ctx){
      options.requireUser(ctx,p.authorization_quote);
      if(p.condition==='time'){
        const entry=ctx.sessionManager.getBranch().filter(e=>e.type==='message'&&e.message.role==='user').at(-1);
        const item=execution.checks.store.get(p.id);
        if(!entry||!item||item.nextCheckMs===null)throw Error('缺少用户消息或定时事项，请使用 followup_execution_schedule');
        const result=execution.schedule({requestId:entry.id,receivedAt:Date.parse(entry.timestamp),targetGoalId:p.target_goal_id,
          summary:item.summary,scope:item.scope,timezone:item.timezone,nextCheckAt:new Date(item.nextCheckMs).toISOString(),
          workspace:p.workspace,timeoutSeconds:p.timeout_seconds,authorization:p.authorization_quote,existingItemId:item.id,expectedVersion:p.expected_version});
        return {content:[{type:'text',text:JSON.stringify(result)}],details:{result}};
      }
      const grant=execution.authorize({itemId:p.id,expectedVersion:p.expected_version,condition:p.condition,targetGoalId:p.target_goal_id,workspace:p.workspace,timeoutSeconds:p.timeout_seconds,authorization:p.authorization_quote});return {content:[{type:'text',text:JSON.stringify(grant)}],details:{grant}};}});
  pi.registerTool({name:'followup_execution_revoke',label:'撤销未提交接续授权',description:'撤销后不再开始新的提交；已开始的提交或 run 不会因此取消，需按任务协议另行处理。',parameters:Type.Object({id:Type.String(),expected_version:Type.Integer({minimum:1})}),
    async execute(_id,p,_s,_u,ctx){options.requireUser(ctx);const status=execution.revoke(p.id,p.expected_version);return {content:[{type:'text',text:JSON.stringify(status)}],details:{status}};}});
  pi.registerTool({name:'followup_execution_status',label:'查询接续授权与提交账本',description:'查询授权是否仍有效、目标与 run、提交未知和迟到回执。只读观察，不重派。',parameters:Type.Object({id:Type.String()}),async execute(_id,p){const status=execution.status(p.id);return {content:[{type:'text',text:JSON.stringify(status)}],details:{status}};}});
  pi.registerTool({name:'followup_check_execute',label:'执行已授权的一次接续',description:'仅在可信跟进事件中执行预先保存的结构化授权；不能临时修改目标、项目或要求。提交未知不重试；返回提交记录，不是验收或交付成功。',parameters:Type.Object({event_id:Type.String()}),
    async execute(_id,p){const result=await execution.checks.continue(p.event_id,options.owner(p.event_id));return {content:[{type:'text',text:JSON.stringify(result)}],details:{result},terminate:true};}});
}
