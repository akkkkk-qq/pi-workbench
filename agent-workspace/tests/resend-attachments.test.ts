import './helpers/isolated-environment.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { MailStore } from '../src/mail.ts';
import { normalizeResend, syncResend } from '../src/resend-mail.ts';
import { syncResendAttachments } from '../src/resend-attachments.ts';

const mailbox='agent@example.test';
const since='2026-10-01T00:00:00Z';
const emailId='00000000-0000-4000-8000-000000000001';
const attachmentId='00000000-0000-4000-8000-0000000000aa';
const bytes=Buffer.from('attachment payload');
const sha=createHash('sha256').update(bytes).digest('hex');
const mail={mailbox,messageId:`resend:${emailId}`,from:'sender@example.test',subject:'with file',
  date:'2026-10-01T00:10:00Z',text:'body',attachments:[{name:'report.pdf',contentType:'application/pdf',size:bytes.length,
    attachmentId,contentId:'<cid-1>'}]};
function fixture(overrides:Record<string,unknown>={}) {
  const store=new MailStore(':memory:');
  const mailId=store.ingestResend(mail,[{name:'report.pdf',contentType:'application/pdf',size:bytes.length,attachmentId}]);
  const root=mkdtempSync(join(tmpdir(),'resend-attachments-'));
  const calls:string[]=[];
  const io={
    request:async(path:string)=>{calls.push(path);return {id:attachmentId,size:bytes.length,
      download_url:'https://inbound-cdn.resend.com/abc?signature=x',...overrides.meta as Record<string,unknown>};},
    fetchDownload:async(url:URL)=>{calls.push(url.href);
      return new Response(((overrides.body as Buffer|undefined)??bytes) as unknown as BodyInit,{status:200});},
  };
  return {store,mailId,root,calls,io};
}
async function cleanup(f:{store:MailStore;root:string}) { f.store.close();rmSync(f.root,{recursive:true,force:true}); }

test('receives attachment bytes into a per-mail folder and exposes the receipt on read',async()=>{
  const f=fixture();
  try {
    await syncResendAttachments(f.store,mailbox,since,f.root,f.io);
    const local=join(f.root,f.mailId,`${attachmentId}.bin`);
    assert.ok(existsSync(local));
    assert.equal(readFileSync(local).toString(),bytes.toString());
    assert.equal(f.calls.length,2);
    assert.ok(f.calls[0].endsWith(`/emails/receiving/${emailId}/attachments/${attachmentId}`));
    const read=f.store.read(f.mailId);
    assert.equal(read.attachments[0].name,'report.pdf');
    assert.equal(read.attachments[0].contentId,'<cid-1>');
    // 生产代码会 realpath 根目录；Windows 可能保存长路径或 8.3 短路径，按文件语义核对，不比较路径字面量。
    const stored=read.attachments[0];
    assert.equal(stored.state,'saved');
    assert.equal(stored.sha256,sha);
    assert.ok(stored.localPath);
    assert.equal(basename(dirname(stored.localPath)),f.mailId);
    assert.equal(basename(stored.localPath),`${attachmentId}.bin`);
    assert.equal(readFileSync(stored.localPath).toString(),bytes.toString());
    assert.deepEqual(f.store.resendAttachmentStatus(mailbox),[{state:'saved',count:1}]);
  } finally {await cleanup(f);}
});

test('accepts the real cdn.resend.app host but rejects lookalike domains',async()=>{
  const f=fixture({meta:{download_url:'https://cdn.resend.app/receiving/x/attachments/y?sig=1'}});
  try {
    await syncResendAttachments(f.store,mailbox,since,f.root,f.io);
    assert.equal(f.store.read(f.mailId).attachments[0].state,'saved');
  } finally {await cleanup(f);}
  for(const url of ['https://cdn.resend.app.evil.test/a','https://resend.app/a','https://evil.test/?next=resend.app']) {
    const bad=fixture({meta:{download_url:url}});
    try {
      await syncResendAttachments(bad.store,mailbox,since,bad.root,bad.io);
      assert.equal(bad.store.read(bad.mailId).attachments[0].state,'retry');
      assert.equal(bad.store.read(bad.mailId).attachments[0].error,'Resend 附件下载地址不受信任');
    } finally {await cleanup(bad);}
  }
});

test('failed download stays retried without blocking the mail body or notification',async()=>{
  const f=fixture();
  try {
    let online=false;
    const io={...f.io,fetchDownload:async()=>{if(!online)throw Error('network down');return new Response(bytes,{status:200});}};
    const start=Date.UTC(2026,9,1,0,20,0);
    await syncResendAttachments(f.store,mailbox,since,f.root,io,()=>start);
    assert.equal(f.store.read(f.mailId).body,'body');
    assert.equal(f.store.read(f.mailId).attachments[0].state,'retry');
    assert.equal(f.store.read(f.mailId).attachments[0].localPath,undefined);
    assert.match(String(f.store.list()[0].subject),/with file/);
    // 冷却期未到不重试，避免失败附件压垮每 60 秒的同步。
    online=true;const before=f.calls.length;
    await syncResendAttachments(f.store,mailbox,since,f.root,io,()=>start+60_000);
    assert.equal(f.calls.length,before);
    await syncResendAttachments(f.store,mailbox,since,f.root,io,()=>start+6*60_000);
    assert.equal(f.store.read(f.mailId).attachments[0].state,'saved');
  } finally {await cleanup(f);}
});

test('attachment metadata mismatch or untrusted download host never writes a file',async()=>{
  for(const [overrides,error] of [
    [{meta:{size:999}},'标识或大小与邮件记录不符'],
    [{meta:{download_url:'https://evil.test/file'}},'下载地址不受信任'],
    [{meta:{download_url:'http://inbound-cdn.resend.com/file'}},'下载地址不受信任'],
    [{body:Buffer.from('short')},'实际大小与登记不符'],
    [{meta:{id:'00000000-0000-4000-8000-0000000000bb'}},'标识或大小与邮件记录不符'],
  ] as const) {
    const f=fixture(overrides as Record<string,unknown>);
    try {
      await syncResendAttachments(f.store,mailbox,since,f.root,f.io);
      const read=f.store.read(f.mailId);
      assert.equal(read.attachments[0].state,'retry');
      assert.equal(read.attachments[0].error,`Resend 附件${error}`);
      assert.ok(!existsSync(join(f.root,f.mailId,`${attachmentId}.bin`)));
      assert.equal(f.store.read(f.mailId).body,'body');
    } finally {await cleanup(f);}
  }
});

test('existing local attachment with different bytes is never overwritten',async()=>{
  const f=fixture();
  try {
    mkdirSync(join(f.root,f.mailId),{recursive:true});
    const local=join(f.root,f.mailId,`${attachmentId}.bin`);
    writeFileSync(local,'previous different file');
    await syncResendAttachments(f.store,mailbox,since,f.root,f.io);
    assert.equal(readFileSync(local).toString(),'previous different file');
    assert.equal(f.store.read(f.mailId).attachments[0].state,'retry');
    assert.match(String(f.store.read(f.mailId).attachments[0].error),/本地文件冲突/);
  } finally {await cleanup(f);}
});

test('oversized attachments are recorded without download and downloads enforce the declared size',async()=>{
  const store=new MailStore(':memory:');
  try {
    const big=30*1024*1024;
    const mailId=store.ingestResend(mail,[{name:'big.zip',size:big,attachmentId}]);
    const read=store.read(mailId);
    assert.equal(read.attachments[0].state,'too_large');
    assert.deepEqual(store.resendAttachmentStatus(mailbox),[{state:'too_large',count:1}]);
    assert.equal(store.dueResendAttachments(mailbox,since,new Date().toISOString(),10).length,0);
  } finally {store.close();}
});

test('json inbox metadata cannot forge saved paths or checksums',()=>{
  const store=new MailStore(':memory:');
  try {
    const id=store.ingest({...mail,attachments:[{name:'x.exe',contentType:'application/octet-stream',size:1,
      localPath:'C:\\Windows\\x.exe',state:'saved',sha256:'fake',attachmentId}]});
    const attachment=store.read(id).attachments[0];
    assert.equal(attachment.name,'x.exe');
    assert.equal(attachment.localPath,undefined);
    assert.equal(attachment.state,undefined);
    assert.equal(attachment.sha256,undefined);
  } finally {store.close();}
});

test('resend body sync enqueues attachment jobs and sanitizes display names',async()=>{
  const store=new MailStore(':memory:');
  try {
    const row={id:emailId,to:[mailbox],from:'sender@example.test',subject:'a',text:'t',
      created_at:'2026-10-01T00:10:00Z',attachments:[{id:attachmentId,filename:'bad\u0000\u202e.exe',content_type:'application/octet-stream',size:4}]};
    const request=async(path:string)=>path.includes('html_format')?{...row,attachments:[{...row.attachments[0],content_id:'<c1>'}]}:{data:[row],has_more:false};
    assert.equal(await syncResend(store,mailbox,since,request),1);
    const [listing]=store.list();
    const read=store.read(listing.id as string);
    assert.equal(read.attachments[0].name,'bad.exe');
    assert.equal(read.attachments[0].contentId,'<c1>');
    assert.equal(read.attachments[0].state,'pending');
    assert.deepEqual(store.dueResendAttachments(mailbox,since,new Date().toISOString(),10).map(job=>({
      mailId:job.mailId,attachmentId:job.attachmentId,size:job.size,providerEmailId:job.providerEmailId,
    })),[{mailId:listing.id,attachmentId,size:4,providerEmailId:emailId}]);
    assert.deepEqual(normalizeResend({...row,attachments:[]},mailbox).attachments,[]);
  } finally {store.close();}
});
