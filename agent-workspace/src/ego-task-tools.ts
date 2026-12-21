import type {ExtensionAPI} from '@earendil-works/pi-coding-agent';
import {Type} from '@sinclair/typebox';
import {EgoTaskRegistry} from './ego-task-registry.mjs';
import type {EgoSpace} from './ego-lifecycle.ts';

export function registerEgoTaskTools(pi:ExtensionAPI,path:string,listSpaces?:()=>Promise<EgoSpace[]>) {
  pi.registerTool({
    name:'ego_task_binding',label:'ego 空间登记',
    description:'创建前 reserve 保存唯一 space_name，仅 mayCreate=true 时按该名字创建一次并 bind 编号。恢复先 listTaskSpaces 核对 ID，不用名字重新创建。unknown 保留未知；end 记录网页任务结束交给清扫，仅主会话自己的任务可用，不代表业务验收。',
    parameters:Type.Object({
      operation:Type.Union([Type.Literal('reserve'),Type.Literal('bind'),Type.Literal('status'),Type.Literal('unknown'),Type.Literal('end')]),
      task_id:Type.String({minLength:1}),token:Type.Optional(Type.String()),space_id:Type.Optional(Type.String()),
    }),
    async execute(_id,params,_signal,_update,ctx) {
      const session=ctx.sessionManager.getSessionId();
      if(!session)throw Error('当前会话身份未知。');
      const identity={task_id:params.task_id,run_id:session,owner_session_id:session,source:{kind:'main'}};
      const registry=new EgoTaskRegistry(path);
      try {
        let value;
        if(params.operation==='bind') {
          try {
            value=registry.bind(identity,params.token,params.space_id);
          }catch(error) {
            if(!listSpaces||!(error instanceof Error)||!/UNIQUE constraint failed: ego_task_bindings\.space_id/.test(error.message))throw error;
            const spaces=await listSpaces();
            value=registry.reconcileRecycledSpace(identity,params.token,params.space_id,spaces);
          }
        } else {
          value=params.operation==='reserve'?registry.reserve(identity):params.operation==='status'?{binding:registry.current(identity),mayCreate:false}:
            params.operation==='end'?registry.end(identity,params.token):registry.markUnknown(identity,params.token);
        }
        return {content:[{type:'text' as const,text:JSON.stringify(value)}],details:value};
      }finally{registry.close();}
    },
  });
}
