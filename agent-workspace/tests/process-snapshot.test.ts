import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import test from 'node:test';
import {systemProcessSnapshot} from '../src/process-identity.ts';

test('异步进程快照保留出生时间与直接子进程，等待系统查询时不饿死输入定时器',{timeout:20000},async()=>{
 const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore',windowsHide:true});
 const exit=once(child,'exit');
 try{
  let timerAt=0;const start=performance.now();const timer=new Promise<void>(resolve=>setTimeout(()=>{timerAt=performance.now();resolve();},10));
  const snapshot=await systemProcessSnapshot([process.pid,child.pid!]);await timer;
  assert.equal(snapshot.processProbe.inspect(child.pid!).exists,true);
  assert.ok(snapshot.processProbe.inspect(child.pid!).creationTime);
  assert.ok(snapshot.descendantProbe.list(process.pid).some(item=>item.pid===child.pid));
  assert.ok(timerAt-start<500,`输入定时器被推迟 ${timerAt-start}ms`);
  assert.throws(()=>snapshot.processProbe.inspect(2147483646),/不属于/);
 }finally{child.kill();await exit;}
});
test('快照中的不存在 PID 明确为 gone；无效 PID 不得当成已退出',async()=>{
 await assert.rejects(()=>systemProcessSnapshot([0]),/无效/);
 const snapshot=await systemProcessSnapshot([2147483646]);
 assert.deepEqual(snapshot.processProbe.inspect(2147483646),{exists:false,creationTime:null});
 assert.deepEqual(snapshot.descendantProbe.list(2147483646),[]);
});
