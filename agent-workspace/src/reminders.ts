import type {ExtensionAPI,ExtensionContext} from '@earendil-works/pi-coding-agent';
import {Type} from '@sinclair/typebox';
import type {DeliveryProtocol,ScheduledReminder} from './delivery-protocol.ts';

/** 仅把用户明确委托转换为持久提醒；到点发送由现有调度器直接处理。 */
export function registerReminderTools(pi:Pick<ExtensionAPI,'registerTool'>,protocol:DeliveryProtocol,requireUser:(ctx:ExtensionContext)=>void):void {
  const result=(reminder:ScheduledReminder)=>({content:[{type:'text' as const,text:JSON.stringify({...reminder,due_at_utc:new Date(reminder.due_ms).toISOString(),
    note:'纯提醒，不创建目标、不启动执行助手。主 Pi 运行时每 10 秒检查；离线后只在宽限内补一次。unknown 不自动重发。只向用户简短确认内容及绝对提醒时间。'})}],details:{reminder}});
  pi.registerTool({name:'reminder_create',label:'登记一次性纯提醒',
    description:'用户要求稍后提醒、只发一句话或记住待办时使用。无需先创建目标；不要使用 task_schedule_create、followup_execution_schedule 或派 Worker。相对时间传 delay_seconds，按本轮用户消息时间计算；绝对时间传 due_at（必须含明确时区偏移，如 2026-11-30T09:00:00+08:00），二选一。只登记一条提醒，工具重试不会重复登记。成功后只确认内容和准确时间。',
    parameters:Type.Object({text:Type.String({minLength:1,maxLength:3000}),timezone:Type.String({minLength:1,description:'IANA 时区名，如 Asia/Shanghai'}),
      delay_seconds:Type.Optional(Type.Integer({minimum:1,description:'相对当前用户消息的延迟秒数，与 due_at 二选一'})),
      due_at:Type.Optional(Type.String({minLength:1,description:'带明确时区偏移的 ISO 8601 绝对时间（如 2026-11-30T09:00:00+08:00 或 Z）；即使已传 timezone 也不能省略偏移'})),
      grace_seconds:Type.Optional(Type.Integer({minimum:0,maximum:86400})),request_quote:Type.String({minLength:1})}),
    async execute(_id,p,_s,_u,ctx){
      requireUser(ctx);
      const entry=ctx.sessionManager.getBranch().filter(e=>e.type==='message'&&e.message.role==='user').at(-1);
      if(!entry || entry.type!=='message' || entry.message.role!=='user') throw Error('缺少当前用户消息');
      const content=entry.message.content;
      const text=typeof content==='string'?content:content.filter(c=>c.type==='text').map(c=>(c as {text:string}).text).join('\n');
      if(!p.request_quote.trim() || !text.includes(p.request_quote.trim())) throw Error('提醒委托原文不在当前用户消息中');
      if((p.delay_seconds===undefined)===(p.due_at===undefined)) throw Error('delay_seconds 与 due_at 必须二选一');
      const received=Date.parse(entry.timestamp);
      if(!Number.isFinite(received) || received>Date.now()) throw Error('当前用户消息时间无效');
      const due=p.delay_seconds===undefined?p.due_at!:new Date(received+p.delay_seconds*1000).toISOString();
      return result(protocol.scheduleReminder({requestId:entry.id,text:p.text,dueAt:due,timezone:p.timezone,graceMs:(p.grace_seconds??300)*1000}));
    }});
  pi.registerTool({name:'reminder_list',label:'查询纯提醒',description:'查看一次性纯提醒的时间、状态和真实发送回执。unknown 表示发送结果未知，不能擅自重发。',
    parameters:Type.Object({}),async execute(){const reminders=protocol.reminders();return {content:[{type:'text',text:JSON.stringify(reminders)}],details:{reminders}};}});
  pi.registerTool({name:'reminder_cancel',label:'取消未发送的纯提醒',description:'按用户明确要求取消尚未被领取发送的提醒；发送中、已送达或未知时不能声称已撤回。',
    parameters:Type.Object({id:Type.String({minLength:1})}),async execute(_id,p,_s,_u,ctx){requireUser(ctx);return result(protocol.cancelReminder(p.id));}});
}
