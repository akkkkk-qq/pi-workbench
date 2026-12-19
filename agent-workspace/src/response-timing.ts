import {mkdirSync,writeFileSync} from 'node:fs';
import {dirname} from 'node:path';
import type {ExtensionAPI} from '@earendil-works/pi-coding-agent';

/** 只记录本轮首段文字生成的时间，不记录用户内容、思考、工具参数或凭据。 */
export function registerResponseTiming(pi:ExtensionAPI,path:string,now=Date.now):()=>void {
  let input:{at:number;source:string}|undefined;
  let run:{inputAt?:number;source:string;agentAt:number;recorded:boolean}|undefined;
  pi.on('input',event=>{input={at:now(),source:event.source};});
  pi.on('agent_start',()=>{
    run={inputAt:input?.at,source:input?.source??'background',agentAt:now(),recorded:false};input=undefined;
  });
  pi.on('message_update',event=>{
    const delta=event.assistantMessageEvent;
    if(!run||run.recorded||delta.type!=='text_delta'||!delta.delta.trim())return;
    run.recorded=true;
    const at=now(),message=event.message;
    try {
      mkdirSync(dirname(path),{recursive:true});
      writeFileSync(path,JSON.stringify({observedAt:new Date(at).toISOString(),source:run.source,
        inputToFirstTextMs:run.inputAt===undefined?null:at-run.inputAt,
        agentToFirstTextMs:at-run.agentAt,
        preAgentMs:run.inputAt===undefined?null:run.agentAt-run.inputAt,
        ...(message.role==='assistant'?{provider:message.provider,model:message.model}:{}),
        boundary:'Pi first non-whitespace text delta; not Telegram physical receipt'},null,2)+'\n');
    } catch { /* 计时文件不可写时不影响模型输出或交付。 */ }
  });
  return ()=>{input=undefined;run=undefined;};
}
