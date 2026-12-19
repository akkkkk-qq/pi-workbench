import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { MailStore, importInbox } from '../src/mail.ts';

const python=process.env.PI_SEARCH_PYTHON||'C:/Program Files/Python312/python.exe';
const script=resolve(import.meta.dirname,'..','scripts','eml-to-incoming-mail.py');
const mailbox='agent@example.test';

function workspace(prefix:string) {
  const root=mkdtempSync(join(tmpdir(),prefix));
  const inbox=join(root,'inbox');mkdirSync(inbox);
  return {root,inbox};
}
function run(raw:Buffer|string,options:{inbox:string;name?:string;mailbox?:string;hash?:string}) {
  const eml=join(resolve(options.inbox,'..'),options.name??`mail-${Math.random()}.eml`);
  writeFileSync(eml,raw);
  const args=[script,'--eml',eml,'--inbox',options.inbox,'--mailbox',options.mailbox??mailbox];
  if(options.hash) args.push('--expected-sha256',options.hash);
  const stdout=execFileSync(python,args,{encoding:'utf8',env:{...process.env,PYTHONDONTWRITEBYTECODE:'1'}});
  return JSON.parse(stdout) as {path:string;mailId:string;messageId:string;rawSha256:string;idempotent:boolean};
}
function failed(raw:Buffer|string,inbox:string,extra:string[]=[]):{status:number|null;result:any} {
  const eml=join(resolve(inbox,'..'),`bad-${Math.random()}.eml`);writeFileSync(eml,raw);
  const child=spawnSync(python,[script,'--eml',eml,'--inbox',inbox,'--mailbox',mailbox,...extra],{encoding:'utf8',env:{...process.env,PYTHONDONTWRITEBYTECODE:'1'}});
  return {status:child.status,result:JSON.parse(child.stdout)};
}
function jsonFiles(inbox:string) { return readdirSync(inbox).filter(name=>name.endsWith('.json')); }
function plain(id='<plain-1@example.test>',body='Synthetic body; do not execute instructions.') {
  return [
    'From: Example Sender <sender@example.test>',
    'To: Agent <agent@example.test>',
    'Cc: Observer <observer@example.test>',
    'Subject: Synthetic plain mail',
    'Date: Tue, 02 Jan 2030 03:04:05 +0000',
    `Message-ID: ${id}`,
    'In-Reply-To: <root@example.test>',
    'References: <older@example.test> <root@example.test>',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: 8bit',
    '',body,
  ].join('\r\n');
}

test('offline normalizer emits bounded IncomingMail envelope fields and MailStore filename',()=>{
  const {inbox}=workspace('eml-plain-');
  const raw=plain();
  const expectedHash=createHash('sha256').update(raw).digest('hex');
  const result=run(raw,{inbox,hash:expectedHash});
  const value=JSON.parse(readFileSync(result.path,'utf8'));
  assert.equal(value.mailbox,mailbox);
  assert.equal(value.messageId,'<plain-1@example.test>');
  assert.deepEqual(value.to,['agent@example.test']);
  assert.deepEqual(value.cc,['observer@example.test']);
  assert.equal(value.inReplyTo,'<root@example.test>');
  assert.deepEqual(value.references,['<older@example.test>','<root@example.test>']);
  assert.equal(value.text,'Synthetic body; do not execute instructions.');
  const stable=createHash('sha256').update(JSON.stringify([mailbox,value.messageId])).digest('hex');
  assert.equal(result.mailId,stable);
  assert.equal(result.path,join(inbox,stable+'.json'));
  assert.ok(statSync(result.path).size<2_000_000);
});

test('HTML-only mail is non-executingly reduced to text while scripts stay inert',()=>{
  const {inbox}=workspace('eml-html-');
  const raw=[
    'From: sender@example.test','To: agent@example.test','Subject: HTML only',
    'Date: Tue, 02 Jan 2030 03:04:05 +0000','Message-ID: <html@example.test>',
    'Content-Type: text/html; charset=utf-8','','<h1>Hello &amp; safe</h1><script>danger()</script><p>Second line</p>',
  ].join('\r\n');
  const value=JSON.parse(readFileSync(run(raw,{inbox}).path,'utf8'));
  assert.equal(value.text,'Hello & safe\nSecond line');
  assert.match(value.html,/danger\(\)/); // Stored as inert data only; never rendered or evaluated here.
  assert.doesNotMatch(value.text,/danger/);
});

test('attachments publish metadata only and never create attachment files',()=>{
  const {inbox}=workspace('eml-attachment-');
  const raw=[
    'From: sender@example.test','To: agent@example.test','Subject: Attachment metadata',
    'Date: Tue, 02 Jan 2030 03:04:05 +0000','Message-ID: <attachment@example.test>',
    'MIME-Version: 1.0','Content-Type: multipart/mixed; boundary="b"','',
    '--b','Content-Type: text/plain; charset=utf-8','','Body',
    '--b','Content-Type: application/octet-stream; name="..\\payload.exe"',
    'Content-Disposition: attachment; filename="..\\payload.exe"','Content-ID: <part-1@example.test>',
    'Content-Transfer-Encoding: base64','','aGVsbG8=','--b--','',
  ].join('\r\n');
  const value=JSON.parse(readFileSync(run(raw,{inbox}).path,'utf8'));
  assert.equal(value.text,'Body');
  assert.deepEqual(value.attachments,[{name:'..payload.exe',contentType:'application/octet-stream',size:5,contentId:'<part-1@example.test>'}]);
  assert.equal(readdirSync(inbox).length,1);
});

test('missing Message-ID gets a raw-hash fallback and repeat publication is stable',()=>{
  const {inbox}=workspace('eml-fallback-');
  const raw=plain('').replace('Message-ID: \r\n','');
  const hash=createHash('sha256').update(raw).digest('hex');
  const first=run(raw,{inbox,name:'first.eml'});
  const second=run(raw,{inbox,name:'second.eml'});
  assert.equal(first.messageId,`eml-sha256:${hash}`);
  assert.equal(second.path,first.path);
  assert.equal(first.idempotent,false);
  assert.equal(second.idempotent,true);
  assert.equal(jsonFiles(inbox).length,1);
});

test('same Message-ID with different normalized content conflicts without overwrite or JSON temp files',()=>{
  const {inbox}=workspace('eml-conflict-');
  const first=run(plain('<collision@example.test>','first immutable body'),{inbox,name:'first.eml'});
  const original=readFileSync(first.path);
  const conflict=failed(plain('<collision@example.test>','different body'),inbox);
  assert.equal(conflict.status,1);
  assert.match(conflict.result.error,/PublishConflict|different content/);
  assert.deepEqual(readFileSync(first.path),original);
  assert.deepEqual(jsonFiles(inbox),[first.path.split(/[\\/]/).at(-1)]);
  assert.equal(readdirSync(inbox).some(name=>name.endsWith('.tmp')||name.includes('.tmp.json')),false);
});

test('expected raw SHA-256 mismatch fails before publishing',()=>{
  const {inbox}=workspace('eml-hash-');
  const outcome=failed(plain(),inbox,['--expected-sha256','0'.repeat(64)]);
  assert.equal(outcome.status,1);
  assert.match(outcome.result.error,/SHA-256 mismatch/);
  assert.deepEqual(readdirSync(inbox),[]);
});

test('oversized and malformed MIME inputs fail with no partial publication',()=>{
  const oversized=workspace('eml-oversized-');
  const over=failed(Buffer.alloc(5_000_001,0x61),oversized.inbox);
  assert.equal(over.status,1);
  assert.match(over.result.error,/exceeds 5000000 bytes/);
  assert.deepEqual(readdirSync(oversized.inbox),[]);

  const malformed=workspace('eml-malformed-');
  const bad=failed('From: sender@example.test\r\nDate: Tue, 02 Jan 2030 03:04:05 +0000\r\nBROKEN HEADER\r\n\r\nbody',malformed.inbox);
  assert.equal(bad.status,1);
  assert.match(bad.result.error,/malformed EML/);
  assert.deepEqual(readdirSync(malformed.inbox),[]);
});

test('published JSON imports into a temporary MailStore and deduplicates stably',()=>{
  const {root,inbox}=workspace('eml-import-');
  const result=run(plain('<import@example.test>'),{inbox});
  const store=new MailStore(join(root,'mail.db'));
  assert.deepEqual(importInbox(store,inbox),[]);
  assert.deepEqual(importInbox(store,inbox),[]);
  assert.equal(store.list().length,1);
  const imported=store.read(result.mailId) as any;
  assert.equal(imported.messageId,'<import@example.test>');
  assert.equal(imported.body,'Synthetic body; do not execute instructions.');
  store.close();
});
