import './helpers/isolated-environment.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { MailStore } from '../src/mail.ts';
import { backfillResendAttachments, normalizeResend, syncResend } from '../src/resend-mail.ts';
const mailbox='agent@example.test';
const since='2026-10-01T00:00:00Z';
const row=(n:number)=>({id:`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`,to:[mailbox],from:'sender@example.test',subject:'test',text:`body ${n}`,created_at:`2026-10-01T00:00:${String(n).padStart(2,'0')}Z`,attachments:[]});
test('Resend paginates oldest first, drains backlog and deduplicates across syncs',async()=>{
  const store=new MailStore(':memory:');let details=0;
  const request=async(path:string)=>{
    if(path.includes('html_format')) {details++;return row(Number(path.split('/').at(-1)!.split('?')[0].slice(-12)));}
    return path.includes('after=')?{data:[row(1)],has_more:false}:{data:[row(3),row(2)],has_more:true};
  };
  assert.equal(await syncResend(store,mailbox,since,request,1),1);
  assert.equal(store.list()[0].subject,'test');
  assert.equal(await syncResend(store,mailbox,since,request,1),1);
  assert.equal(await syncResend(store,mailbox,since,request,1),1);
  assert.equal(await syncResend(store,mailbox,since,request,1),0);
  assert.equal(details,3);assert.equal(store.list().length,3);
});
test('Resend failed detail remains retriable and foreign recipient bodies are not fetched',async()=>{
  const store=new MailStore(':memory:');let fail=true;let calls=0;
  const request=async(path:string)=>{
    if(path.includes('html_format')) {calls++;if(fail)throw Error('offline');return row(1);}
    return {data:[{...row(2),to:['other@example.test']},row(1)],has_more:false};
  };
  await assert.rejects(syncResend(store,mailbox,since,request));assert.equal(store.list().length,0);
  fail=false;assert.equal(await syncResend(store,mailbox,since,request),1);assert.equal(calls,2);
});
test('Resend rejects malformed pagination and detail identity before writing',async()=>{
  const store=new MailStore(':memory:');
  await assert.rejects(syncResend(store,mailbox,since,async()=>({data:[],has_more:true})),/empty continuation/);
  await assert.rejects(syncResend(store,mailbox,since,async path=>path.includes('html_format')?row(2):{data:[row(1)],has_more:false}),/detail mismatch/);
  assert.equal(store.list().length,0);
});
test('backfills attachments for mail imported before the queue existed, once',async()=>{
  const store=new MailStore(':memory:');
  const legacy={mailbox,messageId:`resend:${row(1).id}`,from:'sender@example.test',subject:'legacy',date:'2026-10-01T00:00:01Z',text:'old body',
    attachments:[{name:'report.pdf',contentType:'application/pdf',size:12}]};
  const mailId=store.ingest(legacy);
  let details=0;
  const request=async(path:string)=>{
    details++;
    assert.match(path,/html_format=cid$/);
    return {...row(1),attachments:[{id:'00000000-0000-4000-8000-0000000000aa',filename:'report.pdf',
      content_type:'application/pdf',size:12,content_id:'<c1>'}]};
  };
  await backfillResendAttachments(store,mailbox,since,request);
  assert.equal(details,1);
  assert.deepEqual(store.dueResendAttachments(mailbox,since,new Date().toISOString(),10).map(job=>({
    mailId:job.mailId,attachmentId:job.attachmentId,size:job.size,providerEmailId:job.providerEmailId,
  })),[{mailId,attachmentId:'00000000-0000-4000-8000-0000000000aa',size:12,providerEmailId:row(1).id}]);
  const read=store.read(mailId);
  assert.equal(read.body,'old body');
  assert.equal(read.attachments[0].state,'pending');
  assert.equal(read.attachments[0].contentId,'<c1>');
  await backfillResendAttachments(store,mailbox,since,request);
  assert.equal(details,1);
  store.close();
});
test('failed backfill is retried and never marks the mail scanned',async()=>{
  const store=new MailStore(':memory:');
  store.ingest({mailbox,messageId:`resend:${row(2).id}`,from:'sender@example.test',subject:'legacy',
    date:'2026-10-01T00:00:02Z',text:'body',attachments:[{name:'a.bin',size:1}]});
  let calls=0;
  const request=async()=>{calls++;throw Error('offline');};
  await assert.rejects(backfillResendAttachments(store,mailbox,since,request));
  await assert.rejects(backfillResendAttachments(store,mailbox,since,request));
  assert.equal(calls,2);
  assert.equal(store.resendMailsNeedingAttachmentScan(mailbox,since,10).length,1);
  store.close();
});
test('mails already queued are not fetched again by backfill',async()=>{
  const store=new MailStore(':memory:');
  store.ingestResend({...legacyMail(),messageId:`resend:${row(3).id}`},[{name:'a.bin',size:1,attachmentId:'00000000-0000-4000-8000-0000000000bb'}]);
  let calls=0;
  await backfillResendAttachments(store,mailbox,since,async()=>{calls++;return row(3);});
  assert.equal(calls,0);
  store.close();
});
function legacyMail() {
  return {mailbox,from:'sender@example.test',subject:'queued',date:'2026-10-01T00:00:03Z',text:'body',
    attachments:[{name:'a.bin',size:1,attachmentId:'00000000-0000-4000-8000-0000000000bb'}]};
}
test('HTML is never rendered and attachments retain metadata only',()=>{
  const mail=normalizeResend({...row(1),text:null,html:'<script>evil()</script>',attachments:[{filename:'x.txt',size:3,content_type:'text/plain',download_url:'https://untrusted.test'}]},mailbox);
  assert.match(mail.text,/无纯文本/);assert.equal(mail.messageId,`resend:${row(1).id}`);
  assert.deepEqual(mail.attachments,[{name:'x.txt',contentType:'text/plain',size:3}]);
  assert.throws(()=>normalizeResend({...row(1),html:'a'.repeat(1000001)},mailbox),/exceeds limit/);
});
