import {realpathSync} from 'node:fs';
import {resolve} from 'node:path';
import type {ExtensionAPI} from '@earendil-works/pi-coding-agent';

function canonical(path:string):string{
  let full=resolve(path);try{full=realpathSync(full);}catch{}
  return process.platform==='win32'?full.toLowerCase():full;
}
/** 拦住主代理的直接写入工具；其他进程的写入仍由收据哈希门禁发现。 */
export function registerReviewArtifactGuard(pi:ExtensionAPI,paths:()=>string[]):void{
  pi.on('tool_call',(event,ctx)=>{
    if(event.toolName!=='write'&&event.toolName!=='edit')return;
    const path=(event.input as {path?:unknown}).path;
    if(typeof path!=='string')return;
    const target=canonical(resolve(ctx.cwd,path));
    if(paths().some(p=>canonical(p)===target))return {block:true,reason:'这是正式运行已提交的产物，主代理不能直接修改。将用户补充登记为新验收标准，未满足时通过协议交给新 run 返工。'};
  });
}
