import test from 'node:test';
import assert from 'node:assert/strict';
import {registerGoalCancelTool} from '../src/goal-cancel-tool.ts';

test('取消工具接受主 Agent 定位的目标，不逐字解析用户自然语言',async()=>{
  let tool:any,cancels:string[]=[],user='停止刚才那个页面任务';
  registerGoalCancelTool({registerTool(t:any){tool=t;}} as any,{
    requireUser:()=>{if(!user.trim())throw Error('缺少用户消息');},
    cancel:async id=>{cancels.push(id);return {id,status:'cancelled'};},after:async()=>{},
  });
  const result=await tool.execute('id',{goal_id:'g1'},undefined,undefined,{});
  assert.equal(result.details.status,'cancelled');assert.deepEqual(cancels,['g1']);
  user='这个先不用做了';
  await tool.execute('next',{goal_id:'g2'},undefined,undefined,{});
  assert.deepEqual(cancels,['g1','g2']);
});

test('实际工具先核对前台来源，拒绝后不取消、不运行清理副作用',async()=>{
  let tool:any,cancels=0,afters=0,internal=true;
  registerGoalCancelTool({registerTool(t:any){tool=t;}} as any,{
    requireUser:()=>{if(internal)throw Error('后台回合');},
    cancel:async id=>{cancels++;return {id,status:'cancelling'};},after:async()=>{afters++;},
  });
  await assert.rejects(tool.execute('id',{goal_id:'g1'},undefined,undefined,{}),/后台回合/);
  assert.equal(cancels,0);assert.equal(afters,0);
  internal=false;
  const result=await tool.execute('id',{goal_id:'g1'},undefined,undefined,{});
  assert.equal(result.details.status,'cancelling');
  assert.match(result.content[0].text,/尚未确认退出/);
  assert.equal(cancels,1);assert.equal(afters,1);
});
