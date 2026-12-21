import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CloudflareMailPuller, PullError, validatePullConfig, type Requester } from '../src/cloudflare-mail-sync.ts';
import { MailGateway, hashClientCredential, GatewayError } from '../src/cloudflare-mail-worker/gateway.ts';
import { MemoryGatewayStore, MemoryRawObjectStore } from '../src/cloudflare-mail-worker/memory.ts';
import { handleGatewayRequest } from '../src/cloudflare-mail-worker/worker.ts';
import { MailStore } from '../src/mail.ts';

const mailbox='agent@example.test',bearer='synthetic-credential-abcdefghijklmnopqrstuvwxyz-123456',pepper='synthetic-pepper-abcdefghijklmnopqrstuvwxyz-123456';
const raw=new TextEncoder().encode('From: a@example.test\r\nDate: Tue, 1 Jan 2030 00:00:00 +0000\r\nMessage-ID: <pull@example.test>\r\nSubject: Synthetic\r\n\r\nTest body');
async function setup() {
  const root=mkdtempSync(join(tmpdir(),'cf-pull-'));const state=join(root,'state'),inbox=join(root,'inbox'),db=join(root,'mail.db');
  const store=new MemoryGatewayStore(),objects=new MemoryRawObjectStore();
  const gateway=new MailGateway(store,objects,{mailbox,maxRawBytes:5_000_000,claimLimit:1,initialLeaseSeconds:120,maxLeaseSeconds:120,maxLeaseLifetimeSeconds:240,apiBodyMaxBytes:16384},
    {activeCredentialVersion:'v1',credentialPeppers:{v1:pepper},claimTokenPepper:pepper+'claim'});
  store.addClient({clientId:'windows',credentialHash:await hashClientCredential('windows',bearer,pepper,'v1'),credentialVersion:'v1',mailboxScope:mailbox,
    scopes:['claim','read','status','ack'],enabled:true,notBefore:null,expiresAt:null});
  await gateway.ingest({envelopeRecipient:mailbox,raw:new ReadableStream({start(c){c.enqueue(raw);c.close();}}),rawSize:raw.length});
  const calls:string[]=[];
  const request:Requester=async(path,method,body,extra)=>{
    calls.push(`${method} ${path}`);
    try {
      const result=await handleGatewayRequest(new Request(`https://gateway.example.test${path}`,{method,
        headers:{authorization:`Bearer ${bearer}`,'x-gateway-client':'windows',...extra},body:body===undefined?undefined:JSON.stringify(body)}),gateway,mailbox);
      if(!result.ok) throw new PullError(`HTTP_${result.status}`);
      return new Uint8Array(await result.arrayBuffer());
    } catch(e) { if(e instanceof GatewayError) throw new PullError(`HTTP_${e.status}`);throw e; }
  };
  const options={stateDir:state,inbox,db,mailbox,clientId:'windows',url:'https://gateway.example.test',request};
  return {root,state,inbox,db,calls,request,options};
}

test('Windows pull normalizes, commits MailStore, ACKs and leaves no raw or credentials in journal',async()=>{
  const f=await setup();const p=new CloudflareMailPuller(f.options);
  try {
    const result=await p.once();assert.equal(result.status,'acked');
    const db=new DatabaseSync(f.db,{readOnly:true});
    assert.equal(db.prepare('SELECT body FROM mail_messages WHERE id=?').get(result.mailId!)?.body,'Test body');db.close();
    assert.equal((await p.once()).status,'empty');
    assert.equal(readdirSync(f.inbox).length,1);
    assert.equal(readdirSync(f.state).some(x=>x.startsWith('raw-')),false);
    const journal=new DatabaseSync(join(f.state,'pull.db'),{readOnly:true});const text=JSON.stringify(journal.prepare('SELECT * FROM state').all());journal.close();
    assert.ok(!text.includes(bearer));assert.ok(!text.includes('claimToken'));
  } finally {p.close();}
});
test('ACK response loss reconciles on restart without repeating the mutation',async()=>{
  const f=await setup();let lost=false;
  const request:Requester=async(...args)=>{const result=await f.request(...args);if(args[0].endsWith('/ack')&&!lost){lost=true;throw new PullError('NETWORK_UNKNOWN');}return result;};
  let p=new CloudflareMailPuller({...f.options,request});
  await assert.rejects(p.once(),/NETWORK_UNKNOWN/);p.close();
  p=new CloudflareMailPuller({...f.options,request});
  try {assert.equal((await p.once()).status,'acked_reconciled');assert.equal(f.calls.filter(x=>x.endsWith('/ack')).length,1);}finally{p.close();}
});
test('claim response loss reconciles committed operation before exact replay',async()=>{
  const f=await setup();let lost=false;
  const request:Requester=async(...args)=>{const result=await f.request(...args);if(args[0].endsWith('/claims')&&!lost){lost=true;throw new PullError('NETWORK_UNKNOWN');}return result;};
  let p=new CloudflareMailPuller({...f.options,request});await assert.rejects(p.once(),/NETWORK_UNKNOWN/);p.close();
  p=new CloudflareMailPuller({...f.options,request});
  try {assert.equal((await p.once()).status,'acked');assert.match(f.calls[1],/^GET \/v1\/operations\//);}finally{p.close();}
});
test('unknown unrecorded claim stops; a 404 is not permission to create another operation',async()=>{
  const f=await setup();let attempts=0;
  const request:Requester=async(...args)=>{if(args[0].endsWith('/claims')){attempts++;throw new PullError('NETWORK_UNKNOWN');}return f.request(...args);};
  const p=new CloudflareMailPuller({...f.options,request});
  try {await assert.rejects(p.once(),/NETWORK_UNKNOWN/);await assert.rejects(p.once(),/HTTP_404/);assert.equal(attempts,1);}finally{p.close();}
});
test('corrupt raw never publishes or ACKs',async()=>{
  const f=await setup();const request:Requester=async(...args)=>args[0].endsWith('/raw')?new Uint8Array([1,2]):f.request(...args);
  const p=new CloudflareMailPuller({...f.options,request});
  try {await assert.rejects(p.once(),/RAW_INTEGRITY/);assert.equal(readdirSync(f.inbox).length,0);assert.ok(!f.calls.some(x=>x.endsWith('/ack')));}finally{p.close();}
});
test('same Message-ID with conflicting database content cannot be ACKed',async()=>{
  const f=await setup();const mail=new MailStore(f.db);
  mail.ingest({mailbox,messageId:'<pull@example.test>',from:'a@example.test',date:'2030-01-01T00:00:00Z',subject:'Synthetic',text:'different'});mail.close();
  const p=new CloudflareMailPuller(f.options);
  try {await assert.rejects(p.once(),/LOCAL_CONTENT_CONFLICT/);assert.ok(!f.calls.some(x=>x.endsWith('/ack')));}finally{p.close();}
});
test('parallel synchronizers cannot operate on the same journal simultaneously',async()=>{
  const f=await setup();let release!:()=>void;let entered!:()=>void;
  const gate=new Promise<void>(r=>release=r),ready=new Promise<void>(r=>entered=r);
  const request:Requester=async(...args)=>{entered();await gate;return f.request(...args);};
  const p=new CloudflareMailPuller({...f.options,request}),second=new CloudflareMailPuller(f.options);
  const run=p.once();await ready;
  try {await assert.rejects(second.once(),/SYNC_ALREADY_RUNNING/);release();await run;}finally{release();p.close();second.close();}
});
test('credential transport requires HTTPS origin and both Access and inner credentials',()=>{
  const config={url:'https://gateway.example.test',mailbox,clientId:'windows',bearer,accessId:'id',accessSecret:'secret'};
  validatePullConfig(config);
  for(const url of ['http://gateway.example.test','https://user:pass@gateway.example.test','https://gateway.example.test/path']) assert.throws(()=>validatePullConfig({...config,url}));
  assert.throws(()=>validatePullConfig({...config,accessSecret:''}));
});
