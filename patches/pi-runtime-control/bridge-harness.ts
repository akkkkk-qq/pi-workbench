import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
import {resolve} from 'node:path';

async function main() {
const modulePath=resolve(process.argv[2]!);
const {registerTelegramLifecycleRuntimeHooks}=await import(`${pathToFileURL(modulePath).href}?verify=${Date.now()}`);
const handlers=new Map<string,Function>();let projected=0,previewed=0,sent=0;
const callable:any=()=>undefined;
const universal:any=new Proxy(callable,{get:(_t,p)=>p==='then'?undefined:universal});
const bag=(values:Record<string,unknown>={})=>new Proxy(values,{get:(target,p)=>p in target?(target as any)[p]:universal});
const pi=bag({on:(name:string,handler:Function)=>handlers.set(name,handler)});
const activityRuntime=bag({onToolStart:()=>projected++,onToolUpdate:()=>projected++,onToolEnd:()=>projected++,onAssistantEvent:()=>projected++,onAssistantMessageEnd:()=>projected++,onAgentEnd:()=>projected++});
const previewRuntime=bag({onMessageStart:()=>previewed++,onMessageUpdate:()=>previewed++,seal:()=>previewed++,invalidate:()=>{}});
registerTelegramLifecycleRuntimeHooks(bag({pi,activityRuntime,previewRuntime,
  sendTextReply:async()=>{sent++},sendMarkdownReply:async()=>{sent++},
  isSessionContextActive:()=>true,canSendAgentActivity:()=>true,
  activeTurnRuntime:bag({get:()=>({queuedAttachments:[]}),has:()=>true,clear:()=>{}}),
  assistantOutputRuntime:bag({start:()=>{},stop:()=>{},waitForIdle:async()=>{}}),
  sessionLifecycleRuntime:bag(),publicationRuntime:bag({reserve:()=>bag({cancel:()=>{},publish:async()=>{sent++}})}),
}));
const internalMessage={role:'assistant',content:[{type:'text',text:'must stay private'}],stopReason:'stop'};
(globalThis as any)[Symbol.for('work-pi.task-control.v1')]={internal:()=>true,isInternalMessage:(m:object)=>m===internalMessage};
const ctx=bag({sessionManager:bag({getSessionId:()=> 's'})});
await handlers.get('tool_execution_start')?.({toolCallId:'t',toolName:'x',args:{}},ctx);
await handlers.get('tool_execution_end')?.({toolCallId:'t',toolName:'x',result:{},isError:false},ctx);
await handlers.get('message_start')?.({message:internalMessage},ctx);
await handlers.get('message_update')?.({message:internalMessage,assistantMessageEvent:{}},ctx);
await handlers.get('message_end')?.({message:internalMessage},ctx);
await handlers.get('agent_end')?.({messages:[internalMessage]},ctx);
await handlers.get('agent_settled')?.({},ctx);
assert.equal(projected,0,'internal output reached Telegram activity projection');
assert.equal(previewed,0,'internal output reached preview projection');
assert.equal(sent,0,'internal output reached a sender');

(globalThis as any)[Symbol.for('work-pi.task-control.v1')]={internal:()=>false,isInternalMessage:()=>false};
await handlers.get('message_update')?.({message:internalMessage,assistantMessageEvent:{}},ctx);
assert.equal(projected,1,'ordinary user turn must retain normal output projection');
console.log(JSON.stringify({ok:true,projected,previewed,sent}));
}
void main();
