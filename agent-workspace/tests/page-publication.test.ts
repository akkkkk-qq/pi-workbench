import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DeliveryProtocol} from '../src/delivery-protocol.ts';
import {PagePublications,pageDestination,type PageDestination} from '../src/page-publication.ts';
import {renderMobileReport,mobileHtmlProblem} from '../src/mobile-report.mjs';
import {sendVerifiedTelegramPage} from '../src/telegram-document-delivery.ts';
import {DeliveryOutcomeUnknownError} from '../src/delivery-contract.mjs';
import {PagePublicationWebhook,postPagePublication,recordPagePublication} from '../src/page-publication-webhook.ts';
import {ExternalEventStore} from '../src/external-events.ts';
import {ExternalEventDispatcher} from '../src/external-event-dispatcher.ts';
import {createExternalEventHandlers,EXTERNAL_EVENT_TYPES} from '../src/external-event-handlers.ts';
import {startWebhookIngress} from '../src/webhook-ingress.ts';
import {WORKBENCH_PUBLICATION_SOURCE} from '../src/webhook-signature.ts';
import {DatabaseSync} from 'node:sqlite';

const target:PageDestination={destination:'reports',visibility:'private',authorized:true,uploadBaseUrl:'https://upload.example.test/reports/',viewBaseUrl:'https://reports.example.test/reports/'};
function fixture(t:any,accepted=true,visibility:'private'|'public'='private') {
  const root=mkdtempSync(join(tmpdir(),'page-report-中文 空格-')),db=join(root,'db'),protocol=new DeliveryProtocol(db);
  const goal=protocol.createGoal({title:'手机报告',instruction:'报告',acceptance:[{text:'可读'}],deliveryFileName:'report.html',pageDelivery:{destination:'reports',visibility}});
  const run=protocol.startRun(goal.id,'fixture',root),path=join(root,'report.html');writeFileSync(path,renderMobileReport('# 报告\n\n真实内容\n\n| 项目 | 依据 |\n| --- | --- |\n| A | 完成 |'));
  protocol.submitRun(goal.id,run.activeRunId!,{summary:'报告',artifacts:[path]});if(accepted)protocol.recordAcceptanceForFixture(goal.id,true,'读取最终 HTML');
  t.after(()=>{protocol.close();rmSync(root,{recursive:true,force:true});});
  return {root,db,protocol,goal,runId:run.activeRunId!,artifact:protocol.getActiveRunEvidence(goal.id).artifacts[0]!,bytes:readFileSync(path)};
}
const html=(body:Uint8Array|string)=>new Response(typeof body==='string'?body:new Uint8Array(body).buffer,{headers:{'content-type':'text/html; charset=utf-8'}});

test('手机模板转义不可信正文，保留链接、宽表局部滚动和手机 viewport',()=>{
  const report=renderMobileReport('# <script>alert(1)</script>\n\n[来源](https://example.test)\n\n```\nvery long\n```\n\n| A | B |\n| --- | --- |\n| 1 | 2 |');
  assert.equal(mobileHtmlProblem(report),undefined);assert.ok(!report.includes('<script>'));assert.match(report,/class="table-wrap"/);assert.match(report,/overflow-x:auto/);assert.match(report,/<a href="https:\/\/example.test"/);
});

test('只上传已验收字节，线上核对后仍需真实 Telegram 消息回执',async t=>{
  const f=fixture(t);let uploads=0;
  const publisher=new PagePublications(f.db,async(_url,request)=>{if(request?.method==='PUT'){uploads++;assert.deepEqual(Buffer.from(request.body as Uint8Array),f.bytes);assert.equal((request.headers as Record<string,string>)['If-None-Match'],'*');return new Response('',{status:201});}return html(f.bytes);});
  try {
    const publication=await publisher.ensure(f.protocol,f.goal.id,f.runId,f.artifact,target);assert.equal(publication.state,'verified');assert.equal(uploads,1);
    assert.equal(f.protocol.getGoal(f.goal.id).status,'accepted');
    assert.throws(()=>f.protocol.confirmDelivery(f.goal.id,{channel:'telegram',target:'fixture',messageId:'1'}),/页面交付/);
    writeFileSync(join(f.root,'telegram.json'),JSON.stringify({profiles:{default:{botToken:'fixture-token',allowedUserId:123}}}));
    const receipt=await sendVerifiedTelegramPage(f.root,publication,f.artifact,'报告',async(_url,request)=>{const body=JSON.parse(String(request?.body));return Response.json({ok:true,result:{message_id:42,chat:{id:123},text:body.text}});});
    assert.equal(f.protocol.confirmDelivery(f.goal.id,receipt).status,'delivered');
  }finally{publisher.close();}
});

test('上传回执丢失重建后只核对同一地址，不重复上传',async t=>{
  const f=fixture(t);let uploads=0;
  let publisher=new PagePublications(f.db,async()=>{uploads++;throw Error('lost ack');});
  await assert.rejects(publisher.ensure(f.protocol,f.goal.id,f.runId,f.artifact,target),/回执未知/);assert.equal(publisher.get(f.goal.id,f.runId)?.state,'unknown');publisher.close();
  publisher=new PagePublications(f.db,async(_url,request)=>{assert.equal(request?.method,'GET');return html(f.bytes);});
  try{assert.equal((await publisher.ensure(f.protocol,f.goal.id,f.runId,f.artifact,target)).state,'verified');assert.equal(uploads,1);assert.equal(f.protocol.getGoal(f.goal.id).status,'accepted');}finally{publisher.close();}
});

test('线上内容变化、未验收、目的地改变都不发送也不改写原发布身份',async t=>{
  const f=fixture(t,false);let puts=0,changed=false;
  const publisher=new PagePublications(f.db,async(_url,request)=>{if(request?.method==='PUT'){puts++;return new Response('',{status:201});}return html(changed?'wrong':f.bytes);});
  try {
    await assert.rejects(publisher.ensure(f.protocol,f.goal.id,f.runId,f.artifact,target),/已验收/);assert.equal(puts,0);
    f.protocol.recordAcceptanceForFixture(f.goal.id,true,'读取最终页面');await publisher.ensure(f.protocol,f.goal.id,f.runId,f.artifact,target);
    changed=true;await assert.rejects(publisher.ensure(f.protocol,f.goal.id,f.runId,f.artifact,target),/已验收字节/);assert.equal(publisher.get(f.goal.id,f.runId)?.state,'published');
    await assert.rejects(publisher.ensure(f.protocol,f.goal.id,f.runId,f.artifact,{...target,viewBaseUrl:'https://other.example.test/'}),/身份已固定/);assert.equal(puts,1);
  }finally{publisher.close();}
});

test('没有明确授权的发布渠道时保留本地产物，链接未知回执不会写成送达',async t=>{
  const f=fixture(t);assert.throws(()=>pageDestination(f.root,{destination:'reports',visibility:'public'}),/未配置/);
  writeFileSync(join(f.root,'telegram.json'),JSON.stringify({profiles:{default:{botToken:'fixture-token',allowedUserId:123}}}));
  const publisher=new PagePublications(f.db,async(_url,request)=>request?.method==='PUT'?new Response('',{status:201}):html(f.bytes));
  try {
    const publication=await publisher.ensure(f.protocol,f.goal.id,f.runId,f.artifact,target);
    await assert.rejects(sendVerifiedTelegramPage(f.root,publication,f.artifact,'报告',async()=>{throw Error('lost message ack');}),DeliveryOutcomeUnknownError);
    for(const response of [{},{ok:null},{ok:'false'},{ok:false}]) {
      await assert.rejects(sendVerifiedTelegramPage(f.root,publication,f.artifact,'报告',async()=>Response.json(response)),DeliveryOutcomeUnknownError);
    }
    assert.equal(f.protocol.getGoal(f.goal.id).status,'accepted');
  }finally{publisher.close();}
});

test('双连接核对不破坏已发送消息的独立证明，异常观察不能伪造另一份证明',async t=>{
  const f=fixture(t);
  const first=new PagePublications(f.db,async(_url,request)=>request?.method==='PUT'?new Response('',{status:201}):html(f.bytes));
  let release!:(response:Response)=>void;
  let markStarted!:()=>void;
  const started=new Promise<void>(resolve=>{markStarted=resolve;});
  const second=new PagePublications(f.db,async()=>new Promise<Response>(resolve=>{release=resolve;markStarted();}));
  try {
    const proof=await first.ensure(f.protocol,f.goal.id,f.runId,f.artifact,target);
    const next=second.ensure(f.protocol,f.goal.id,f.runId,f.artifact,target);
    // ensure 的产物核验已异步化，显式等待第二连接进入 GET 后再并发确认送达。
    await started;
    const receipt={channel:'telegram',target:'paired-chat',messageId:'42',pageUrl:proof.url,publicationId:proof.id,verificationId:proof.verification_id,fileName:'report.html',sha256:f.artifact.sha256,fileSize:f.artifact.size};
    assert.equal(f.protocol.confirmDelivery(f.goal.id,receipt).status,'delivered');
    release(html('wrong bytes'));await assert.rejects(next,/已验收字节/);
    assert.equal(f.protocol.getGoal(f.goal.id).status,'delivered','迟到核对不撤销真实消息回执');
    assert.equal(second.db.prepare('SELECT COUNT(*) AS n FROM page_verifications').get()!.n,1);
  }finally{second.close();first.close();}
});

// 手机适配校验：只查 viewport 发现不了「宽表格把整页撑宽」的问题，
// 这是交付后用户最直观能感觉到的缺陷，所以必须有断言守住。
test('mobile HTML check rejects a table that is not inside a scroll container',()=>{
  const wrapped=renderMobileReport('# 报告\n\n| 项目 | 依据 |\n| --- | --- |\n| A | 完成 |');
  assert.equal(mobileHtmlProblem(Buffer.from(wrapped)),undefined,'转换器生成的页面应通过校验');
  assert.match(wrapped,/<div class="table-wrap">/,'转换器必须把表格包进滚动容器');

  const naked='<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><table><tr><td>x</td></tr></table></body></html>';
  assert.match(mobileHtmlProblem(Buffer.from(naked))??'',/表格没有包在可横向滚动的容器里/,'未包裹的表格必须被判不合格');

  const missingViewport='<!doctype html><html><head></head><body>没有 viewport</body></html>';
  assert.match(mobileHtmlProblem(Buffer.from(missingViewport))??'',/手机 viewport/,'缺 viewport 仍要拦住');
});

test('R2 正式发布使用签名条件上传，恢复只读核对且不向公开地址发送凭据',async t=>{
  const f=fixture(t,true,'public');
  const r2Target:PageDestination={...target,visibility:'public',transport:'r2',uploadBaseUrl:`https://${'a'.repeat(32)}.r2.cloudflarestorage.com/reports/`,r2:{accessKeyId:'test-key',secretAccessKey:'test-secret'}};
  let puts=0;
  const publisher=new PagePublications(f.db,async(url,request)=>{
    if(request?.method==='PUT') {
      puts++;const headers=new Headers(request.headers);
      assert.equal(headers.get('if-none-match'),'*');
      assert.equal(headers.get('x-amz-content-sha256'),f.artifact.sha256);
      assert.match(headers.get('authorization')!,/^AWS4-HMAC-SHA256 Credential=test-key\//);
      assert.ok(!headers.get('authorization')!.includes('test-secret'));
      assert.match(String(url),/\.r2\.cloudflarestorage\.com/);
      throw Error('lost ack');
    }
    assert.equal(new Headers(request?.headers).get('authorization'),null);
    assert.match(String(url),/^https:\/\/reports\.example\.test/);
    return html(f.bytes);
  });
  try {
    await assert.rejects(publisher.ensure(f.protocol,f.goal.id,f.runId,f.artifact,r2Target),/回执未知/);
    assert.equal((await publisher.ensure(f.protocol,f.goal.id,f.runId,f.artifact,r2Target)).state,'verified');
    assert.equal(puts,1);assert.equal(f.protocol.getGoal(f.goal.id).status,'accepted');
    assert.ok(!JSON.stringify(publisher.get(f.goal.id,f.runId)).includes('test-secret'));
  }finally{publisher.close();}
});

test('R2 配置不把公开桶当成私密渠道，缺少凭据时不发布',t=>{
  const f=fixture(t);
  writeFileSync(join(f.root,'page-publishing.json'),JSON.stringify({destinations:[{destination:'reports',visibility:'private',authorized:true,transport:'r2'}]}));
  assert.throws(()=>pageDestination(f.root,{destination:'reports',visibility:'private'}),/配置无效/);
  assert.throws(()=>pageDestination(f.root,{destination:'reports',visibility:'public'}),/未获本地配置授权/);
});

// ---------------------------------------------------------------- 真实发布 → 回环 Webhook

const PAGE_SECRET='workbench-page-fixture-'+'b'.repeat(32);
async function startLoopbackIngress(f:ReturnType<typeof fixture>,logs:string[]=[]) {
  const store=new ExternalEventStore(join(f.root,'events.db'));
  const generalSecret='general-fixture-'+'a'.repeat(32);
  const ingress=await startWebhookIngress({
    store,secret:generalSecret,localPublicationSecret:PAGE_SECRET,port:0,
    allowedTypes:EXTERNAL_EVENT_TYPES,logger:line=>logs.push(line),
  });
  return {store,ingress,gateway:{host:ingress.loopbackHost!,port:ingress.port}};
}

test('公开页面首次核验后经签名回环 Webhook 入账，处理器只登记不另发通知',async t=>{
  const f=fixture(t,true,'public'),logs:string[]=[];
  const {store,ingress,gateway}=await startLoopbackIngress(f,logs);
  const queue=new PagePublicationWebhook(f.db,{secret:PAGE_SECRET,logger:line=>logs.push(line)});
  const publisher=new PagePublications(f.db,async(_url,request)=>request?.method==='PUT'?new Response('',{status:201}):html(f.bytes),recordPagePublication);
  let notices=0;
  const dispatcher=new ExternalEventDispatcher({store,handlers:createExternalEventHandlers(),notify:async()=>{notices+=1;return{messageIds:['unexpected']};},logger:line=>logs.push(line)});
  try {
    const publication=await publisher.ensure(f.protocol,f.goal.id,f.runId,f.artifact,{...target,visibility:'public'});
    assert.equal(publication.state,'verified');
    assert.equal(queue.status().pending,1,'首次公开核验应登记一条待上报');
    await queue.runOnce(gateway);
    assert.equal(queue.status().submitted,1);assert.equal(queue.status().pending,0);
    await dispatcher.runOnce();
    const events=store.listEvents();
    assert.equal(events.length,1);
    assert.equal(events[0].source,WORKBENCH_PUBLICATION_SOURCE);
    assert.equal(events[0].eventType,'content.published');
    assert.equal(events[0].idempotencyKey,publication.id);
    assert.equal(events[0].state,'handled');
    assert.equal((events[0].result as {publicationId:string}).publicationId,publication.id);
    assert.equal(notices,0,'本机页面发布只记账，不能再发一条 Telegram 通知');
    assert.equal(f.protocol.getGoal(f.goal.id).status,'accepted','上报成功不等于链接已送达');
    // 已提交的行不再被领取，也不会变成第二条事件。
    await queue.runOnce(gateway);
    assert.equal(ingress.status().accepted,1);
    assert.equal(ingress.status().duplicates,0);
    assert.equal(store.listEvents().length,1);
  }finally{await dispatcher.stop();await queue.stop();queue.close();publisher.close();await ingress.close();store.close();}
});

test('接收端已入库但回执丢失时，重启后重投同一正文得到幂等重复而非第二条事件',async t=>{
  const f=fixture(t,true,'public');
  const {store,ingress,gateway}=await startLoopbackIngress(f);
  let clock=Date.now(),posts=0;
  const firstQueue=new PagePublicationWebhook(f.db,{secret:PAGE_SECRET,now:()=>clock,logger:()=>{},post:async(target,secret,timestamp,key,body)=>{
    posts+=1;
    await postPagePublication(target,secret,timestamp,key,body);
    throw Error('模拟回执在网络中丢失');
  }});
  const publisher=new PagePublications(f.db,async(_url,request)=>request?.method==='PUT'?new Response('',{status:201}):html(f.bytes),recordPagePublication);
  const dispatcher=new ExternalEventDispatcher({store,handlers:createExternalEventHandlers(),notify:async()=>({messageIds:[]}),logger:()=>{}});
  let resumed:PagePublicationWebhook|undefined,firstQueueOpen=true;
  try {
    const publication=await publisher.ensure(f.protocol,f.goal.id,f.runId,f.artifact,{...target,visibility:'public'});
    await firstQueue.runOnce(gateway);
    assert.equal(firstQueue.status().pending,1,'没有看到回执不能标记已提交');
    const first=store.listEvents();
    assert.equal(first.length,1);
    assert.equal(first[0].state,'verified','接收端实际上已经入账，只是调用方没看到回执');
    assert.equal(first[0].idempotencyKey,publication.id);
    // 模拟进程退出后重启：新实例从同一账本继续提交原正文与原幂等键。
    await firstQueue.stop();firstQueue.close();firstQueueOpen=false;
    clock+=2_000;
    resumed=new PagePublicationWebhook(f.db,{secret:PAGE_SECRET,now:()=>clock,logger:()=>{}});
    await resumed.runOnce(gateway);
    assert.equal(posts,1,'重启后不应重新执行丢失的第一次请求');
    assert.equal(resumed.status().submitted,1);
    assert.equal(resumed.status().issue,null);
    const after=store.listEvents();
    assert.equal(after.length,1,'重投同一幂等键不能产生第二条事件');
    assert.equal(after[0].id,first[0].id);
    assert.equal(ingress.status().accepted,1);
    assert.equal(ingress.status().duplicates,1);
    await dispatcher.runOnce();
    assert.equal(store.getEvent(first[0].id)!.state,'handled');
  }finally{
    await dispatcher.stop();await resumed?.stop();resumed?.close();
    if(firstQueueOpen){await firstQueue.stop().catch(()=>{});firstQueue.close();}
    publisher.close();await ingress.close();store.close();
  }
});

test('通用 Webhook 密钥不能签发本机页面来源，未配置独立密钥时该来源关闭',async()=>{
  const store=new ExternalEventStore(':memory:');
  const generalSecret='general-fixture-'+'c'.repeat(32);
  const ingress=await startWebhookIngress({store,secret:generalSecret,localPublicationSecret:PAGE_SECRET,port:0,allowedTypes:EXTERNAL_EVENT_TYPES,logger:()=>{}});
  try {
    const denied=await postPagePublication({host:ingress.loopbackHost!,port:ingress.port},generalSecret,Math.floor(Date.now()/1000),'forged-publication',JSON.stringify({publicationId:'forged-publication'}));
    assert.ok('code' in denied,'用通用密钥签名本机来源必须被拒绝');
    assert.equal(denied.code,'http_401');
    assert.equal(store.counts().verified,0);
  }finally{await ingress.close();}
  const closed=await startWebhookIngress({store,secret:generalSecret,port:0,allowedTypes:EXTERNAL_EVENT_TYPES,logger:()=>{}});
  try {
    const denied=await postPagePublication({host:closed.loopbackHost!,port:closed.port},PAGE_SECRET,Math.floor(Date.now()/1000),'closed-publication',JSON.stringify({publicationId:'closed-publication'}));
    assert.ok('code' in denied);
    assert.equal(denied.code,'http_403');
    assert.equal(store.counts().verified,0);
  }finally{await closed.close();store.close();}
});

test('私密页面、回读失败、历史核验和已取消的运行都不自动登记待上报',async t=>{
  // 私密页面：核验照旧，但不进入自动上报。
  const privatePage=fixture(t);
  const privateQueue=new PagePublicationWebhook(privatePage.db,{secret:PAGE_SECRET,logger:()=>{}});
  let privateRecords=0;
  const privatePublisher=new PagePublications(privatePage.db,async(_url,request)=>request?.method==='PUT'?new Response('',{status:201}):html(privatePage.bytes),(db,publication,title)=>{privateRecords+=1;recordPagePublication(db,publication,title);});
  try {
    assert.equal((await privatePublisher.ensure(privatePage.protocol,privatePage.goal.id,privatePage.runId,privatePage.artifact,target)).state,'verified');
    assert.equal(privateRecords,0);
    assert.equal(privateQueue.status().pending,0);
  }finally{privatePublisher.close();privateQueue.close();}

  // 回读字节不一致：不核验通过，也不登记。
  const mismatch=fixture(t,true,'public');
  const mismatchQueue=new PagePublicationWebhook(mismatch.db,{secret:PAGE_SECRET,logger:()=>{}});
  let mismatchRecords=0;
  const mismatchPublisher=new PagePublications(mismatch.db,async(_url,request)=>request?.method==='PUT'?new Response('',{status:201}):html('wrong bytes'),(db,publication,title)=>{mismatchRecords+=1;recordPagePublication(db,publication,title);});
  try {
    await assert.rejects(mismatchPublisher.ensure(mismatch.protocol,mismatch.goal.id,mismatch.runId,mismatch.artifact,{...target,visibility:'public'}),/已验收字节/);
    assert.equal(mismatchRecords,0);
    assert.equal(mismatchQueue.status().pending,0);
  }finally{mismatchPublisher.close();mismatchQueue.close();}

  // 同一发布再次核验只上报首份证明；删除待上报行模拟升级前的历史核验，也不会被回填。
  const repeat=fixture(t,true,'public');
  const repeatQueue=new PagePublicationWebhook(repeat.db,{secret:PAGE_SECRET,logger:()=>{}});
  let repeatRecords=0;
  const repeatPublisher=new PagePublications(repeat.db,async(_url,request)=>request?.method==='PUT'?new Response('',{status:201}):html(repeat.bytes),(db,publication,title)=>{repeatRecords+=1;recordPagePublication(db,publication,title);});
  try {
    const first=await repeatPublisher.ensure(repeat.protocol,repeat.goal.id,repeat.runId,repeat.artifact,{...target,visibility:'public'});
    const stored=repeatPublisher.db.prepare('SELECT body FROM page_publication_webhooks').get() as {body:string};
    const second=await repeatPublisher.ensure(repeat.protocol,repeat.goal.id,repeat.runId,repeat.artifact,{...target,visibility:'public'});
    assert.notEqual(first.verification_id,second.verification_id,'每次回读都留下独立核验证明');
    assert.equal(repeatRecords,1,'只有首份证明登记待上报');
    const payload=JSON.parse(stored.body);
    assert.equal(payload.publicationId,first.id);
    assert.equal(payload.verificationId,first.verification_id);
    assert.equal(payload.sha256,first.sha256);
    assert.equal(payload.size,first.size);
    repeatPublisher.db.prepare('DELETE FROM page_publication_webhooks').run();
    await repeatPublisher.ensure(repeat.protocol,repeat.goal.id,repeat.runId,repeat.artifact,{...target,visibility:'public'});
    assert.equal(repeatRecords,1,'没有历史核验回填扫描');
    assert.equal(repeatQueue.status().pending,0);
  }finally{repeatPublisher.close();repeatQueue.close();}

  // 回读期间运行被取消：独立核验证明保留，但不为迟到结果登记自动上报。
  const cancelled=fixture(t,true,'public');
  const cancelledQueue=new PagePublicationWebhook(cancelled.db,{secret:PAGE_SECRET,logger:()=>{}});
  let cancelledRecords=0;
  const cancelledPublisher=new PagePublications(cancelled.db,async(_url,request)=>{
    if(request?.method==='PUT')return new Response('',{status:201});
    const side=new DatabaseSync(cancelled.db);
    try{side.prepare("UPDATE delivery_goals SET status='rework' WHERE id=?").run(cancelled.goal.id);}finally{side.close();}
    return html(cancelled.bytes);
  },(db,publication,title)=>{cancelledRecords+=1;recordPagePublication(db,publication,title);});
  try {
    assert.equal((await cancelledPublisher.ensure(cancelled.protocol,cancelled.goal.id,cancelled.runId,cancelled.artifact,{...target,visibility:'public'})).state,'verified');
    assert.equal(cancelledRecords,0,'取消后的迟到核验不得新开自动上报');
    assert.equal(cancelledQueue.status().pending,0);
    assert.equal(cancelledPublisher.db.prepare('SELECT COUNT(*) AS n FROM page_verifications').get()!.n,1,'独立回读证明仍然保留');
  }finally{cancelledPublisher.close();cancelledQueue.close();}
});
