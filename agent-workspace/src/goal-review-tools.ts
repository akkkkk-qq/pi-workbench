import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { Type } from '@sinclair/typebox';
import { ExecutionCapacityWait, type DeliveryProtocol } from './delivery-protocol.ts';
import type { RelayInbox, RelayOwner } from './relay-inbox.ts';
import type { GoalReviewRelay } from './goal-review-relay.ts';
import type { GoalReview } from './goal-review.ts';
import type {RelayEvent} from './relay-inbox.ts';
import {mkdirSync} from 'node:fs';
import {dirname,join} from 'node:path';

export function registerGoalReviewTools(pi: ExtensionAPI, options: {
  protocol: DeliveryProtocol; inbox: RelayInbox; relay: GoalReviewRelay; stateRoot: string;
  owner: (eventId: string) => RelayOwner;
  requireMain: () => void;
  information?:{goalId:(event:RelayEvent)=>string|undefined;apply:(event:RelayEvent)=>void;beforeSubmit:(goalId:string)=>void};
}): void {
  const admit = (eventId: string, goalId?: string, runId?: string,allowInformation=false) => {
    const owner = options.owner(eventId);
    options.inbox.assertOwner(eventId,owner);
    const event = options.inbox.get(eventId);
    const informationId=allowInformation&&event&&options.information?.goalId(event);
    const actualGoalId=event&&(informationId||options.relay.goalId(event));
    if (!event || (!informationId&&!options.relay.valid(event)) || (goalId && actualGoalId !== goalId) || (runId && event.runId !== runId)) throw Error('不是当前正式目标的可信验收事件');
    return { owner, event, goalId: actualGoalId!,information:Boolean(informationId) };
  };
  const finish = (eventId: string, owner: RelayOwner, evidence: string, kind: string) => {
    const action = options.inbox.registerAction({ eventId,kind,owner,currentGeneration: owner.generation,payload: { evidence } });
    options.inbox.executeLocalAction(action.actionId, () => evidence);
    options.inbox.complete(eventId,{ kind: 'action',actionId: action.actionId,evidence,summary: kind },owner);
  };
  pi.registerTool({
    name: 'goal_review_begin',label: 'Begin Main Pi Acceptance',
    description: '在可信正式任务回流中领取验收，返回当前标准、执行收据、产物摘要和 token。实际检查产物，不参与实现。',
    parameters: Type.Object({ event_id: Type.String(),goal_id: Type.String(),run_id: Type.String() }),
    async execute(_id,p) {
      const { owner,event,information } = admit(p.event_id,p.goal_id,p.run_id,true);
      if(information){
        options.information!.apply(event);
        options.relay.wake(p.goal_id);
        finish(p.event_id,owner,JSON.stringify({goalId:p.goal_id,runId:p.run_id,answerEvent:p.event_id}),'goal-information');
        return {content:[{type:'text' as const,text:'原回复已持久登记为补充要求。执行退出后自动补齐新标准并安排正式验收事件；保持产物只读，等待该事件领取检查。'}],details:{waiting:true,claim:undefined},terminate:true};
      }
      let claim;
      try {claim = options.protocol.beginMainReview(p.goal_id,p.run_id,{sessionId:owner.sessionId,generation:owner.generation},options.stateRoot);}
      catch(error){
        if(error instanceof Error&&['Artifact changed since runner receipt','产物变化，旧验收失效；需核对并创建新 run','源码快照变化，旧验收失效；需核对并创建新 run'].includes(error.message))options.protocol.recordRunIssue(p.goal_id,p.run_id,error.message);
        if(!(error instanceof ExecutionCapacityWait))throw error;
        options.inbox.deferGoalReviewCapacity(p.event_id,owner);
        return {content:[{type:'text' as const,text:'验收等待执行容量，保留当前产物与事件；后台有名额后接续。'}],details:{waiting:true,claim:undefined as ReturnType<DeliveryProtocol['beginMainReview']>|undefined},terminate:true};
      }
      const inspectionPath=join(dirname(claim.recordPath),`${claim.token}.inspection.md`);
      mkdirSync(dirname(inspectionPath),{recursive:true});
      const inspection={...claim,inspectionPath};
      return { content: [{type:'text',text:JSON.stringify(inspection,null,2)}],details:{claim:inspection,waiting:false} };
    },
  });
  pi.registerTool({
    name: 'goal_review_submit',label: 'Submit Main Pi Acceptance',
    description: '按任务要求实际检查后，提交 passed 与 evidence（非空检查证据文件绝对路径），不要求逐项 JSON。程序绑定当前领取的 run；失败登记有限返工并唤醒主 Agent 组织下一轮，通过后唤醒主 Agent 核对已授权的收尾步骤。旧 review 格式仅兼容已有调用。成功后记录事件处置并静默结束。',
    parameters: Type.Object({ event_id: Type.String(),token: Type.String(),passed:Type.Optional(Type.Boolean()),evidence:Type.Optional(Type.String({minLength:1,description:'实际检查事实、结论及失败问题的证据文件绝对路径'})),review: Type.Optional(Type.Object({
      goalId:Type.String(),runId:Type.String(),policyVersion:Type.Integer(),standardsVersion:Type.Integer(),artifactHash:Type.String(),
      items:Type.Array(Type.Object({id:Type.String(),status:Type.Union([Type.Literal('passed'),Type.Literal('failed'),Type.Literal('unknown')]),
        method:Type.String({minLength:1}),summary:Type.String({minLength:1}),references:Type.Array(Type.String(),{minItems:1})}),{minItems:1}),
    })) }),
    async execute(_id,p) {
      if(!p.review && (typeof p.passed !== 'boolean' || !p.evidence?.trim()))throw Error('提交 passed 和 evidence 文件路径');
      const review = p.review ? p.review as GoalReview : options.protocol.mainReviewVerdict(p.token,p.passed!,p.evidence!);
      const { owner,information } = admit(p.event_id,review.goalId,review.runId);
      if(information)throw Error('信息回复须先登记并转入正式验收事件，不能直接提交验收');
      options.information?.beforeSubmit(review.goalId);
      const goal = options.protocol.submitMainReview(p.token,review,{sessionId:owner.sessionId,generation:owner.generation});
      options.relay.wakeFollowup(goal.id);
      finish(p.event_id,owner,JSON.stringify({goalId:goal.id,runId:review.runId,token:p.token,status:goal.status}),'goal-review');
      return {content:[{type:'text',text:`验收证据已保存，状态 ${goal.status}；返工或已授权的上线核对由主 Agent 在持久收尾事件中接续，投递另核真实回执。`}],details:{goal},terminate:true};
    },
  });
  pi.registerTool({
    name: 'goal_review_retry',label: 'Recheck Unknown Main Acceptance',
    description: '核对 unknown 原因并确认检查条件已恢复后，显式重新安排验收。保留旧证据，不重跑 Coder，不消耗返工。',
    parameters: Type.Object({goal_id:Type.String(),reason:Type.String({minLength:1})}),
    async execute(_id,p) {
      options.requireMain();
      const goal = options.protocol.retryMainReview(p.goal_id,p.reason);
      options.relay.wake(goal.id);
      return {content:[{type:'text',text:'已保留旧证据并重新安排主 Pi 检查。'}],details:{goal}};
    },
  });
  pi.registerTool({
    name: 'goal_review_revise',label: 'Record Changed Acceptance Criteria',
    description: '用户改变需求时显式登记完整新标准及原因，递增版本并失效旧 token。正在执行或专门审查、已接受的目标须先对账或新开目标。',
    parameters:Type.Object({goal_id:Type.String(),reason:Type.String({minLength:1}),criteria:Type.Array(Type.Object({id:Type.String({minLength:1}),text:Type.String({minLength:1}),method:Type.String({minLength:1}),required:Type.Boolean()}),{minItems:1})}),
    async execute(_id,p) {
      options.requireMain();
      const goal=options.protocol.reviseReviewCriteria(p.goal_id,p.criteria,p.reason);
      options.relay.wake(goal.id);
      return {content:[{type:'text',text:'标准新版本已登记，旧验收失效。'}],details:{goal}};
    },
  });
}
