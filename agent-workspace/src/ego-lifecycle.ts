import {DatabaseSync} from 'node:sqlite';
import type {EgoBinding} from './ego-task-registry.mjs';
import {EgoTaskRegistry} from './ego-task-registry.mjs';

export type EgoSpace={id:number;name:string;ownership:string};
export interface EgoCleanupPort {
  list():Promise<EgoSpace[]>;
  finish(space:EgoSpace):Promise<'finished'|'missing'|'protected'>;
}

// 任务缺失、执行已换代和暂时受阻都不是可清扫的终态证据。
export function egoTaskIsTerminal(binding:EgoBinding):boolean {
  const source=JSON.parse(binding.source_json);
  if(source.kind==='main')return binding.terminal_reason==='main_task_ended';
  if(!['goal','delegation'].includes(source.kind))return false;
  const db=new DatabaseSync(source.databasePath,{readOnly:true});
  try {
    let goalId=binding.task_id,runId=binding.run_id;
    if(source.kind==='goal') {
      const phase=runId.match(/^(.*):(coder|reviewer)$/);if(!phase)return false;
      runId=phase[1];
    }else {
      const row=db.prepare('SELECT * FROM delegations WHERE id=?').get(binding.task_id);
      if(!row||(row.run_id||row.id)!==runId||!row.goal_id)return false;
      goalId=String(row.goal_id);
    }
    const goal=db.prepare('SELECT status,active_run_id FROM delivery_goals WHERE id=?').get(goalId);
    return Boolean(goal&&goal.active_run_id===runId&&['accepted','delivered','cancelled','abandoned'].includes(String(goal.status)));
  }finally{db.close();}
}

/**
 * ego 空间的本地生命周期。
 *
 * 一次 listTaskSpaces() 同时服务两件事：
 * 1. 清扫已证明终态且 ownership=agent 的关联空间（原有行为）；
 * 2. 观察当前主会话活跃空间的 ownership 变化。只有 agentDelegatedToUser -> agent
 *    才登记接回事件；user 空间永不自动唤醒或接管。
 *
 * 接回观察默认每 30 秒一次，避免每个活跃 ego 任务每 10 秒启动一次 CLI；清理仍按
 * 10 秒 tick。观察结果只作为唤醒线索，不代表用户授权、页面操作成功或业务验收通过。
 */
export class EgoLifecycle {
  private busy=false;
  private stopped=false;
  private timer:ReturnType<typeof setInterval>|undefined;
  private errors=new Set<string>();
  private lastObservation=0;
  /** 返回持久 Relay 事件 id；返回 undefined 时保留待发状态，下一轮再试。 */
  onReturn?: (binding:EgoBinding,returnAt:string)=>string|undefined;
  constructor(readonly path:string,readonly port:EgoCleanupPort,readonly onError:(message:string)=>void,
    readonly terminal:(binding:EgoBinding)=>boolean=egoTaskIsTerminal,
    readonly observationIntervalMs=30_000,
    readonly sessionId?:()=>string|undefined) {}
  private isTerminal(binding:EgoBinding) {
    try{return this.terminal(binding);}catch{return false;}
  }
  /**
   * 只观察当前主会话、已绑定官方空间且仍活跃的登记。intent/needs_reconciliation、
   * 已结束、正在清扫或 worker 归属都不自动接回；跨主会话恢复不在本模块范围。
   */
  private isObservable(binding:EgoBinding):boolean {
    try {
      const source=JSON.parse(binding.source_json);
      const session=this.sessionId?.();
      return source.kind==='main'&&binding.state==='bound'&&Boolean(binding.space_id)&&Boolean(binding.space_name)&&
        !binding.terminal_reason&&binding.cleanup_state==='none'&&
        (!this.sessionId||Boolean(session)&&binding.owner_session_id===session);
    }catch{return false;}
  }
  private report(message:string) {
    if(this.errors.has(message))return;this.errors.add(message);this.onError(message);
  }
  private errorText(error:unknown) {return error instanceof Error?error.message:String(error);}
  async tick() {
    if(this.busy||this.stopped)return;this.busy=true;
    let registry:EgoTaskRegistry|undefined;
    try {
      registry=new EgoTaskRegistry(this.path);
      const all=registry.list();
      const cleanup=all.filter(row=>row.cleanup_state!=='done'&&row.space_name&&this.isTerminal(row));
      const observe:EgoBinding[]=this.onReturn&&Date.now()-this.lastObservation>=this.observationIntervalMs
        ? all.filter(row=>this.isObservable(row)):[];
      if(!cleanup.length&&!observe.length)return;
      const spaces=await this.port.list();
      if(observe.length)this.lastObservation=Date.now();
      const onReturn=this.onReturn;
      for(const binding of observe) {
        if(this.stopped||!onReturn)break;
        if(!binding.space_id)continue;
        const matches=spaces.filter(space=>String(space.id)===binding.space_id&&space.name===binding.space_name);
        if(matches.length!==1)continue;
        let observed:{previous:string|null;returnAt:string|null}|null;
        try {observed=registry.observeOwnership(binding.token,matches[0].ownership,new Date().toISOString());}
        catch(error){this.report(`ego 接回观察待核查：${this.errorText(error)}`);continue;}
        if(!observed?.returnAt)continue;
        try {
          const eventId=onReturn(binding,observed.returnAt);
          if(eventId)registry.markReturnRaised(binding.token,observed.returnAt,eventId);
        }catch(error){this.report(`ego 接回事件登记待核查：${this.errorText(error)}`);}
      }
      for(const binding of cleanup) {
        if(this.stopped)break;
        if(binding.space_id&&!spaces.some(space=>String(space.id)===binding.space_id)) {
          registry.observeAbsent(binding.token);continue;
        }
        // 无 ID 的遗留创建意图仅按已保存的唯一名字找回；重名保持未知。
        const matches=spaces.filter(space=>binding.space_id?String(space.id)===binding.space_id&&(!binding.space_name||space.name===binding.space_name):Boolean(binding.space_name)&&space.name===binding.space_name);
        if(matches.length!==1)continue;
        const space=matches[0];
        if(space.ownership!=='agent'||!this.isTerminal(binding))continue;
        // 崩溃留下的 intent/unknown 不重发 finish；即使远端仍在也交给人工对账。
        if(!registry.claimCleanup(binding.token))continue;
        try {
          const result=await this.port.finish(space);
          registry.cleanupResult(binding.token,result==='protected'?'none':'done',{spaceId:space.id,spaceName:space.name,result,finishConfirmed:result==='finished'});
        }catch(error) {
          registry.cleanupResult(binding.token,'unknown',{spaceId:space.id,spaceName:space.name,finishConfirmed:false});throw error;
        }
      }
    }catch(error) {
      this.report(`ego 空间清扫待核查：${this.errorText(error)}`);
    }finally {registry?.close();this.busy=false;}
  }
  start(){if(this.timer||this.stopped)return;this.timer=setInterval(()=>void this.tick(),10000);this.timer.unref();}
  stop(){this.stopped=true;if(this.timer)clearInterval(this.timer);}
}
