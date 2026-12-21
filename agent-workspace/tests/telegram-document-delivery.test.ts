import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { sendVerifiedTelegramDocument, sendVerifiedTelegramPage } from '../src/telegram-document-delivery.ts';
import {DeliveryNotSentError,DeliveryOutcomeUnknownError} from '../src/delivery-contract.mjs';
import {GoalEvents,deliveryFailureState} from '../src/goal-events.ts';

test('document delivery checks current artifact bytes and requires a real file message receipt', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'telegram-document-'));
  const path = join(dir, 'report.md');
  const data = Buffer.from('# report\n');
  writeFileSync(path, data);
  writeFileSync(join(dir, 'telegram.json'), JSON.stringify({ profiles: { default: { botToken: 'synthetic-token', allowedUserId: 123 } } }));
  const artifact = { path, size: data.length, modifiedAt: new Date().toISOString(), sha256: createHash('sha256').update(data).digest('hex') };
  let sends = 0;
  const send = (async (_url: string | URL | Request, options?: RequestInit) => {
    sends++;
    const body = options?.body as FormData;
    assert.equal(body.get('chat_id'), '123');
    assert.equal((body.get('document') as File).name, 'report.md');
    return new Response(JSON.stringify({ ok: true, result: { message_id: 42, chat:{id:123}, document: { file_name: 'report.md', file_size: data.length } } }), { status: 200 });
  }) as typeof fetch;
  const receipt = await sendVerifiedTelegramDocument(dir, artifact, 'report', send);
  assert.deepEqual(receipt, { channel: 'telegram', target: JSON.stringify({ chatId: 123 }), messageId: '42', fileName: 'report.md', sha256: artifact.sha256, fileSize: data.length });
  assert.equal(sends, 1);
  writeFileSync(path, '# changed\n');
  await assert.rejects(sendVerifiedTelegramDocument(dir, artifact, 'report', send), /验收产物不一致/);
  assert.equal(sends, 1, 'changed file never reaches transport');
});

test('异常附件响应保留未知投递且不能开启重试，只有明确拒绝才算未发送',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'telegram-ack-')),path=join(dir,'report.md'),data=Buffer.from('# report\n');
  writeFileSync(path,data);
  writeFileSync(join(dir,'telegram.json'),JSON.stringify({profiles:{default:{botToken:'synthetic-token',allowedUserId:123}}}));
  const artifact={path,size:data.length,modifiedAt:'',sha256:createHash('sha256').update(data).digest('hex')};
  const events=new GoalEvents(join(dir,'outbox.db'));
  try {
    const malformed=[{},null,[],{ok:'true'},{ok:1},{ok:false},{ok:false,error_code:400},{ok:false,error_code:'400',description:'Bad Request'}];
    for(const [index,response] of malformed.entries()){
      const id=events.enqueue(`goal-${index}`,'run','accepted','delivery'),claim=events.claim(id)!;
      const send=(async()=>new Response(JSON.stringify(response),{status:200})) as typeof fetch;
      let failure:unknown;
      try{await sendVerifiedTelegramDocument(dir,artifact,'report',send);}catch(error){failure=error;}
      assert.ok(failure instanceof DeliveryOutcomeUnknownError,JSON.stringify(response));
      events.finish(claim,deliveryFailureState(failure),{error:String(failure)});
      assert.equal(events.status(`goal-${index}`)[0].state,'unknown');
      assert.equal(events.retryKnownUnsentDelivery(id),false);
      assert.equal(events.claim(id),undefined);
    }
    const send=(async()=>new Response(JSON.stringify({ok:false,error_code:400,description:'Bad Request'}),{status:400})) as typeof fetch;
    await assert.rejects(sendVerifiedTelegramDocument(dir,artifact,'report',send),error=>error instanceof DeliveryNotSentError&&deliveryFailureState(error)==='failed');
  }finally{events.close();}
});

test('附件成功回执必须包含与配对用户一致的真实聊天目标',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'telegram-target-')),path=join(dir,'report.md'),data=Buffer.from('# report\n');
  writeFileSync(path,data);
  writeFileSync(join(dir,'telegram.json'),JSON.stringify({profiles:{default:{botToken:'synthetic-token',allowedUserId:123}}}));
  const artifact={path,size:data.length,modifiedAt:'',sha256:createHash('sha256').update(data).digest('hex')};
  for(const chat of [undefined,{id:999},{id:'123'}]){
    const send=(async()=>new Response(JSON.stringify({ok:true,result:{message_id:42,chat,document:{file_name:'report.md',file_size:data.length}}}),{status:200})) as typeof fetch;
    await assert.rejects(sendVerifiedTelegramDocument(dir,artifact,'report',send),DeliveryOutcomeUnknownError);
  }
});

test('incomplete Telegram document ACK stays uncertain', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'telegram-document-'));
  const path = join(dir, 'report.md');
  const data = Buffer.from('# report\n');
  writeFileSync(path, data);
  writeFileSync(join(dir, 'telegram.json'), JSON.stringify({ profiles: { default: { botToken: 'synthetic-token', allowedUserId: 123 } } }));
  const artifact = { path, size: data.length, modifiedAt: '', sha256: createHash('sha256').update(data).digest('hex') };
  const send = (async () => new Response(JSON.stringify({ ok: true, result: { message_id: 42 } }), { status: 200 })) as typeof fetch;
  await assert.rejects(sendVerifiedTelegramDocument(dir, artifact, 'report', send), /文件回执不完整/);
});

test('sendVerifiedTelegramDocument 与 sendVerifiedTelegramPage 在 readFileSync 失败时抛 DeliveryNotSentError 且不发网', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'telegram-read-fail-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'telegram.json'), JSON.stringify({ profiles: { default: { botToken: 'synthetic-token', allowedUserId: 123 } } }));
  const missingPath = join(dir, 'missing.html');
  const dirPath = join(dir, 'unreadable-dir.html');
  mkdirSync(dirPath, { recursive: true });
  const data = Buffer.from('<html>ok</html>');
  const sha256 = createHash('sha256').update(data).digest('hex');
  const publication = {
    id: 'pub-1',
    goal_id: 'goal-1',
    run_id: 'run-1',
    sha256,
    size: data.length,
    destination: 'reports',
    visibility: 'private',
    object_key: 'goal-1/run-1/report.html',
    url: 'https://reports.example.test/reports/goal-1/run-1/report.html',
    upload_url: 'https://upload.example.test/reports/goal-1/run-1/report.html',
    state: 'verified' as const,
    error: null,
    verification_id: 'ver-1',
  };

  let sends = 0;
  const send = (async () => {
    sends++;
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as typeof fetch;

  for (const badPath of [missingPath, dirPath]) {
    const artifact = { path: badPath, size: data.length, modifiedAt: '', sha256 };
    await assert.rejects(sendVerifiedTelegramDocument(dir, artifact, 'report', send), (error: unknown) => {
      assert.ok(error instanceof DeliveryNotSentError);
      assert.equal(error.code, 'artifact_unreadable');
      assert.equal(error.sent, false);
      assert.equal(deliveryFailureState(error), 'failed');
      return true;
    });
    await assert.rejects(sendVerifiedTelegramPage(dir, publication, artifact, '报告', send), (error: unknown) => {
      assert.ok(error instanceof DeliveryNotSentError);
      assert.equal(error.code, 'artifact_unreadable');
      assert.equal(error.sent, false);
      assert.equal(deliveryFailureState(error), 'failed');
      return true;
    });
  }

  // 页面配置缺少 profiles.default 时同样应抛 DeliveryNotSentError 而非裸 TypeError
  const validPath = join(dir, 'valid.html');
  writeFileSync(validPath, data);
  writeFileSync(join(dir, 'telegram.json'), JSON.stringify({ profiles: {} }));
  const validArtifact = { path: validPath, size: data.length, modifiedAt: '', sha256 };
  await assert.rejects(sendVerifiedTelegramPage(dir, publication, validArtifact, '报告', send), (error: unknown) => {
    assert.ok(error instanceof DeliveryNotSentError);
    assert.equal(error.code, 'target');
    return true;
  });
  assert.equal(sends, 0, '任何发送前读取或配置失败都不得发起网络请求');
});
