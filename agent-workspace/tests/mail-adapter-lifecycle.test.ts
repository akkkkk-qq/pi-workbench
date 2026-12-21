import './helpers/isolated-environment.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MailStore, registerMail } from '../src/mail.ts';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

test('API receiver without JSON inbox starts syncing and reports its configured mode',async()=>{
  const store=new MailStore(':memory:');
  const tools=new Map<string,any>();let calls=0;
  const pi={registerTool:(tool:any)=>tools.set(tool.name,tool)} as unknown as ExtensionAPI;
  const stop=registerMail(pi,{db:':memory:',store,background:true,account:'agent@example.test',mode:'resend_api',
    sync:async()=>{calls++;return [];},send:async()=>({messageIds:[1]})});
  try {
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(calls,1);
    const status=JSON.parse((await tools.get('mail_status').execute()).content[0].text);
    assert.equal(status.mode,'resend_api');
    assert.equal(status.sync[0].mode,'resend_api');assert.equal(status.sync[0].error,null);
    const listing=(await tools.get('mail_list').execute('',{})).content[0].text;
    assert.equal(JSON.parse(listing.slice(listing.indexOf('{'))).receiverConfigured,true);
  } finally {await stop();}
});

test('mail_list waits for a new message matching the verified mailbox, sender address and time',async()=>{
  const store=new MailStore(':memory:');
  type ListTool={name:string;execute:(id:string,params:Record<string,unknown>,signal?:AbortSignal)=>Promise<{content:{text:string}[]}>};
  const tools=new Map<string,ListTool>();
  const pi={registerTool:(tool:ListTool)=>tools.set(tool.name,tool)} as unknown as ExtensionAPI;
  const message={mailbox:'agent@example.test',from:'Service <verify@service.example>',subject:'Verify new account',
    text:'synthetic verification message',date:'2026-11-14T08:01:00Z'};
  store.ingest({...message,messageId:'old',date:'2026-11-14T07:59:59Z'});
  store.ingest({...message,messageId:'other-mailbox',mailbox:'other@example.test'});
  store.ingest({...message,messageId:'other-sender',from:'"verify@service.example" <wrong@example.test>'});
  store.ingest({...message,messageId:'other-subject',subject:'Newsletter'});
  const stop=registerMail(pi,{db:':memory:',store,background:true,mode:'resend_api',account:message.mailbox,
    sync:async()=>[],send:async()=>({messageIds:[1]})});
  const list=tools.get('mail_list')!;
  const match={mailbox:'agent@example.test',sender:'verify@service.example',since:'2026-11-14T16:00:00+08:00',
    subject:'Verify new account'};
  let stopping:Promise<void>|undefined;
  try {
    const pending=list.execute('',{match:{...match,wait_seconds:3}});
    const id=store.ingest({...message,messageId:'current'});
    const {content:[{text}]}=await pending;
    const result=JSON.parse(text.slice(text.indexOf('{')));
    assert.deepEqual(result.messages.map((row:{id:string})=>row.id),[id]);
    assert.equal(result.timedOut,false);
    assert.ok(!text.includes(message.text));

    const discovery=await list.execute('',{match:{since:match.since,subject:match.subject}});
    const summary=discovery.content[0].text;
    const candidates=JSON.parse(summary.slice(summary.indexOf('{'))).messages;
    assert.deepEqual(new Set(candidates.map((row:{id:string})=>row.id)),
      new Set([id,store.ingest({...message,messageId:'other-sender'})]));

    const abort=new AbortController();
    const waiting=list.execute('',{match:{...match,subject:'Not here',wait_seconds:90}},abort.signal);
    abort.abort();
    await assert.rejects(waiting,{name:'AbortError'});

    const waitingAtReload=list.execute('',{match:{...match,subject:'Not here',wait_seconds:90}});
    stopping=stop();
    await assert.rejects(waitingAtReload,{name:'AbortError'});
  } finally {await (stopping??stop());}
});

test('attachment failures stay separate from mail sync health and notifications',async()=>{
  const store=new MailStore(':memory:');
  type Tool={name:string;execute:(id:string,params:Record<string,unknown>)=>Promise<{content:{text:string}[];isError?:boolean}>};
  const tools=new Map<string,Tool>();let sent=0;
  const pi={registerTool:(tool:Tool)=>tools.set(tool.name,tool)} as unknown as ExtensionAPI;
  const stop=registerMail(pi,{db:':memory:',store,background:true,account:'agent@example.test',mode:'resend_api',
    attachmentRoot:'C:/controlled/attachments',sync:async()=>[],syncAttachments:async()=>{throw Error('disk full')},
    send:async()=>({messageIds:[++sent]})});
  try {
    store.ingest({mailbox:'agent@example.test',messageId:'m1',from:'a@example.test',subject:'hi',
      date:'2026-11-14T08:00:00Z',text:'body'});
    await new Promise(resolve=>setImmediate(resolve));
    await new Promise(resolve=>setImmediate(resolve));
    const listing=await tools.get('mail_list')!.execute('',{});
    assert.equal(listing.isError,false);
    const status=JSON.parse((await tools.get('mail_status')!.execute('',{})).content[0].text);
    assert.deepEqual(status.errors,[]);
    assert.deepEqual(status.attachments,{root:'C:/controlled/attachments',states:[],
      errors:['Resend 附件队列处理失败；下一轮重试']});
    assert.equal(sent,1);
  } finally {await stop();}
});

for(const localInbox of [false,true]) for(const failures of [1,2]) {
  test(`API receiver clears ${failures} failed syncs after recovery without accumulating errors, inbox=${localInbox}`,async t=>{
    t.mock.timers.enable({apis:['setInterval']});
    const inbox=localInbox?mkdtempSync(join(tmpdir(),'mail-sync-recovery-')):undefined;
    const store=new MailStore(':memory:');
    type Tool={name:string;execute:(id:string,params:Record<string,unknown>)=>Promise<{content:{text:string}[];isError?:boolean}>};
    const tools=new Map<string,Tool>();let calls=0;
    const pi={registerTool:(tool:Tool)=>tools.set(tool.name,tool)} as unknown as ExtensionAPI;
    const failure='Resend 同步失败（网络或数据格式）';
    const stop=registerMail(pi,{db:':memory:',store,inbox,background:true,account:'agent@example.test',mode:'resend_api',
      sync:async()=>++calls<=failures?[failure]:[],send:async()=>({messageIds:[1]})});
    try {
      for(let attempt=0;attempt<=failures;attempt++) {
        if(attempt) t.mock.timers.tick(60000);
        await new Promise(resolve=>setImmediate(resolve));
        assert.equal(calls,attempt+1);
        const listing=await tools.get('mail_list')!.execute('',{});
        const text=listing.content[0].text;
        const result=JSON.parse(text.slice(text.indexOf('{')));
        const failed=attempt<failures;
        assert.equal(listing.isError,failed);
        assert.deepEqual(result.errors,failed?[failure]:[]);
        const status=JSON.parse((await tools.get('mail_status')!.execute('',{})).content[0].text);
        assert.deepEqual(status.errors,result.errors);
        assert.equal(status.sync[0].error,failed?failure:null);
      }
    } finally {await stop();if(inbox)rmSync(inbox,{recursive:true,force:true});}
  });
}
