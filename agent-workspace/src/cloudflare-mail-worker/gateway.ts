import {
  type AckProof,
  type ClaimIdentity,
  type GatewayClient,
  type GatewayClock,
  type GatewayConfig,
  type GatewayLogger,
  type GatewayOperation,
  type GatewayRandom,
  type GatewaySecurity,
  type GatewayStore,
  type InboundEvent,
  type InboundMessage,
  type OperationIdentity,
  type OperationKind,
  type RawObjectStore,
} from './contracts.ts';

const encoder = new TextEncoder();
const HEX_64 = /^[0-9a-f]{64}$/;
const OPERATION_ID = /^[A-Za-z0-9_-]{16,100}$/;
const QUARANTINE_CODES = new Set(['RAW_HASH_MISMATCH', 'RAW_SIZE_MISMATCH', 'MIME_INVALID', 'LOCAL_CONFLICT']);
export const PLATFORM_MAX_RAW_BYTES = 25 * 1024 * 1024;

export class GatewayError extends Error {
  constructor(public readonly status: number, public readonly code: string, message = code) { super(message); }
}

export const systemClock: GatewayClock = { now: () => new Date() };
export const systemRandom: GatewayRandom = {
  bytes(length) { const bytes = new Uint8Array(length); crypto.getRandomValues(bytes); return bytes; },
};
export const quietLogger: GatewayLogger = { info() {}, error() {} };

function toHex(bytes: Uint8Array): string {
  return [...bytes].map((value) => value.toString(16).padStart(2, '0')).join('');
}

export async function sha256Bytes(value: Uint8Array): Promise<string> {
  return toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', Uint8Array.from(value).buffer)));
}
export async function sha256Text(value: string): Promise<string> { return sha256Bytes(encoder.encode(value)); }

async function hmacHex(secret: string, value: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return toHex(new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(value))));
}

export async function hashClientCredential(clientId: string, credential: string, pepper: string, version = 'v1'): Promise<string> {
  if (!isHighEntropyCredential(credential)) throw new GatewayError(400, 'WEAK_CREDENTIAL');
  if (encoder.encode(pepper).byteLength < 32) throw new Error('credential pepper must contain at least 32 bytes');
  return hmacHex(pepper, `gateway-client\0${version}\0${clientId}\0${credential}`);
}

export function isHighEntropyCredential(value: string): boolean {
  const bytes = encoder.encode(value);
  return bytes.byteLength >= 32 && bytes.byteLength <= 4096 && new Set(value).size >= 12;
}

function constantTimeHexEqual(left: string, right: string): boolean {
  const a = encoder.encode(left.toLowerCase());
  const b = encoder.encode(right.toLowerCase());
  let difference = a.length ^ b.length;
  const length = Math.max(a.length, b.length, 1);
  for (let index = 0; index < length; index += 1) difference |= (a[index % Math.max(a.length, 1)] ?? 0) ^ (b[index % Math.max(b.length, 1)] ?? 0);
  return difference === 0;
}
function randomHex(random: GatewayRandom, bytes = 16): string { return toHex(random.bytes(bytes)); }
function iso(date: Date): string { return date.toISOString(); }
function addSeconds(date: Date, seconds: number): Date { return new Date(date.getTime() + seconds * 1000); }

type OperationSnapshot = {
  gatewayId?: string;
  generation?: number;
  leaseUntil?: string | null;
  receivedAt?: string;
  rawSize?: number;
  rawSha256?: string;
  ackedAt?: string | null;
};
function operationSnapshot(operation: GatewayOperation | undefined): OperationSnapshot {
  if (!operation?.resultJson) return {};
  try {
    const value = JSON.parse(operation.resultJson) as Record<string, unknown>;
    return {
      ...(typeof value.gatewayId === 'string' ? { gatewayId: value.gatewayId } : {}),
      ...(Number.isSafeInteger(value.generation) ? { generation: value.generation as number } : {}),
      ...(typeof value.leaseUntil === 'string' || value.leaseUntil === null ? { leaseUntil: value.leaseUntil } : {}),
      ...(typeof value.receivedAt === 'string' ? { receivedAt: value.receivedAt } : {}),
      ...(Number.isSafeInteger(value.rawSize) ? { rawSize: value.rawSize as number } : {}),
      ...(typeof value.rawSha256 === 'string' ? { rawSha256: value.rawSha256 } : {}),
      ...(typeof value.ackedAt === 'string' || value.ackedAt === null ? { ackedAt: value.ackedAt } : {}),
    };
  } catch { return {}; }
}

function positiveInteger(value: unknown, name: string, maximum: number): number {
  if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > maximum) {
    throw new GatewayError(400, 'BAD_REQUEST', `${name} is outside the allowed range`);
  }
  return value as number;
}
function operationId(value: unknown): string {
  if (typeof value !== 'string' || !OPERATION_ID.test(value)) throw new GatewayError(400, 'BAD_OPERATION_ID');
  return value;
}
function validateProof(value: unknown): AckProof {
  if (!value || typeof value !== 'object') throw new GatewayError(400, 'BAD_REQUEST');
  const proof = value as Record<string, unknown>;
  if (typeof proof.normalizedMessageId !== 'string' || proof.normalizedMessageId.length < 1 || proof.normalizedMessageId.length > 2000
    || typeof proof.localJsonSha256 !== 'string' || !HEX_64.test(proof.localJsonSha256)
    || typeof proof.localMailId !== 'string' || !HEX_64.test(proof.localMailId)) throw new GatewayError(400, 'BAD_ACK_PROOF');
  return { normalizedMessageId: proof.normalizedMessageId, localJsonSha256: proof.localJsonSha256, localMailId: proof.localMailId };
}

async function readBounded(source: ReadableStream<Uint8Array> | Uint8Array, maximum: number): Promise<Uint8Array> {
  if (source instanceof Uint8Array) {
    if (source.byteLength > maximum) throw new GatewayError(413, 'RAW_TOO_LARGE');
    return source.slice();
  }
  const reader = source.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > maximum) { await reader.cancel('bounded read exceeded'); throw new GatewayError(413, 'RAW_TOO_LARGE'); }
      chunks.push(next.value);
    }
  } finally { reader.releaseLock(); }
  const joined = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { joined.set(chunk, offset); offset += chunk.byteLength; }
  return joined;
}

export interface AuthenticatedClient { clientId: string; mailbox: string; scopes: ReadonlySet<string>; }

export class MailGateway {
  constructor(
    private readonly store: GatewayStore,
    private readonly objects: RawObjectStore,
    private readonly config: GatewayConfig,
    private readonly security: GatewaySecurity,
    private readonly clock: GatewayClock = systemClock,
    private readonly random: GatewayRandom = systemRandom,
    private readonly logger: GatewayLogger = quietLogger,
  ) {
    if (config.mailbox !== config.mailbox.trim().toLowerCase() || !config.mailbox.includes('@')) throw new Error('mailbox must be canonical');
    if (!Number.isSafeInteger(config.maxRawBytes) || config.maxRawBytes < 1 || config.maxRawBytes > PLATFORM_MAX_RAW_BYTES) throw new Error('invalid maxRawBytes');
    if (!Number.isSafeInteger(config.claimLimit) || config.claimLimit < 1 || config.claimLimit > 50) throw new Error('invalid claimLimit');
    if (!Number.isSafeInteger(config.initialLeaseSeconds) || !Number.isSafeInteger(config.maxLeaseSeconds)
      || !Number.isSafeInteger(config.maxLeaseLifetimeSeconds) || config.initialLeaseSeconds < 1
      || config.initialLeaseSeconds > config.maxLeaseSeconds || config.maxLeaseSeconds > 86_400
      || config.maxLeaseSeconds > config.maxLeaseLifetimeSeconds || config.maxLeaseLifetimeSeconds > 604_800) throw new Error('invalid lease bounds');
    if (!Number.isSafeInteger(config.apiBodyMaxBytes) || config.apiBodyMaxBytes < 256 || config.apiBodyMaxBytes > 65_536) throw new Error('invalid apiBodyMaxBytes');
    if (!security.credentialPeppers[security.activeCredentialVersion]) throw new Error('active credential pepper is missing');
    for (const [version, pepper] of Object.entries(security.credentialPeppers)) {
      if (!/^[A-Za-z0-9._-]{1,40}$/.test(version) || encoder.encode(pepper).byteLength < 32) throw new Error('invalid credential pepper configuration');
    }
    if (encoder.encode(security.claimTokenPepper).byteLength < 32) throw new Error('invalid claim token pepper');
  }

  get maxRawBytes(): number { return this.config.maxRawBytes; }
  get apiBodyMaxBytes(): number { return this.config.apiBodyMaxBytes; }

  preflightRawSize(rawSize: unknown): number {
    if (!Number.isSafeInteger(rawSize) || (rawSize as number) < 1) throw new GatewayError(400, 'INVALID_RAW_SIZE');
    if ((rawSize as number) > PLATFORM_MAX_RAW_BYTES || (rawSize as number) > this.config.maxRawBytes) throw new GatewayError(413, 'RAW_TOO_LARGE');
    return rawSize as number;
  }

  private event(gatewayId: string, kind: string, actor: string, generation: number | null, operation: string | null, detail?: Record<string, string | number>): InboundEvent {
    return { eventId: randomHex(this.random), gatewayId, operationId: operation, kind, actor, leaseGeneration: generation,
      detailRedacted: detail ? JSON.stringify(detail) : null, createdAt: iso(this.clock.now()) };
  }
  private async operation(client: AuthenticatedClient, id: unknown, kind: OperationKind, payload: string): Promise<OperationIdentity> {
    return { operationId: operationId(id), clientId: client.clientId, mailbox: client.mailbox, kind,
      payloadHash: await sha256Text(`gateway-operation-v1\0${kind}\0${payload}`), now: iso(this.clock.now()) };
  }
  private async prepareOperation(operation: OperationIdentity): Promise<{ operation: OperationIdentity; completed?: GatewayOperation }> {
    const existing = await this.store.getOperation(operation.operationId);
    if (!existing) return { operation };
    if (existing.clientId !== operation.clientId || existing.mailbox !== operation.mailbox
      || existing.kind !== operation.kind || existing.payloadHash !== operation.payloadHash) throw new GatewayError(409, 'OPERATION_CONFLICT');
    return existing.state === 'pending' ? { operation } : { operation, completed: existing };
  }
  private requireCompletedSuccess(operation: GatewayOperation): OperationSnapshot {
    if (operation.state !== 'committed' || operation.resultCode !== 'ok') throw this.mutationError(operation.resultCode);
    return operationSnapshot(operation);
  }

  async authenticate(clientId: string | null, credential: string | null, mailbox: string, requiredScope: string): Promise<AuthenticatedClient> {
    if (!clientId || !credential || clientId.length > 200 || !isHighEntropyCredential(credential)) throw new GatewayError(401, 'UNAUTHORIZED');
    const client = await this.store.getClient(clientId);
    const pepper = client ? this.security.credentialPeppers[client.credentialVersion] : undefined;
    const candidate = pepper ? await hashClientCredential(clientId, credential, pepper, client!.credentialVersion) : '0'.repeat(64);
    const now = iso(this.clock.now());
    const valid = client && pepper && client.enabled && constantTimeHexEqual(client.credentialHash, candidate)
      && client.mailboxScope === mailbox && client.scopes.includes(requiredScope)
      && (!client.notBefore || client.notBefore <= now) && (!client.expiresAt || client.expiresAt > now);
    if (!valid) throw new GatewayError(403, 'FORBIDDEN');
    return { clientId, mailbox, scopes: new Set((client as GatewayClient).scopes) };
  }

  async ingest(input: { envelopeRecipient: string; raw: ReadableStream<Uint8Array> | Uint8Array; rawSize?: number; providerEventId?: string | null }): Promise<{ gatewayId: string; status: string; duplicate: boolean }> {
    const recipient = input.envelopeRecipient.toLowerCase();
    if (recipient !== this.config.mailbox) throw new GatewayError(550, 'RECIPIENT_REJECTED');
    if (input.rawSize !== undefined) this.preflightRawSize(input.rawSize);
    const raw = await readBounded(input.raw, this.config.maxRawBytes);
    if (raw.byteLength === 0) throw new GatewayError(400, 'EMPTY_RAW');
    if (input.rawSize !== undefined && raw.byteLength !== input.rawSize) throw new GatewayError(400, 'RAW_SIZE_MISMATCH');
    const rawSha256 = await sha256Bytes(raw);
    const idempotencyKey = await sha256Text(`${this.config.mailbox}\0${rawSha256}`);
    const existing = await this.store.getByIdempotencyKey(idempotencyKey);
    if (existing) return { gatewayId: existing.gatewayId, status: existing.status, duplicate: true };

    const now = this.clock.now();
    const receivedAt = iso(now);
    const gatewayId = randomHex(this.random);
    const r2Key = `inbound/v1/${now.getUTCFullYear()}/${String(now.getUTCMonth() + 1).padStart(2, '0')}/${gatewayId}.eml`;
    const created = await this.objects.putIfAbsent(r2Key, raw, { gatewayId, idempotencyKey, rawSha256,
      rawSize: String(raw.byteLength), uploadedAt: receivedAt });
    if (!created) throw new GatewayError(503, 'OBJECT_KEY_COLLISION');
    const row: InboundMessage = {
      gatewayId, mailbox: this.config.mailbox, envelopeRecipient: recipient, cloudIdempotencyKey: idempotencyKey,
      providerEventId: input.providerEventId?.slice(0, 500) ?? null, r2Key, rawSha256, rawSize: raw.byteLength,
      receivedAt, status: 'available', availableAt: receivedAt, claimedBy: null, claimTokenHash: null,
      claimOperationId: null, lastOperationId: null, leaseGeneration: 0, leaseStartedAt: null, leaseUntil: null,
      claimCount: 0, normalizedMessageId: null, localJsonSha256: null, localMailId: null, ackedAt: null,
      quarantineCode: null, quarantineDetailRedacted: null, createdAt: receivedAt, updatedAt: receivedAt,
    };
    try {
      const inserted = await this.store.insertAvailable(row, this.event(gatewayId, 'available', 'email-worker', null, null, { code: 'R2_STORED' }));
      if (!inserted.inserted) { this.logger.info('ingress_race_orphan', { gatewayId, code: 'DUPLICATE_AFTER_R2' }); return { gatewayId: inserted.row.gatewayId, status: inserted.row.status, duplicate: true }; }
      this.logger.info('ingress_available', { gatewayId, rawSize: raw.byteLength });
      return { gatewayId, status: 'available', duplicate: false };
    } catch {
      this.logger.error('ingress_publish_failed', { gatewayId, code: 'D1_PUBLISH_FAILED' });
      throw new GatewayError(503, 'PUBLISH_FAILED');
    }
  }

  async claim(client: AuthenticatedClient, requestedLimit: unknown, operationIds: unknown): Promise<Array<Record<string, unknown>>> {
    const limit = positiveInteger(requestedLimit ?? 1, 'limit', this.config.claimLimit);
    if (!Array.isArray(operationIds) || operationIds.length !== limit) throw new GatewayError(400, 'BAD_OPERATION_ID');
    const claims: Array<Record<string, unknown>> = [];
    for (let index = 0; index < limit; index += 1) {
      const op = await this.operation(client, operationIds[index], 'claim', `${client.mailbox}\0${index}`);
      const token = await hmacHex(this.security.claimTokenPepper, `claim-token-v1\0${client.clientId}\0${op.operationId}`);
      const tokenHash = await sha256Text(`claim-token-v1\0${token}`);
      const now = this.clock.now();
      const result = await this.store.claimOne({ operation: op, mailbox: client.mailbox, clientId: client.clientId, tokenHash,
        now: iso(now), leaseUntil: iso(addSeconds(now, this.config.initialLeaseSeconds)),
        event: this.event('pending', 'claimed', client.clientId, null, op.operationId, { code: 'CLAIMED' }) });
      if (result.code === 'conflict') throw new GatewayError(409, 'OPERATION_CONFLICT');
      if (result.code === 'empty') break;
      const snapshot = operationSnapshot(result.operation);
      const gatewayId = snapshot.gatewayId ?? result.row?.gatewayId;
      const generation = snapshot.generation ?? result.row?.leaseGeneration;
      const leaseUntil = snapshot.leaseUntil ?? result.row?.leaseUntil;
      const receivedAt = snapshot.receivedAt ?? result.row?.receivedAt;
      const rawSize = snapshot.rawSize ?? result.row?.rawSize;
      const rawSha256 = snapshot.rawSha256 ?? result.row?.rawSha256;
      if (!gatewayId || !generation || !leaseUntil || !receivedAt || !rawSize || !rawSha256) throw new GatewayError(503, 'OPERATION_RESULT_UNKNOWN');
      claims.push({ gatewayId, generation, claimToken: token, leaseUntil, receivedAt, rawSize, rawSha256,
        operationId: op.operationId, idempotent: result.code === 'idempotent' });
    }
    return claims;
  }

  private async identity(client: AuthenticatedClient, token: unknown, generation: unknown): Promise<ClaimIdentity> {
    if (typeof token !== 'string' || token.length < 32 || token.length > 256 || !Number.isSafeInteger(generation) || (generation as number) < 1) throw new GatewayError(400, 'BAD_CLAIM_IDENTITY');
    return { clientId: client.clientId, tokenHash: await sha256Text(`claim-token-v1\0${token}`), generation: generation as number };
  }
  private ensureMailbox(row: InboundMessage | null, client: AuthenticatedClient): InboundMessage {
    if (!row) throw new GatewayError(404, 'NOT_FOUND');
    if (row.mailbox !== client.mailbox) throw new GatewayError(403, 'FORBIDDEN');
    return row;
  }

  async raw(client: AuthenticatedClient, gatewayId: string, token: unknown, generation: unknown): Promise<Uint8Array> {
    const identity = await this.identity(client, token, generation);
    const row = this.ensureMailbox(await this.store.getMessage(gatewayId), client);
    const now = iso(this.clock.now());
    if (row.status !== 'claimed' || row.claimedBy !== identity.clientId || row.claimTokenHash !== identity.tokenHash || row.leaseGeneration !== identity.generation) throw new GatewayError(403, 'INVALID_CLAIM');
    if (!row.leaseUntil || row.leaseUntil <= now) throw new GatewayError(409, 'LEASE_EXPIRED');
    const object = await this.objects.get(row.r2Key);
    if (!object) { await this.systemQuarantine(row, 'OBJECT_MISSING', now); throw new GatewayError(409, 'OBJECT_MISSING'); }
    const actualHash = await sha256Bytes(object.bytes);
    if (object.bytes.byteLength !== row.rawSize || actualHash !== row.rawSha256) {
      const code = object.bytes.byteLength !== row.rawSize ? 'RAW_SIZE_MISMATCH' : 'RAW_HASH_MISMATCH';
      await this.systemQuarantine(row, code, now); throw new GatewayError(409, code);
    }
    return object.bytes;
  }

  private async systemQuarantine(row: InboundMessage, code: string, now: string): Promise<void> {
    const id = randomHex(this.random);
    const operation: OperationIdentity = { operationId: id, clientId: 'gateway-service', mailbox: row.mailbox, kind: 'quarantine',
      payloadHash: await sha256Text(`gateway-operation-v1\0quarantine\0${row.gatewayId}\0${code}`), now };
    await this.store.quarantine({ operation, gatewayId: row.gatewayId, code, now,
      event: this.event(row.gatewayId, 'quarantined', 'gateway-service', row.leaseGeneration, id, { code }) });
  }

  async renew(client: AuthenticatedClient, gatewayId: string, token: unknown, generation: unknown, requestedSeconds: unknown, operationValue: unknown): Promise<Record<string, unknown>> {
    const identity = await this.identity(client, token, generation);
    const seconds = positiveInteger(requestedSeconds, 'seconds', this.config.maxLeaseSeconds);
    const prepared = await this.prepareOperation(await this.operation(client, operationValue, 'lease', `${gatewayId}\0${identity.generation}\0${seconds}`));
    if (prepared.completed) {
      const snapshot = this.requireCompletedSuccess(prepared.completed);
      if (!snapshot.gatewayId || !snapshot.generation || !snapshot.leaseUntil) throw new GatewayError(503, 'OPERATION_RESULT_UNKNOWN');
      return { gatewayId: snapshot.gatewayId, generation: snapshot.generation, leaseUntil: snapshot.leaseUntil,
        operationId: prepared.operation.operationId, idempotent: true };
    }
    const row = this.ensureMailbox(await this.store.getMessage(gatewayId), client);
    if (!row.leaseStartedAt) throw new GatewayError(409, 'INVALID_STATE');
    const now = this.clock.now();
    const lifetimeEnd = addSeconds(new Date(row.leaseStartedAt), this.config.maxLeaseLifetimeSeconds);
    const requestedEnd = addSeconds(now, seconds);
    if (requestedEnd > lifetimeEnd) throw new GatewayError(409, 'LEASE_LIMIT');
    const result = await this.store.renewLease({ operation: prepared.operation, gatewayId, identity, now: iso(now), leaseUntil: iso(requestedEnd),
      event: this.event(gatewayId, 'lease_renewed', client.clientId, identity.generation, prepared.operation.operationId, { seconds }) });
    if (result.code !== 'ok' && result.code !== 'idempotent') throw this.mutationError(result.code);
    const snapshot = operationSnapshot(result.operation);
    return { gatewayId: snapshot.gatewayId ?? gatewayId, generation: snapshot.generation ?? result.row!.leaseGeneration,
      leaseUntil: snapshot.leaseUntil ?? result.row!.leaseUntil, operationId: prepared.operation.operationId, idempotent: result.code === 'idempotent' };
  }

  async ack(client: AuthenticatedClient, gatewayId: string, token: unknown, generation: unknown, value: unknown, operationValue: unknown): Promise<Record<string, unknown>> {
    const identity = await this.identity(client, token, generation);
    const proof = validateProof(value);
    const prepared = await this.prepareOperation(await this.operation(client, operationValue, 'ack', `${gatewayId}\0${identity.generation}\0${proof.normalizedMessageId}\0${proof.localJsonSha256}\0${proof.localMailId}`));
    if (prepared.completed) {
      const snapshot = this.requireCompletedSuccess(prepared.completed);
      if (!snapshot.gatewayId || !snapshot.ackedAt) throw new GatewayError(503, 'OPERATION_RESULT_UNKNOWN');
      return { gatewayId: snapshot.gatewayId, status: 'acked', idempotent: true, ackedAt: snapshot.ackedAt, operationId: prepared.operation.operationId };
    }
    this.ensureMailbox(await this.store.getMessage(gatewayId), client);
    const result = await this.store.ack({ operation: prepared.operation, gatewayId, identity, proof, now: iso(this.clock.now()),
      event: this.event(gatewayId, 'acked', client.clientId, identity.generation, prepared.operation.operationId, { code: 'LOCAL_PROOF_ACCEPTED' }) });
    if (result.code !== 'ok' && result.code !== 'idempotent') throw this.mutationError(result.code);
    const snapshot = operationSnapshot(result.operation);
    return { gatewayId: snapshot.gatewayId ?? gatewayId, status: 'acked', idempotent: result.code === 'idempotent',
      ackedAt: snapshot.ackedAt ?? result.row!.ackedAt, operationId: prepared.operation.operationId };
  }

  async quarantineReport(client: AuthenticatedClient, gatewayId: string, token: unknown, generation: unknown, value: unknown, operationValue: unknown): Promise<Record<string, unknown>> {
    const identity = await this.identity(client, token, generation);
    if (!value || typeof value !== 'object' || !QUARANTINE_CODES.has((value as Record<string, unknown>).code as string)) throw new GatewayError(400, 'BAD_QUARANTINE_REPORT');
    const code = (value as Record<string, unknown>).code as string;
    const prepared = await this.prepareOperation(await this.operation(client, operationValue, 'quarantine', `${gatewayId}\0${identity.generation}\0${code}`));
    if (prepared.completed) {
      const snapshot = this.requireCompletedSuccess(prepared.completed);
      if (!snapshot.gatewayId) throw new GatewayError(503, 'OPERATION_RESULT_UNKNOWN');
      return { gatewayId: snapshot.gatewayId, status: 'quarantined', code, operationId: prepared.operation.operationId, idempotent: true };
    }
    this.ensureMailbox(await this.store.getMessage(gatewayId), client);
    const result = await this.store.quarantine({ operation: prepared.operation, gatewayId, identity, code, detailRedacted: 'client_report', now: iso(this.clock.now()),
      event: this.event(gatewayId, 'quarantined', client.clientId, identity.generation, prepared.operation.operationId, { code }) });
    if (result.code !== 'ok' && result.code !== 'idempotent') throw this.mutationError(result.code);
    const snapshot = operationSnapshot(result.operation);
    return { gatewayId: snapshot.gatewayId ?? gatewayId, status: 'quarantined', code,
      operationId: prepared.operation.operationId, idempotent: result.code === 'idempotent' };
  }

  async status(client: AuthenticatedClient, gatewayId: string): Promise<Record<string, unknown>> {
    const row = this.ensureMailbox(await this.store.getMessage(gatewayId), client);
    if (row.claimedBy && row.claimedBy !== client.clientId) throw new GatewayError(404, 'NOT_FOUND');
    return { gatewayId: row.gatewayId, status: row.status, generation: row.leaseGeneration,
      leaseUntil: row.status === 'claimed' ? row.leaseUntil : null,
      localJsonSha256: row.status === 'acked' ? row.localJsonSha256 : null,
      localMailId: row.status === 'acked' ? row.localMailId : null,
      ackedAt: row.status === 'acked' ? row.ackedAt : null,
      quarantineCode: row.status === 'quarantined' ? row.quarantineCode : null };
  }

  async operationStatus(client: AuthenticatedClient, id: unknown): Promise<Record<string, unknown>> {
    const operation = await this.store.getOperation(operationId(id));
    if (!operation || operation.clientId !== client.clientId || operation.mailbox !== client.mailbox) throw new GatewayError(404, 'NOT_FOUND');
    return { operationId: operation.operationId, kind: operation.kind, state: operation.state, resultCode: operation.resultCode,
      gatewayId: operation.gatewayId, generation: operation.leaseGeneration };
  }

  private mutationError(code: string): GatewayError {
    if (code === 'not_found') return new GatewayError(404, 'NOT_FOUND');
    if (code === 'forbidden') return new GatewayError(403, 'INVALID_CLAIM');
    if (code === 'expired') return new GatewayError(409, 'LEASE_EXPIRED');
    if (code === 'quarantined') return new GatewayError(409, 'QUARANTINED');
    if (code === 'conflict') return new GatewayError(409, 'OPERATION_CONFLICT');
    return new GatewayError(409, 'STATE_CONFLICT');
  }
}

export interface OrphanAuditItem { key: string; classification: 'referenced' | 'orphan-too-young' | 'orphan-reviewable'; size: number; uploadedAt: string; }
export class OrphanAuditor {
  constructor(private readonly store: GatewayStore, private readonly objects: RawObjectStore, private readonly clock: GatewayClock = systemClock) {}
  async audit(input: { prefix?: string; cursor?: string; limit: number; minimumAgeSeconds: number }): Promise<{ items: OrphanAuditItem[]; truncated: boolean; cursor?: string }> {
    const limit = positiveInteger(input.limit, 'limit', 100);
    const minimumAge = positiveInteger(input.minimumAgeSeconds, 'minimumAgeSeconds', 2_592_000);
    const listed = await this.objects.list({ prefix: input.prefix ?? 'inbound/v1/', cursor: input.cursor, limit });
    const threshold = this.clock.now().getTime() - minimumAge * 1000;
    const items: OrphanAuditItem[] = [];
    for (const object of listed.objects) {
      const metadata = await this.objects.head(object.key);
      if (!metadata) continue;
      const referenced = await this.store.hasR2Key(metadata.key);
      const uploaded = Date.parse(metadata.uploadedAt);
      items.push({ key: metadata.key, size: metadata.size, uploadedAt: metadata.uploadedAt,
        classification: referenced ? 'referenced' : (!Number.isFinite(uploaded) || uploaded > threshold ? 'orphan-too-young' : 'orphan-reviewable') });
    }
    return { items, truncated: listed.truncated, ...(listed.cursor ? { cursor: listed.cursor } : {}) };
  }
}
