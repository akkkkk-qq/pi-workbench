import {createHash} from 'node:crypto';
import type {ExtensionAPI} from '@earendil-works/pi-coding-agent';
import {Type} from '@sinclair/typebox';
import type {FollowupStore} from './followups.ts';
import type {RelayEvent,RelayInbox,RelayOwner} from './relay-inbox.ts';
import type {DeliveryGoal} from './delivery-protocol.ts';

export interface ContinuationReceipt {actionId:string;targetGoalId:string;state:'submitted'|'unknown';evidence:string;}
interface ExecutionPort {
  describe(event:RelayEvent):unknown;resultReady(itemId:string,goal:DeliveryGoal):boolean;
  execute(event:RelayEvent,owner:RelayOwner):Promise<ContinuationReceipt>;
  recover(event:RelayEvent):ContinuationReceipt|undefined;sweep():void;
}

type Outcome = 'no_change' | 'decision' | 'changed' | 'failure' | 'deliverable';
interface Check {
  id: string; item_id: string; version: number; kind: string; source_key: string;
  consumed_check: number | null; relay_id: string | null; state: string;
  outcome: string | null; evidence: string | null; message: string | null;
  notice_state: string; notice_until: number; receipt: string | null;
}
const PREFIX='followup:';
const RESULT_STATES=new Set(['executed','accepted','delivered']);
const CHECK_TOOLS=new Set(['read','followup_list','followup_check_begin','followup_check_finish','followup_check_execute','followup_execution_status']);
/** 检查回合只开放读取与检查提交；不依靠提示词阻止模型启动执行或修改文件。 */
export function followupCheckToolAllowed(name:string):boolean {return CHECK_TOOLS.has(name);}

/** 持久化的一次性事件桥：计时器只发现事实，由既有 Relay 决定何时受理模型回合。 */
export class FollowupEvents {
  execution?:ExecutionPort;
  private timer?: NodeJS.Timeout;
  private stopping=false;
  private jobs=new Set<Promise<unknown>>();
  private active=new Set<string>();
  constructor(readonly store: FollowupStore,readonly inbox: RelayInbox,
    readonly send: (text:string)=>Promise<unknown>,readonly now:()=>number=Date.now,
    readonly log:(message:string,error?:unknown)=>void=()=>{},
    readonly verifyDeliverable?: (goalId:string)=>void) {
    store.db.exec(`CREATE TABLE IF NOT EXISTS followup_checks (
      id TEXT PRIMARY KEY,item_id TEXT NOT NULL,version INTEGER NOT NULL,kind TEXT NOT NULL,source_key TEXT NOT NULL,
      consumed_check INTEGER,relay_id TEXT,state TEXT NOT NULL DEFAULT 'pending',outcome TEXT,evidence TEXT,message TEXT,
      notice_state TEXT NOT NULL DEFAULT 'none',notice_until INTEGER NOT NULL DEFAULT 0,receipt TEXT);
      CREATE TABLE IF NOT EXISTS followup_result_cursors(item_id TEXT PRIMARY KEY,run_id TEXT NOT NULL);`);
  }
  private transaction<T>(fn:()=>T):T {
    this.store.db.exec('BEGIN IMMEDIATE');
    try {const result=fn();this.store.db.exec('COMMIT');return result;}
    catch(error){this.store.db.exec('ROLLBACK');throw error;}
  }
  itemId(event:RelayEvent):string|undefined {return event.subject.startsWith(PREFIX)?event.subject.slice(PREFIX.length):undefined;}
  get(id:string):Check|undefined {return this.store.db.prepare('SELECT * FROM followup_checks WHERE id=?').get(id) as unknown as Check|undefined;}
  forEvent(event:RelayEvent):Check|undefined {
    const row=this.store.db.prepare('SELECT * FROM followup_checks WHERE relay_id=?').get(event.id) as unknown as Check|undefined;
    return row&&row.item_id===this.itemId(event)&&event.revision===`v${row.version}`&&event.runId===row.source_key?row:undefined;
  }
  valid(event:RelayEvent):boolean {
    const row=this.forEvent(event);const item=row&&this.store.get(row.item_id);
    return !!row&&row.state==='pending'&&!!item&&item.state==='ready'&&item.version===row.version&&this.sourceValid(row);
  }
  private sourceValid(row:Check):boolean {
    if(row.kind!=='result')return true;
    try {const item=this.store.get(row.item_id);if(!item)return false;const goal=this.store.goals.getGoal(item.goalId);return goal.activeRunId===row.source_key&&this.execution?.resultReady(item.id,goal)!==false;}catch{return false;}
  }
  /** 首次接入时，既有完成结果只作基线，不当成新事件补发。 */
  private discover():void {
    this.transaction(()=>{
      for(const item of this.store.list()) {
        if(item.state!=='waiting')continue;
        let run='';try {const goal=this.store.goals.getGoal(item.goalId);if(goal.activeRunId&&RESULT_STATES.has(goal.status)&&this.execution?.resultReady(item.id,goal)!==false)run=goal.activeRunId;}catch{continue;}
        const cursor=this.store.db.prepare('SELECT run_id FROM followup_result_cursors WHERE item_id=?').get(item.id);
        if(!cursor)this.store.db.prepare('INSERT INTO followup_result_cursors(item_id,run_id) VALUES(?,?)').run(item.id,run);
        const result=!!cursor&&!!run&&String(cursor.run_id)!==run;
        const due=item.nextCheckMs!==null&&item.nextCheckMs<=this.now();
        if(!due&&!result)continue;
        const kind=result?'result':'time';const key=result?run:`at:${item.nextCheckMs}`;
        const version=item.version+1;const id=createHash('sha256').update(JSON.stringify([item.id,version,kind,key])).digest('hex');
        this.store.db.prepare('INSERT OR IGNORE INTO followup_checks(id,item_id,version,kind,source_key,consumed_check) VALUES(?,?,?,?,?,?)')
          .run(id,item.id,version,kind,key,due?item.nextCheckMs:null);
        this.store.db.prepare("UPDATE followup_items SET state='ready',version=?,updated_ms=?,last_evidence_json=? WHERE id=? AND version=? AND state='waiting'")
          .run(version,this.now(),JSON.stringify({at:this.now(),action:'check_ready',text:id}),item.id,item.version);
        if(result)this.store.db.prepare('UPDATE followup_result_cursors SET run_id=? WHERE item_id=?').run(run,item.id);
      }
    });
  }
  /** 创建时立即登记游标，避免两个扫描之间到达的结果被误当成旧基线。 */
  track(itemId:string):void {
    const item=this.store.get(itemId);if(!item)return;
    const goal=this.store.goals.getGoal(item.goalId);
    const run=goal.activeRunId&&RESULT_STATES.has(goal.status)?goal.activeRunId:'';
    this.store.db.prepare('INSERT OR IGNORE INTO followup_result_cursors(item_id,run_id) VALUES(?,?)').run(itemId,run);
  }
  private finalize(row:Check):void {
    this.transaction(()=>{
      const current=this.get(row.id);if(current?.state!=='resolved')return;
      const item=this.store.get(row.item_id);
      if(item?.state==='ready'&&item.version===row.version) {
        this.store.db.prepare("UPDATE followup_items SET state='waiting',next_check_ms=?,version=version+1,updated_ms=?,last_evidence_json=? WHERE id=? AND version=? AND state='ready'")
          .run(row.consumed_check===item.nextCheckMs?null:item.nextCheckMs,this.now(),JSON.stringify({at:this.now(),action:'checked',text:JSON.stringify({checkId:row.id,outcome:current.outcome,notice:current.notice_state})}),item.id,row.version);
      }
      this.store.db.prepare("UPDATE followup_checks SET state='done' WHERE id=? AND state='resolved'").run(row.id);
    });
  }
  tick():void {
    if(this.stopping)return;
    try {
      this.execution?.sweep();
      this.discover();
      const rows=this.store.db.prepare("SELECT * FROM followup_checks WHERE state IN ('pending','resolved')").all() as unknown as Check[];
      for(const row of rows) {
        if(this.active.has(row.id))continue;
        const event=row.relay_id?this.inbox.get(row.relay_id):undefined;
        const recovered=event&&row.state==='pending'?this.execution?.recover(event):undefined;
        if(recovered&&event){this.recordContinuation(row,event,recovered);continue;}
        if(row.state==='resolved') {
          if(row.relay_id&&row.outcome==='execution_unknown')this.inbox.needsAttention(row.relay_id,'接续提交结果未知，不自动重派');
          if(row.relay_id&&this.inbox.get(row.relay_id)?.state!=='needs_attention')this.inbox.expire(row.relay_id,'跟进检查已有持久化处置；恢复时不重复处理');
          this.finalize(row);continue;
        }
        const item=this.store.get(row.item_id);
        if(!item||item.version!==row.version||item.state!=='ready'||!this.sourceValid(row)) {
          this.store.db.prepare("UPDATE followup_checks SET state='stale' WHERE id=? AND state='pending'").run(row.id);
          if(row.relay_id)this.inbox.expire(row.relay_id,'事项暂停、关闭或要求版本变化');
          if(item?.state==='ready'&&!this.sourceValid(row)) {
            this.store.db.prepare("UPDATE followup_items SET state='waiting',version=version+1,updated_ms=? WHERE id=? AND version=? AND state='ready'").run(this.now(),item.id,item.version);
          }else if(item?.state==='ready'&&item.version!==row.version) {
            const id=createHash('sha256').update(JSON.stringify([item.id,item.version,row.kind,row.source_key])).digest('hex');
            this.store.db.prepare('INSERT OR IGNORE INTO followup_checks(id,item_id,version,kind,source_key,consumed_check) VALUES(?,?,?,?,?,?)')
              .run(id,item.id,item.version,row.kind,row.source_key,row.consumed_check);
          }
          continue;
        }
        if(['sent','suppressed','unknown'].includes(row.notice_state)) {
          this.store.db.prepare("UPDATE followup_checks SET state='resolved' WHERE id=? AND state='pending'").run(row.id);
          continue;
        }
        if(row.notice_state==='sending'&&row.notice_until<=this.now()) {
          this.store.db.prepare("UPDATE followup_checks SET notice_state='unknown',state='resolved' WHERE id=? AND notice_state='sending'").run(row.id);
          if(row.relay_id)this.inbox.needsAttention(row.relay_id,'通知发送后未取得确定回执，禁止自动重发');
          continue;
        }
        // 先保存检查行，再幂等入队；两步之间崩溃可重放入队，不重复创建事件。
        const relayId=this.inbox.enqueue({kind:'result',subject:PREFIX+row.item_id,runId:row.source_key,revision:`v${row.version}`});
        this.store.db.prepare('UPDATE followup_checks SET relay_id=? WHERE id=?').run(relayId,row.id);
      }
    }catch(error){try{this.log('followup checks: discovery failed',error);}catch{}}
  }
  start():void {if(this.timer)return;this.stopping=false;this.tick();this.timer=setInterval(()=>this.tick(),10000);this.timer.unref();}
  async stop():Promise<void> {this.stopping=true;if(this.timer)clearInterval(this.timer);this.timer=undefined;await Promise.allSettled([...this.jobs]);}
  render(event:RelayEvent):string {
    const row=this.forEvent(event);if(!row)throw Error('跟进事件不存在');
    return `[持续跟进检查] event_id=${event.id}\n`+
      '直接调用 followup_check_begin，不输出开场白或逐步播报。它读取事项与协议证据，并在已保存授权满足时直接提交一次接续、结束回合；事件不增加执行授权。'+
      '先读取 execution 授权信息；仅当 eligible=true 且用户预先保存的条件满足时调用 followup_check_execute，不能临时改目标或重派。没有有效授权时只检查与必要通知，不自设下次检查。无变化时用 no_change 保存证据并静默结束；'+
      '需要用户决定、实质变化、持续故障或结果可交付时，调用 followup_check_finish 保存事实与必要通知。'+
      '时间已到且用户明确要求届时提醒或等待其确认时，使用 decision 发送一次实际时间与待确认内容；不要把明确委托的到点提醒误判为无变化。'+
      '不要用普通助手回复发送后台进度；只有工具取得投递回执才算通知成功。';
  }
  async continue(eventId:string,owner:RelayOwner):Promise<ContinuationReceipt> {
    if(this.stopping||!this.execution)throw Error('跟进执行接续未启用');
    this.inbox.assertOwner(eventId,owner);const event=this.inbox.get(eventId);
    if(!event||!this.valid(event))throw Error('跟进事件已失效');
    const row=this.forEvent(event)!;if(this.active.has(row.id))throw Error('该事件正在处理');
    this.active.add(row.id);
    const job=(async()=>{const receipt=await this.execution!.execute(event,owner);this.recordContinuation(row,event,receipt,owner);return receipt;})();
    this.jobs.add(job);try{return await job;}finally{this.active.delete(row.id);this.jobs.delete(job);}
  }
  private recordContinuation(row:Check,event:RelayEvent,receipt:ContinuationReceipt,owner?:RelayOwner):void {
    this.store.db.prepare("UPDATE followup_checks SET state='resolved',outcome=?,evidence=?,notice_state='suppressed' WHERE id=? AND state='pending'")
      .run(receipt.state==='unknown'?'execution_unknown':'continued',JSON.stringify(receipt),row.id);
    if(receipt.state==='unknown')this.inbox.needsAttention(event.id,'接续提交未知，保留账本，不自动重派');
    else if(owner&&this.validResolved(row))this.inbox.complete(event.id,{kind:'verified',evidence:JSON.stringify(receipt),summary:'接续首次提交已取得回执；不代表任务完成'},owner);
    else this.inbox.expire(event.id,'接续已有持久提交记录，恢复时不重复执行');
    this.finalize(this.get(row.id)!);
  }
  async resolve(event:RelayEvent,owner:RelayOwner,input:{outcome:Outcome;evidence:string;message?:string}):Promise<Check> {
    if(this.stopping)throw Error('跟进检查正在关闭');
    if(!input.evidence.trim())throw Error('检查必须提供事实证据');
    if(input.outcome!=='no_change'&&!input.message?.trim())throw Error('必要通知必须提供给用户的消息');
    this.inbox.assertOwner(event.id,owner);
    if(!this.valid(event))throw Error('跟进事项状态或版本已变化');
    if(input.outcome==='no_change'&&(this.execution?.describe(event) as {eligible?:boolean}|undefined)?.eligible)throw Error('本事件已有符合条件的一次性执行授权，不能按无变化静默丢弃；请提交接续或记录需要用户决策的具体原因');
    const row=this.forEvent(event)!;
    if(input.outcome==='deliverable') {
      const item=this.store.get(row.item_id)!;const goal=this.store.goals.getGoal(item.goalId);
      if(!['accepted','delivered'].includes(goal.status)||!this.verifyDeliverable)throw Error('目标尚未通过交付协议或缺少产物核对入口，不能通知结果可交付');
      this.verifyDeliverable(item.goalId);
    }
    if(this.active.has(row.id))throw Error('同一跟进检查正在处理');
    this.active.add(row.id);
    const job=this.finish(row,event,owner,input);
    this.jobs.add(job);
    try{return await job;}finally{this.active.delete(row.id);this.jobs.delete(job);}
  }
  private async finish(row:Check,event:RelayEvent,owner:RelayOwner,input:{outcome:Outcome;evidence:string;message?:string}):Promise<Check> {
    const send=this.transaction(()=>{
      if(!this.valid(event))throw Error('跟进事项已变化，不能提交处置');
      const current=this.get(row.id)!;
      if(current.notice_state!=='none')throw Error('本次检查已登记处置，不重复发送');
      const item=this.store.get(row.item_id)!;
      const notify=input.outcome!=='no_change'&&item.notify==='notify';
      this.store.db.prepare('UPDATE followup_checks SET outcome=?,evidence=?,message=?,notice_state=?,notice_until=? WHERE id=?')
        .run(input.outcome,input.evidence,input.message??null,notify?'sending':'suppressed',this.now()+60000,row.id);
      return notify;
    });
    if(send) {
      let timer:NodeJS.Timeout|undefined;
      try {
        const receipt=await Promise.race([this.send(input.message!),new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(Error('通知回执超时')),20000);})]);
        const ids=(receipt as {messageIds?:unknown}|null)?.messageIds;
        if(!Array.isArray(ids)||!ids.length||!ids.every(id=>Number.isSafeInteger(id)&&id>0))throw Error('通知缺少可靠的消息回执');
        this.store.db.prepare("UPDATE followup_checks SET notice_state='sent',receipt=? WHERE id=? AND notice_state='sending'").run(JSON.stringify(receipt),row.id);
      }catch{
        this.store.db.prepare("UPDATE followup_checks SET notice_state='unknown' WHERE id=? AND notice_state='sending'").run(row.id);
      }finally{if(timer)clearTimeout(timer);}
    }
    this.store.db.prepare("UPDATE followup_checks SET state='resolved' WHERE id=? AND state='pending'").run(row.id);
    const current=this.get(row.id)!;
    if(current.notice_state==='unknown')this.inbox.needsAttention(event.id,'通知回执未知，禁止自动重发');
    else if(this.validResolved(row)) {
      this.inbox.complete(event.id,{kind:input.outcome==='decision'?'question':'verified',evidence:JSON.stringify({checkId:row.id,evidence:input.evidence,notice:current.notice_state,receipt:current.receipt}),summary:input.outcome},owner);
    }else this.inbox.expire(event.id,'处理期间事项已更新，保存原通知结果，不改变最新事项');
    this.finalize(current);return this.get(row.id)!;
  }
  private validResolved(row:Check):boolean {const item=this.store.get(row.item_id);return !!item&&item.state==='ready'&&item.version===row.version&&this.sourceValid(row);}
}

export function registerFollowupCheckTools(pi:ExtensionAPI,checks:FollowupEvents,owner:(eventId:string)=>RelayOwner):void {
  const admit=(eventId:string)=>{const o=owner(eventId);checks.inbox.assertOwner(eventId,o);const e=checks.inbox.get(eventId);if(!e||!checks.valid(e))throw Error('不是当前可信跟进检查');return {event:e,owner:o};};
  pi.registerTool({name:'followup_check_begin',label:'核对跟进条件并接续已授权任务',description:'仅在可信后台跟进事件中核对事项、委托边界与协议证据。已保存授权满足时直接提交一次接续并结束回合，免去再次模型决策；不创建授权。无授权时只返回检查线索。不要逐步播报。',
    parameters:Type.Object({event_id:Type.String()}),async execute(_id,p){
      const {event,owner:o}=admit(p.event_id);const row=checks.forEvent(event)!;const item=checks.store.get(row.item_id)!;
      const timing={dueAt:row.consumed_check,discoveredAt:event.createdAt,beginAt:checks.now(),discoveryDelayMs:row.consumed_check===null?null:event.createdAt-row.consumed_check,discoveryToBeginMs:checks.now()-event.createdAt};
      const execution=checks.execution?.describe(event)??{eligible:false};
      if((execution as {eligible:boolean}).eligible){const result=await checks.continue(event.id,o);return {content:[{type:'text',text:JSON.stringify({result,timing})}],details:{item,result:result as ContinuationReceipt|null,timing},terminate:true};}
      const goal=checks.store.goals.getGoal(item.goalId);
      return {content:[{type:'text',text:JSON.stringify({item,goal,trigger:row.kind,source:row.source_key,execution,timing,policy:'无有效结构化授权仅核对和通知；不重派，不自设循环'})}],details:{item,result:null as ContinuationReceipt|null,timing}};
    }});
  pi.registerTool({name:'followup_check_finish',label:'完成一次跟进检查',description:'提交实际检查事实。无变化用 no_change 静默保存；decision/changed/failure/deliverable 仅发送必要通知。工具保存发送回执，未知不重发。一次性时间被消费，不自动设置下次检查。',
    parameters:Type.Object({event_id:Type.String(),outcome:Type.Union([Type.Literal('no_change'),Type.Literal('decision'),Type.Literal('changed'),Type.Literal('failure'),Type.Literal('deliverable')]),evidence:Type.String({minLength:1}),message:Type.Optional(Type.String({minLength:1}))}),
    async execute(_id,p){const {event,owner:o}=admit(p.event_id);const result=await checks.resolve(event,o,p);return {content:[{type:'text',text:JSON.stringify(result)}],details:{result},terminate:true};}});
}
