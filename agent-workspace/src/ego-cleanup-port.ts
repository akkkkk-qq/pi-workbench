import {join} from 'node:path';
import {createEgoRunner,resolveEgoBinary,RESULT_MARKER} from './browser-ego.mjs';
import type {EgoCleanupPort,EgoSpace} from './ego-lifecycle.ts';

// 脚本仅使用官方接口；清扫内再次检查所有权，不 claim、不 takeover 用户空间。
export function egoCleanupScript(space?:EgoSpace):string {
  return `const expected=${JSON.stringify(space||null)};
const spaces=await listTaskSpaces();
if(!expected){console.log('${RESULT_MARKER}'+JSON.stringify(spaces.map(s=>({id:s.id,name:s.name,ownership:s.ownership}))));}
else {
  const current=spaces.find(s=>s.id===expected.id&&s.name===expected.name);
  let result='missing';
  if(current){
    result='protected';
    if(current.ownership==='agent'){
      const task=await taskSpace(current.id);
      const fresh=(await listTaskSpaces()).find(s=>s.id===current.id&&s.name===current.name);
      if(task.ownership==='agent'&&fresh?.ownership==='agent'){
        await task.finish({keep:[]});result='finished';
      }
    }
  }
  console.log('${RESULT_MARKER}'+JSON.stringify(result));
}
`;
}
export function createEgoCleanupPort(agentDir:string,runScript?:ReturnType<typeof createEgoRunner>):EgoCleanupPort {
  // 延迟解析，ego 未安装时不阻断工作台加载；每轮仅执行一次，不自动重试。
  const invoke=async(space?:EgoSpace)=>{
    const runner=runScript??createEgoRunner({binary:resolveEgoBinary().path,timeoutMs:20000,
      tmpRoot:join(agentDir,'ego-lifecycle'),retainScripts:true,maxOutputBytes:512*1024});
    const receipt=await runner(egoCleanupScript(space));
    if(!receipt.ok)throw Error('ego 官方接口未返回有效清扫回执；结果保留未知。');
    return receipt.result;
  };
  return {async list(){
    const spaces=await invoke();
    // 官方列表会包含 ID 为 0 的用户空间；允许非负 ID，是否可清扫仍由任务关联与所有权决定。
    if(!Array.isArray(spaces)||spaces.some(s=>!s||typeof s!=='object'||!Number.isSafeInteger(s.id)||s.id<0||typeof s.name!=='string'||typeof s.ownership!=='string'))throw Error('ego 空间列表格式未知。');
    return spaces;
  },async finish(space){
    const result=await invoke(space);
    if(!['finished','missing','protected'].includes(result))throw Error('ego 清扫回执未知。');
    return result;
  }};
}
