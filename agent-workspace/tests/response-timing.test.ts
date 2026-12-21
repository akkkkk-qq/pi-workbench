import assert from 'node:assert/strict';import test from 'node:test';
import {mkdtempSync,readFileSync,existsSync,rmSync} from 'node:fs';import {tmpdir} from 'node:os';import {join} from 'node:path';
import type {ExtensionAPI} from '@earendil-works/pi-coding-agent';import {registerResponseTiming} from '../src/response-timing.ts';

test('首字计时不把思考当文字，不存正文，每轮独立且写入失败不打断输出',()=>{
  const dir=mkdtempSync(join(tmpdir(),'response-timing-')),path=join(dir,'timing.json'),handlers=new Map<string,Function>();let at=0;
  const pi={on:(name:string,handler:Function)=>handlers.set(name,handler)} as unknown as ExtensionAPI;
  const update=(type:string,delta:string)=>handlers.get('message_update')!({message:{role:'assistant',provider:'test',model:'test-model'},assistantMessageEvent:{type,delta}});
  try {
    const stop=registerResponseTiming(pi,path,()=>at);
    handlers.get('input')!({text:'private user text',source:'interactive'});at=5;handlers.get('agent_start')!();
    at=10;update('thinking_delta','private reasoning');update('text_delta',' ');assert.equal(existsSync(path),false);
    at=100;update('text_delta','private response');
    const first=JSON.parse(readFileSync(path,'utf8'));assert.equal(first.inputToFirstTextMs,100);assert.equal(first.agentToFirstTextMs,95);assert.equal(first.preAgentMs,5);
    assert.doesNotMatch(readFileSync(path,'utf8'),/private/);
    at=200;update('text_delta','more');assert.equal(JSON.parse(readFileSync(path,'utf8')).inputToFirstTextMs,100);
    at=1000;handlers.get('agent_start')!();at=1007;update('text_delta','background');
    assert.equal(JSON.parse(readFileSync(path,'utf8')).inputToFirstTextMs,null);
    stop();at=2000;update('text_delta','stale');assert.equal(JSON.parse(readFileSync(path,'utf8')).agentToFirstTextMs,7);
    const blocked=new Map<string,Function>();registerResponseTiming({on:(n:string,h:Function)=>blocked.set(n,h)} as unknown as ExtensionAPI,dir,()=>at);
    blocked.get('agent_start')!();assert.doesNotThrow(()=>blocked.get('message_update')!({message:{role:'assistant'},assistantMessageEvent:{type:'text_delta',delta:'ok'}}));
  } finally {rmSync(dir,{recursive:true,force:true});}
});
