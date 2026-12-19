import type {ExtensionAPI,ExtensionContext} from '@earendil-works/pi-coding-agent';
import {Type} from '@sinclair/typebox';

/** 主 Agent 根据当前用户意图选择目标；程序核对回合来源，停止事实由原协议确认。 */
export function registerGoalCancelTool(pi:ExtensionAPI,options:{
  requireUser:(ctx:ExtensionContext,goalId:string)=>void;
  cancel:(goalId:string)=>Promise<{id:string;status:string}>;
  after:()=>Promise<unknown>;
}):void {
  pi.registerTool({
    name:'delivery_goal_cancel',label:'Cancel Delivery Goal',
    description:'用户明确要求取消或停止任务时使用，支持自然语言，不要求固定命令。根据用户消息、原消息绑定和任务上下文确定 goal_id；目标不明确时先澄清。否定、引用、任务标题和故障本身不是取消指令，不得用取消代替故障恢复。',
    parameters:Type.Object({goal_id:Type.String({minLength:1})}),
    async execute(_id,p,_signal,_update,ctx) {
      // 在任何状态、进程或浏览器副作用之前核对前台用户回合来源。
      options.requireUser(ctx,p.goal_id);
      let goal;
      try{goal=await options.cancel(p.goal_id);}finally{await options.after();}
      return {content:[{type:'text',text:goal.status==='cancelled'?`目标 ${goal.id} 已确认取消。`:`目标 ${goal.id}：停止中，尚未确认退出。调用 delivery_goal_recover 核查。`}],details:{status:goal.status}};
    },
  });
}
