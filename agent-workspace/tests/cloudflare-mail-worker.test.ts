import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { GatewayClient, GatewayLogger } from '../src/cloudflare-mail-worker/contracts.ts';
import { GatewayError, MailGateway, OrphanAuditor, hashClientCredential } from '../src/cloudflare-mail-worker/gateway.ts';
import { D1GatewayStore, D1StoreError, R2RawObjectStore } from '../src/cloudflare-mail-worker/d1-store.ts';
import { MemoryGatewayStore, MemoryRawObjectStore } from '../src/cloudflare-mail-worker/memory.ts';
import { configFromEnv, handleEmailMessage, handleGatewayRequest, securityFromEnv } from '../src/cloudflare-mail-worker/worker.ts';

class FakeClock {
  value = new Date('2030-01-02T03:04:05.000Z');
  now() { return new Date(this.value); }
  advance(seconds: number) { this.value = new Date(this.value.getTime() + seconds * 1000); }
}
class FakeRandom {
  counter = 0;
  bytes(length: number) { this.counter += 1; return Uint8Array.from({ length }, (_, index) => (this.counter + index) & 0xff); }
}
class CapturingLogger implements GatewayLogger {
  entries: Array<{ event: string; fields: Record<string, unknown> }> = [];
  info(event: string, fields: Record<string, string | number | boolean | null>) { this.entries.push({ event, fields }); }
  error(event: string, fields: Record<string, string | number | boolean | null>) { this.entries.push({ event, fields }); }
}

const mailbox = 'agent@example.test';
const pepperV1 = 'pepper-v1-with-at-least-32-random-chars-987654321';
const pepperV2 = 'pepper-v2-with-at-least-32-random-chars-123456789';
const claimPepper = 'claim-token-pepper-32-plus-random-chars-456789';
const secretA = 'client-A-random-credential-0123456789-ABCDEFG';
const secretB = 'client-B-random-credential-9876543210-ZYXWVUT';
const raw = new TextEncoder().encode([
  'From: sender@example.test', 'To: forged-header@example.test', 'Subject: TOP SECRET BODY MARKER',
  'Message-ID: <synthetic@example.test>', '', 'SENSITIVE_BODY_DO_NOT_LOG',
].join('\r\n'));
const proof = { normalizedMessageId: '<synthetic@example.test>', localJsonSha256: 'a'.repeat(64), localMailId: 'b'.repeat(64) };
let operationCounter = 0;
function op(label = 'operation') { operationCounter += 1; return `${label}-${String(operationCounter).padStart(16, '0')}`; }

async function fixture() {
  const store = new MemoryGatewayStore(); const objects = new MemoryRawObjectStore(); const clock = new FakeClock();
  const random = new FakeRandom(); const logger = new CapturingLogger();
  const gateway = new MailGateway(store, objects, {
    mailbox, maxRawBytes: 200, claimLimit: 5, initialLeaseSeconds: 10, maxLeaseSeconds: 20,
    maxLeaseLifetimeSeconds: 30, apiBodyMaxBytes: 16_384,
  }, { activeCredentialVersion: 'v2', credentialPeppers: { v1: pepperV1, v2: pepperV2 }, claimTokenPepper: claimPepper }, clock, random, logger);
  async function addClient(clientId: string, secret: string, scopes = ['claim', 'read', 'status', 'lease', 'ack', 'quarantine'], version = 'v2', scopeMailbox = mailbox) {
    const pepper = version === 'v1' ? pepperV1 : pepperV2;
    const client: GatewayClient = { clientId, credentialHash: await hashClientCredential(clientId, secret, pepper, version), credentialVersion: version,
      mailboxScope: scopeMailbox, scopes, enabled: true, notBefore: null, expiresAt: null };
    store.addClient(client); return gateway.authenticate(clientId, secret, scopeMailbox, scopes[0]!);
  }
  return { store, objects, clock, random, logger, gateway, addClient };
}
async function claimOne(f: Awaited<ReturnType<typeof fixture>>, clientId = 'client-a', secret = secretA, operationId = op('claim')) {
  if (!f.store.clients.has(clientId)) await f.addClient(clientId, secret);
  const client = await f.gateway.authenticate(clientId, secret, mailbox, 'claim');
  const claims = await f.gateway.claim(client, 1, [operationId]); assert.equal(claims.length, 1);
  return { client, operationId, claim: claims[0] as { gatewayId: string; generation: number; claimToken: string; rawSha256: string; rawSize: number; leaseUntil: string } };
}
async function expectGatewayError(operation: Promise<unknown>, status: number, code: string) {
  await assert.rejects(operation, (error: unknown) => error instanceof GatewayError && error.status === status && error.code === code);
}

// Existing gateway regressions: envelope, limits, immutability, races, generation, integrity and scopes.
test('ingress trusts the envelope recipient and remains idempotent without overwriting raw', async () => {
  const f = await fixture();
  await expectGatewayError(f.gateway.ingest({ envelopeRecipient: 'attacker@example.test', raw }), 550, 'RECIPIENT_REJECTED');
  assert.equal(f.objects.objects.size, 0);
  const first = await f.gateway.ingest({ envelopeRecipient: 'Agent@Example.Test', raw, rawSize: raw.byteLength });
  const key = f.store.messages.get(first.gatewayId)!.r2Key; const before = f.objects.objects.get(key)!.bytes.slice();
  const second = await f.gateway.ingest({ envelopeRecipient: mailbox, raw, rawSize: raw.byteLength });
  assert.deepEqual(second, { gatewayId: first.gatewayId, status: 'available', duplicate: true });
  assert.equal(f.objects.putAttempts.length, 1); assert.deepEqual(f.objects.objects.get(key)!.bytes, before);
});

test('rawSize rejects invalid, configured-limit, and over-25MiB values before the stream is consumed', async () => {
  const f = await fixture(); let rawAccesses = 0; let rejected = '';
  const message = { to: mailbox, rawSize: 201, get raw() { rawAccesses += 1; return new ReadableStream<Uint8Array>(); }, setReject(reason: string) { rejected = reason; } };
  await handleEmailMessage(message, f.gateway);
  assert.equal(rejected, 'message rejected by policy'); assert.equal(rawAccesses, 0); assert.equal(f.objects.objects.size, 0); assert.equal(f.store.messages.size, 0);
  await expectGatewayError(f.gateway.ingest({ envelopeRecipient: mailbox, raw: new Uint8Array(201) }), 413, 'RAW_TOO_LARGE');
  assert.throws(() => f.gateway.preflightRawSize(25 * 1024 * 1024 + 1), (error: unknown) => error instanceof GatewayError && error.code === 'RAW_TOO_LARGE');
  assert.throws(() => f.gateway.preflightRawSize(0), (error: unknown) => error instanceof GatewayError && error.code === 'INVALID_RAW_SIZE');
});

test('streaming second limit rejects a lying declared rawSize without publishing', async () => {
  const f = await fixture();
  const stream = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new Uint8Array(150)); controller.enqueue(new Uint8Array(100)); controller.close(); } });
  await expectGatewayError(f.gateway.ingest({ envelopeRecipient: mailbox, raw: stream, rawSize: 100 }), 413, 'RAW_TOO_LARGE');
  assert.equal(f.objects.objects.size, 0); assert.equal(f.store.messages.size, 0);
});

test('R2 success followed by D1 failure stays an auditable orphan', async () => {
  const f = await fixture(); f.store.failNextInsert = true;
  await expectGatewayError(f.gateway.ingest({ envelopeRecipient: mailbox, raw }), 503, 'PUBLISH_FAILED');
  assert.equal(f.store.messages.size, 0); assert.equal(f.objects.objects.size, 1);
  const orphan = [...f.objects.objects.values()][0]!; assert.equal(orphan.metadata.rawSize, String(raw.byteLength)); assert.ok(orphan.metadata.uploadedAt);
  assert.equal(f.logger.entries.at(-1)?.event, 'ingress_publish_failed');
});

test('two clients racing to claim one message cannot both receive it', async () => {
  const f = await fixture(); await f.gateway.ingest({ envelopeRecipient: mailbox, raw }); await f.addClient('client-a', secretA); await f.addClient('client-b', secretB);
  const [a,b] = await Promise.all([
    f.gateway.authenticate('client-a',secretA,mailbox,'claim').then((client) => f.gateway.claim(client,1,[op('claim-a')])),
    f.gateway.authenticate('client-b',secretB,mailbox,'claim').then((client) => f.gateway.claim(client,1,[op('claim-b')])),
  ]);
  assert.equal(a.length + b.length, 1); assert.equal([...f.store.messages.values()][0]!.claimCount, 1);
});

test('claim operation replay is stable across reclaim, conflicting reuse and late generations are rejected', async () => {
  const f = await fixture(); await f.gateway.ingest({ envelopeRecipient: mailbox, raw }); const old = await claimOne(f);
  const immediateReplay = (await f.gateway.claim(old.client,1,[old.operationId]))[0] as typeof old.claim & { idempotent: boolean };
  assert.equal(immediateReplay.idempotent,true); assert.equal(immediateReplay.generation,old.claim.generation); assert.equal(immediateReplay.leaseUntil,old.claim.leaseUntil);
  assert.deepEqual(await f.gateway.operationStatus(old.client,old.operationId),{
    operationId:old.operationId,kind:'claim',state:'committed',resultCode:'ok',gatewayId:old.claim.gatewayId,generation:old.claim.generation,
  });
  f.clock.advance(11); await f.addClient('client-b',secretB); const newerClient = await f.gateway.authenticate('client-b',secretB,mailbox,'claim');
  const newer = (await f.gateway.claim(newerClient,1,[op('claim-new')]))[0] as typeof old.claim;
  assert.equal(newer.generation,old.claim.generation + 1);
  const lateReplay = (await f.gateway.claim(old.client,1,[old.operationId]))[0] as typeof old.claim;
  assert.equal(lateReplay.generation,old.claim.generation); assert.equal(lateReplay.leaseUntil,old.claim.leaseUntil);
  await expectGatewayError(f.gateway.raw(old.client,old.claim.gatewayId,old.claim.claimToken,old.claim.generation),403,'INVALID_CLAIM');
  await expectGatewayError(f.gateway.ack(old.client,old.claim.gatewayId,old.claim.claimToken,old.claim.generation,proof,op('late-ack')),403,'INVALID_CLAIM');
  await f.gateway.ingest({ envelopeRecipient: mailbox, raw:new TextEncoder().encode('one') });
  await f.gateway.ingest({ envelopeRecipient: mailbox, raw:new TextEncoder().encode('two') });
  await expectGatewayError(f.gateway.claim(old.client,2,[op('claim-prefix'),old.operationId]),409,'OPERATION_CONFLICT');
});

test('raw checks current identity and quarantines corrupted objects', async () => {
  const f = await fixture(); await f.gateway.ingest({ envelopeRecipient: mailbox, raw }); const { client,claim } = await claimOne(f);
  assert.deepEqual(await f.gateway.raw(client,claim.gatewayId,claim.claimToken,claim.generation),raw);
  await expectGatewayError(f.gateway.raw(client,claim.gatewayId,'f'.repeat(64),claim.generation),403,'INVALID_CLAIM');
  const key = f.store.messages.get(claim.gatewayId)!.r2Key; f.objects.objects.get(key)!.bytes[0] ^= 0xff;
  await expectGatewayError(f.gateway.raw(client,claim.gatewayId,claim.claimToken,claim.generation),409,'RAW_HASH_MISMATCH');
  assert.equal(f.store.messages.get(claim.gatewayId)?.status,'quarantined');
});

test('lease operation replays identically and bounds request and lifetime', async () => {
  const f = await fixture(); await f.gateway.ingest({ envelopeRecipient: mailbox, raw }); const { client,claim } = await claimOne(f);
  await expectGatewayError(f.gateway.renew(client,claim.gatewayId,claim.claimToken,claim.generation,21,op('lease-too-long')),400,'BAD_REQUEST');
  f.clock.advance(5); const operationId = op('lease');
  const first = await f.gateway.renew(client,claim.gatewayId,claim.claimToken,claim.generation,20,operationId);
  const replay = await f.gateway.renew(client,claim.gatewayId,claim.claimToken,claim.generation,20,operationId);
  assert.equal(first.leaseUntil,'2030-01-02T03:04:30.000Z'); assert.equal(replay.leaseUntil,first.leaseUntil); assert.equal(replay.idempotent,true);
  f.clock.advance(1); const later = await f.gateway.renew(client,claim.gatewayId,claim.claimToken,claim.generation,20,op('lease-later'));
  assert.equal(later.leaseUntil,'2030-01-02T03:04:31.000Z');
  const oldReplay = await f.gateway.renew(client,claim.gatewayId,claim.claimToken,claim.generation,20,operationId);
  assert.equal(oldReplay.leaseUntil,first.leaseUntil);
  assert.equal((await f.gateway.operationStatus(client,operationId)).resultCode,'ok');
  await expectGatewayError(f.gateway.renew(client,claim.gatewayId,claim.claimToken,claim.generation,19,operationId),409,'OPERATION_CONFLICT');
});

test('ACK operation replay, changed-payload conflict, and response-loss reconciliation are explicit', async () => {
  const f = await fixture(); await f.gateway.ingest({ envelopeRecipient: mailbox, raw }); const { client,claim } = await claimOne(f); const operationId = op('ack');
  const first = await f.gateway.ack(client,claim.gatewayId,claim.claimToken,claim.generation,proof,operationId); assert.equal(first.idempotent,false);
  // Simulate losing the first HTTP response: status by operation is non-secret and authoritative.
  const reconciled = await f.gateway.operationStatus(client,operationId);
  assert.deepEqual(reconciled,{ operationId,kind:'ack',state:'committed',resultCode:'ok',gatewayId:claim.gatewayId,generation:claim.generation });
  const replay = await f.gateway.ack(client,claim.gatewayId,claim.claimToken,claim.generation,proof,operationId); assert.equal(replay.idempotent,true);
  await expectGatewayError(f.gateway.ack(client,claim.gatewayId,claim.claimToken,claim.generation,{ ...proof,localJsonSha256:'c'.repeat(64) },operationId),409,'OPERATION_CONFLICT');
});

test('normalized Message-ID conflict quarantines the later raw', async () => {
  const f = await fixture(); await f.gateway.ingest({ envelopeRecipient: mailbox, raw }); const first = await claimOne(f);
  await f.gateway.ack(first.client,first.claim.gatewayId,first.claim.claimToken,first.claim.generation,proof,op('ack-first'));
  await f.gateway.ingest({ envelopeRecipient: mailbox, raw: new TextEncoder().encode('From: other@example.test\r\n\r\ndifferent') });
  const second = (await f.gateway.claim(first.client,1,[op('claim-second')]))[0] as typeof first.claim;
  await expectGatewayError(f.gateway.ack(first.client,second.gatewayId,second.claimToken,second.generation,proof,op('ack-second')),409,'OPERATION_CONFLICT');
  assert.equal(f.store.messages.get(second.gatewayId)?.quarantineCode,'MESSAGE_ID_CONFLICT');
});

test('peppered versioned credentials enforce entropy, rotation, mailbox and action scopes', async () => {
  const f = await fixture();
  await assert.rejects(hashClientCredential('reader','short',pepperV2,'v2'),(error: unknown) => error instanceof GatewayError && error.code === 'WEAK_CREDENTIAL');
  await f.addClient('old-reader',secretA,['status'],'v1'); await f.addClient('new-reader',secretB,['status'],'v2');
  await f.gateway.authenticate('old-reader',secretA,mailbox,'status'); await f.gateway.authenticate('new-reader',secretB,mailbox,'status');
  await expectGatewayError(f.gateway.authenticate('old-reader',secretA,mailbox,'claim'),403,'FORBIDDEN');
  await expectGatewayError(f.gateway.authenticate('old-reader',secretA,'other@example.test','status'),403,'FORBIDDEN');
  const stored = f.store.clients.get('old-reader')!; assert.equal(stored.credentialHash.includes(secretA),false); assert.equal(stored.credentialVersion,'v1');
  stored.enabled = false; await expectGatewayError(f.gateway.authenticate('old-reader',secretA,mailbox,'status'),403,'FORBIDDEN');
  assert.throws(() => securityFromEnv({ CREDENTIAL_PEPPER:pepperV2,CREDENTIAL_PEPPER_VERSION:'v2',
    PREVIOUS_CREDENTIAL_PEPPER:pepperV1,PREVIOUS_CREDENTIAL_PEPPER_VERSION:'v2',CLAIM_TOKEN_PEPPER:claimPepper } as never),
  /versions must be distinct/);
});

test('quarantine operation is idempotent, conflicting payload is rejected, and ordinary clients cannot restore', async () => {
  const f = await fixture(); await f.gateway.ingest({ envelopeRecipient: mailbox, raw }); const { client,claim } = await claimOne(f); const operationId = op('quarantine');
  const first = await f.gateway.quarantineReport(client,claim.gatewayId,claim.claimToken,claim.generation,{ code:'MIME_INVALID' },operationId);
  const replay = await f.gateway.quarantineReport(client,claim.gatewayId,claim.claimToken,claim.generation,{ code:'MIME_INVALID' },operationId);
  assert.equal(first.status,'quarantined'); assert.equal(replay.idempotent,true);
  assert.equal((await f.gateway.operationStatus(client,operationId)).resultCode,'ok');
  await expectGatewayError(f.gateway.quarantineReport(client,claim.gatewayId,claim.claimToken,claim.generation,{ code:'LOCAL_CONFLICT' },operationId),409,'OPERATION_CONFLICT');
  assert.equal('restore' in f.gateway,false);
});

// R2 official Headers contract and read-only orphan inventory.
test('R2 put-if-absent uses If-None-Match: * and maps null to no overwrite', async () => {
  const saved = new Uint8Array([9]); let seenHeader = '';
  const bucket = {
    async put(_key: string,_value: Uint8Array,options?: { onlyIf?: Headers }) { seenHeader = options?.onlyIf?.get('If-None-Match') ?? ''; return null; },
    async get() { return null; }, async head() { return null; }, async list() { return { objects: [], truncated: false }; },
  };
  const objects = new R2RawObjectStore(bucket);
  assert.equal(await objects.putIfAbsent('same',new Uint8Array([1]),{}),false); assert.equal(seenHeader,'*'); assert.deepEqual(saved,new Uint8Array([9]));
});

test('privileged bounded orphan auditor classifies without deleting and is not an HTTP route', async () => {
  const f = await fixture(); const accepted = await f.gateway.ingest({ envelopeRecipient: mailbox, raw });
  f.objects.objects.set('inbound/v1/old-orphan.eml',{ bytes:new Uint8Array([1]),metadata:{ uploadedAt:'2029-01-01T00:00:00.000Z' } });
  f.objects.objects.set('inbound/v1/new-orphan.eml',{ bytes:new Uint8Array([2]),metadata:{ uploadedAt:'2030-01-02T03:03:55.000Z' } });
  const audit = await new OrphanAuditor(f.store,f.objects,f.clock).audit({ limit:10,minimumAgeSeconds:60 });
  const classes = new Map(audit.items.map((item) => [item.key,item.classification]));
  assert.equal(classes.get(f.store.messages.get(accepted.gatewayId)!.r2Key),'referenced');
  assert.equal(classes.get('inbound/v1/old-orphan.eml'),'orphan-reviewable'); assert.equal(classes.get('inbound/v1/new-orphan.eml'),'orphan-too-young');
  assert.equal(f.objects.objects.size,3); assert.equal(audit.truncated,false);
  await f.addClient('audit-client',secretA);
  const response = await handleGatewayRequest(new Request('https://gateway.example.test/v1/orphans'),f.gateway,mailbox).catch((error) => error as GatewayError);
  assert.equal((response as GatewayError).code,'NOT_FOUND');
});

// HTTP surface, secret minimization and bounded configuration.
test('HTTP claim/raw/status/operation works offline and never exposes secrets in status', async () => {
  const f = await fixture(); await f.gateway.ingest({ envelopeRecipient: mailbox, raw }); await f.addClient('http-client',secretA);
  const auth = { authorization:`Bearer ${secretA}`,'x-gateway-client':'http-client' }; const operationId = op('http-claim');
  const claimResponse = await handleGatewayRequest(new Request('https://gateway.example.test/v1/inbound/claims',{ method:'POST',headers:{ ...auth,'content-type':'application/json' },body:JSON.stringify({ mailbox,limit:1,operationIds:[operationId] }) }),f.gateway,mailbox);
  const claimBody = await claimResponse.json() as { claims: Array<{ gatewayId:string;generation:number;claimToken:string }> }; const claim = claimBody.claims[0]!;
  const rawResponse = await handleGatewayRequest(new Request(`https://gateway.example.test/v1/inbound/${claim.gatewayId}/raw`,{ headers:{ ...auth,'x-claim-token':claim.claimToken,'x-lease-generation':String(claim.generation) } }),f.gateway,mailbox);
  assert.deepEqual(new Uint8Array(await rawResponse.arrayBuffer()),raw);
  const status = await handleGatewayRequest(new Request(`https://gateway.example.test/v1/operations/${operationId}`,{ headers:auth }),f.gateway,mailbox);
  const text = await status.text(); assert.doesNotMatch(text,new RegExp(`${claim.claimToken}|${secretA}|SENSITIVE_BODY_DO_NOT_LOG`));
});

test('events, logs, operation status and ordinary responses contain no body, bearer, claim token, pepper or R2 key', async () => {
  const f = await fixture(); await f.gateway.ingest({ envelopeRecipient: mailbox, raw }); const { client,claim } = await claimOne(f);
  const status = await f.gateway.status(client,claim.gatewayId); const exposed = JSON.stringify({ status,events:f.store.events,operations:f.store.operations,logs:f.logger.entries });
  for (const forbidden of ['SENSITIVE_BODY_DO_NOT_LOG','TOP SECRET BODY MARKER',secretA,claim.claimToken,pepperV1,pepperV2,claimPepper,f.store.messages.get(claim.gatewayId)!.r2Key]) assert.equal(exposed.includes(forbidden),false);
});

test('configuration hard-caps raw, claim, lease and API body values', () => {
  const base = { TARGET_MAILBOX:mailbox,MAX_RAW_BYTES:'200',CLAIM_LIMIT:'5',INITIAL_LEASE_SECONDS:'10',MAX_LEASE_SECONDS:'20',MAX_LEASE_LIFETIME_SECONDS:'30',API_BODY_MAX_BYTES:'16384' };
  assert.equal(configFromEnv(base as never).apiBodyMaxBytes,16_384);
  assert.throws(() => configFromEnv({ ...base,MAX_RAW_BYTES:String(25 * 1024 * 1024 + 1) } as never));
  assert.throws(() => configFromEnv({ ...base,CLAIM_LIMIT:'51' } as never)); assert.throws(() => configFromEnv({ ...base,API_BODY_MAX_BYTES:'65537' } as never));
});

// SQL/source evidence checks are deliberately offline; real D1/R2 remains a deployment gate.
test('D1 implementation avoids unsupported statement coupling and classifies failures without leaking details', async () => {
  const source = readFileSync(resolve(import.meta.dirname,'..','src','cloudflare-mail-worker','d1-store.ts'),'utf8');
  assert.doesNotMatch(source,/\bRETURNING\b/i); assert.doesNotMatch(source,/\bchanges\s*\(/i);
  assert.match(source,/meta\?\.changes/); assert.match(source,/gateway_operations/); assert.match(source,/last_operation_id/);
  for (const [message,failureClass] of [['UNIQUE constraint failed: x','constraint'],['database is locked','transient'],['opaque vendor failure 123','unknown']] as const) {
    const database = { prepare() { return { bind() { return this; }, async first() { throw new Error(message); }, async all() { throw new Error(message); }, async run() { throw new Error(message); } }; }, async batch() { throw new Error(message); } };
    await assert.rejects(new D1GatewayStore(database).getClient('synthetic'),
      (error: unknown) => error instanceof D1StoreError && error.failureClass === failureClass && error.message === `D1_${failureClass.toUpperCase()}`);
  }
});

test('migration parses in local SQLite and includes operation/audit/rotation/uniqueness constraints', () => {
  const migration = readFileSync(resolve(import.meta.dirname,'..','migrations','cloudflare-mail-worker','0001_gateway.sql'),'utf8');
  const database = new DatabaseSync(':memory:'); database.exec(migration);
  const tables = database.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map((value) => value.name);
  assert.deepEqual(tables,['gateway_clients','gateway_operations','inbound_events','inbound_messages']);
  assert.match(migration,/credential_version/); assert.match(migration,/operation_id/); assert.match(migration,/inbound_events_operation_idx/);
  assert.throws(() => database.prepare(`INSERT INTO gateway_clients (client_id,credential_hash,credential_version,mailbox_scope,scopes,enabled,created_at) VALUES (?,?,?,?,?,?,?)`).run('x','a'.repeat(64),'v1',mailbox,'[]',2,'now'));
  database.close();
});
