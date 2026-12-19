import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtempSync,writeFileSync,mkdirSync} from 'node:fs';
import {join,dirname} from 'node:path';
import {tmpdir} from 'node:os';
import {DeliveryProtocol} from '../src/delivery-protocol.ts';
import {GoalEvents,deliveryFailureState} from '../src/goal-events.ts';
import {sendVerifiedTelegramDocument} from '../src/telegram-document-delivery.ts';

test('an HTTP receiver accepts the upload but loses the ACK; restart cannot resend or mark delivered',async()=>{
  const root=mkdtempSync(join(tmpdir(),'unknown-http-')),db=join(root,'state.db');
  const protocol=new DeliveryProtocol(db);let queue=new GoalEvents(db),uploads=0,received=false;
  const content='Actual transport fixture file. This is not a model acceptance test.';
  const server=createServer((req)=>{const chunks:Buffer[]=[];req.on('data',chunk=>chunks.push(chunk));req.on('end',()=>{
    uploads++;received=Buffer.concat(chunks).includes(Buffer.from(content));req.socket.destroy();
  });});
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  try {
    writeFileSync(join(root,'telegram.json'),JSON.stringify({profiles:{default:{botToken:'local-fixture-token',allowedUserId:123}}}));
    const goal=protocol.createGoal({title:'transport fixture',instruction:'test delivery ACK loss',acceptance:[{text:'fixture file exists'}],deliveryFileName:'report.txt'});
    const run=protocol.startRun(goal.id,'transport-fixture',root);
    const path=join(root,'acceptance-reports',run.activeRunId!,'report.txt');mkdirSync(dirname(path),{recursive:true});writeFileSync(path,content);
    protocol.submitRun(goal.id,run.activeRunId!,{summary:'transport fixture',artifacts:[path]});protocol.recordAcceptanceForFixture(goal.id,true,'Read the actual fixture content',run.activeRunId!);
    const id=queue.enqueue(goal.id,run.activeRunId!,'accepted','delivery'),claim=queue.claim(id)!;
    const address=server.address();assert.ok(address&&typeof address!=='string');
    const transport:typeof fetch=(_url,init)=>fetch(`http://127.0.0.1:${address.port}/sendDocument`,init);
    await assert.rejects(async()=>{
      try {await sendVerifiedTelegramDocument(root,protocol.getActiveRunEvidence(goal.id).artifacts[0]!,'fixture',transport);}
      catch(error){queue.finish(claim,deliveryFailureState(error),{error:'ACK missing after HTTP upload'});throw error;}
    },/发送结果未知/);
    assert.equal(received,true);assert.equal(uploads,1);
    queue.close();queue=new GoalEvents(db);
    assert.equal(queue.claim(id),undefined);assert.equal(queue.retryKnownUnsentDelivery(id),false);
    assert.equal(queue.claim(id),undefined);
    assert.equal(protocol.getGoal(goal.id).status,'accepted');assert.equal(protocol.getGoal(goal.id).delivery,null);
    assert.equal(uploads,1);
  } finally {queue.close();protocol.close();await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));}
});
