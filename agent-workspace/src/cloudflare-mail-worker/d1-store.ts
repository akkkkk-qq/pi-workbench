import type {
  GatewayClient, GatewayOperation, GatewayStore, InboundEvent, InboundMessage, InsertResult, MutationResult,
  OperationIdentity, RawObject, RawObjectList, RawObjectMetadata, RawObjectStore,
} from './contracts.ts';

export interface D1Result<T = Record<string, unknown>> { results?: T[]; success: boolean; meta?: { changes?: number; }; }
export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<D1Result<T>>;
  run<T = Record<string, unknown>>(): Promise<D1Result<T>>;
}
export interface D1DatabaseLike {
  prepare(sql: string): D1PreparedStatement;
  batch<T = Record<string, unknown>>(statements: D1PreparedStatement[]): Promise<Array<D1Result<T>>>;
}
export interface R2ObjectLike { key?: string; size: number; uploaded?: Date; arrayBuffer(): Promise<ArrayBuffer>; customMetadata?: Record<string, string>; }
export interface R2ListLike { objects: R2ObjectLike[]; truncated: boolean; cursor?: string; }
export interface R2BucketLike {
  put(key: string, value: Uint8Array, options?: { onlyIf?: Headers; customMetadata?: Record<string, string>; sha256?: ArrayBuffer; }): Promise<unknown | null>;
  get(key: string): Promise<R2ObjectLike | null>;
  head(key: string): Promise<R2ObjectLike | null>;
  list(options: { prefix: string; cursor?: string; limit: number; include?: string[] }): Promise<R2ListLike>;
}

export type D1FailureClass = 'constraint' | 'transient' | 'unknown';
export class D1StoreError extends Error {
  constructor(public readonly failureClass: D1FailureClass) { super(`D1_${failureClass.toUpperCase()}`); }
}
function classifyError(error: unknown): D1StoreError {
  const text = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
  if (/constraint|unique|foreign key|check constraint/.test(text)) return new D1StoreError('constraint');
  if (/overload|busy|locked|timeout|temporar|network|connection|reset|unavailable/.test(text)) return new D1StoreError('transient');
  return new D1StoreError('unknown');
}
async function d1<T>(operation: () => Promise<T>): Promise<T> { try { return await operation(); } catch (error) { if (error instanceof D1StoreError) throw error; throw classifyError(error); } }

function messageRow(value: Record<string, unknown>): InboundMessage {
  return {
    gatewayId: value.gateway_id as string, mailbox: value.mailbox as string, envelopeRecipient: value.envelope_recipient as string,
    cloudIdempotencyKey: value.cloud_idempotency_key as string, providerEventId: value.provider_event_id as string | null,
    r2Key: value.r2_key as string, rawSha256: value.raw_sha256 as string, rawSize: value.raw_size as number,
    receivedAt: value.received_at as string, status: value.status as InboundMessage['status'], availableAt: value.available_at as string,
    claimedBy: value.claimed_by as string | null, claimTokenHash: value.claim_token_hash as string | null,
    claimOperationId: value.claim_operation_id as string | null, lastOperationId: value.last_operation_id as string | null,
    leaseGeneration: value.lease_generation as number, leaseStartedAt: value.lease_started_at as string | null,
    leaseUntil: value.lease_until as string | null, claimCount: value.claim_count as number,
    normalizedMessageId: value.normalized_message_id as string | null, localJsonSha256: value.local_json_sha256 as string | null,
    localMailId: value.local_mail_id as string | null, ackedAt: value.acked_at as string | null,
    quarantineCode: value.quarantine_code as string | null, quarantineDetailRedacted: value.quarantine_detail_redacted as string | null,
    createdAt: value.created_at as string, updatedAt: value.updated_at as string,
  };
}
function operationRow(value: Record<string, unknown>): GatewayOperation {
  return { operationId: value.operation_id as string, clientId: value.client_id as string, mailbox: value.mailbox as string,
    kind: value.kind as GatewayOperation['kind'], payloadHash: value.payload_hash as string, state: value.state as GatewayOperation['state'],
    resultCode: value.result_code as GatewayOperation['resultCode'], gatewayId: value.gateway_id as string | null,
    leaseGeneration: value.lease_generation as number | null, resultJson: value.result_json as string | null,
    createdAt: value.created_at as string, updatedAt: value.updated_at as string };
}
function eventStatement(database: D1DatabaseLike, event: InboundEvent, selectSql: string, values: unknown[]): D1PreparedStatement {
  return database.prepare(`INSERT OR IGNORE INTO inbound_events
    (event_id,gateway_id,operation_id,kind,actor,lease_generation,detail_redacted,created_at)
    SELECT ?,gateway_id,?,?,?,?,?,? FROM inbound_messages WHERE ${selectSql}`).bind(
    event.eventId, event.operationId, event.kind, event.actor, event.leaseGeneration, event.detailRedacted, event.createdAt, ...values);
}

export class D1GatewayStore implements GatewayStore {
  constructor(private readonly database: D1DatabaseLike) {}
  async getClient(clientId: string): Promise<GatewayClient | null> {
    const value = await d1(() => this.database.prepare('SELECT * FROM gateway_clients WHERE client_id=?').bind(clientId).first<Record<string, unknown>>());
    if (!value) return null;
    let scopes: string[] = [];
    try { const parsed: unknown = JSON.parse(value.scopes as string); if (Array.isArray(parsed) && parsed.every((item) => typeof item === 'string')) scopes = parsed; } catch {}
    return { clientId: value.client_id as string, credentialHash: value.credential_hash as string,
      credentialVersion: value.credential_version as string, mailboxScope: value.mailbox_scope as string, scopes,
      enabled: value.enabled === 1, notBefore: value.not_before as string | null, expiresAt: value.expires_at as string | null };
  }
  async getByIdempotencyKey(key: string): Promise<InboundMessage | null> {
    const value = await d1(() => this.database.prepare('SELECT * FROM inbound_messages WHERE cloud_idempotency_key=?').bind(key).first<Record<string, unknown>>());
    return value ? messageRow(value) : null;
  }
  async getMessage(id: string): Promise<InboundMessage | null> {
    const value = await d1(() => this.database.prepare('SELECT * FROM inbound_messages WHERE gateway_id=?').bind(id).first<Record<string, unknown>>());
    return value ? messageRow(value) : null;
  }
  async hasR2Key(key: string): Promise<boolean> {
    return !!await d1(() => this.database.prepare('SELECT gateway_id FROM inbound_messages WHERE r2_key=?').bind(key).first());
  }
  async getOperation(id: string): Promise<GatewayOperation | null> {
    const value = await d1(() => this.database.prepare('SELECT * FROM gateway_operations WHERE operation_id=?').bind(id).first<Record<string, unknown>>());
    return value ? operationRow(value) : null;
  }

  async insertAvailable(value: InboundMessage, event: InboundEvent): Promise<InsertResult> {
    const insert = this.database.prepare(`INSERT OR IGNORE INTO inbound_messages (
      gateway_id,mailbox,envelope_recipient,cloud_idempotency_key,provider_event_id,r2_key,raw_sha256,raw_size,received_at,status,
      available_at,claimed_by,claim_token_hash,claim_operation_id,last_operation_id,lease_generation,lease_started_at,lease_until,
      claim_count,normalized_message_id,local_json_sha256,local_mail_id,acked_at,quarantine_code,quarantine_detail_redacted,created_at,updated_at
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).bind(
      value.gatewayId,value.mailbox,value.envelopeRecipient,value.cloudIdempotencyKey,value.providerEventId,value.r2Key,value.rawSha256,value.rawSize,
      value.receivedAt,value.status,value.availableAt,value.claimedBy,value.claimTokenHash,value.claimOperationId,value.lastOperationId,value.leaseGeneration,
      value.leaseStartedAt,value.leaseUntil,value.claimCount,value.normalizedMessageId,value.localJsonSha256,value.localMailId,value.ackedAt,
      value.quarantineCode,value.quarantineDetailRedacted,value.createdAt,value.updatedAt);
    const eventInsert = eventStatement(this.database, event, 'gateway_id=? AND cloud_idempotency_key=?', [value.gatewayId, value.cloudIdempotencyKey]);
    const [result] = await d1(() => this.database.batch([insert, eventInsert]));
    if ((result.meta?.changes ?? 0) === 1) return { inserted: true, row: value };
    const duplicate = await this.getByIdempotencyKey(value.cloudIdempotencyKey);
    if (!duplicate) throw new D1StoreError('constraint');
    return { inserted: false, row: duplicate };
  }

  private async begin(operation: OperationIdentity): Promise<GatewayOperation> {
    const insert = this.database.prepare(`INSERT OR IGNORE INTO gateway_operations
      (operation_id,client_id,mailbox,kind,payload_hash,state,result_code,gateway_id,lease_generation,result_json,created_at,updated_at)
      VALUES (?,?,?,?,?,'pending','unknown',NULL,NULL,NULL,?,?)`).bind(
      operation.operationId, operation.clientId, operation.mailbox, operation.kind, operation.payloadHash, operation.now, operation.now);
    await d1(() => insert.run());
    const value = await this.getOperation(operation.operationId);
    if (!value) throw new D1StoreError('unknown');
    if (value.clientId !== operation.clientId || value.mailbox !== operation.mailbox || value.kind !== operation.kind || value.payloadHash !== operation.payloadHash) {
      return { ...value, resultCode: 'conflict', state: 'rejected' };
    }
    return value;
  }
  private replayMutation(value: GatewayOperation): MutationResult | null {
    if (value.resultCode === 'conflict' && value.state === 'rejected') return { code: 'conflict', operation: value };
    if (value.state === 'pending') return null;
    return { code: value.resultCode === 'ok' ? 'idempotent' : value.resultCode as MutationResult['code'], operation: value };
  }
  private async attachRow(result: MutationResult): Promise<MutationResult> {
    if (!result.operation?.gatewayId) return result;
    return { ...result, row: await this.getMessage(result.operation.gatewayId) ?? undefined };
  }
  private async reject(operation: OperationIdentity, code: MutationResult['code'], row?: InboundMessage): Promise<MutationResult> {
    await d1(() => this.database.prepare(`UPDATE gateway_operations SET state='rejected',result_code=?,gateway_id=?,lease_generation=?,
      result_json=?,updated_at=? WHERE operation_id=? AND state='pending'`).bind(code, row?.gatewayId ?? null, row?.leaseGeneration ?? null,
      row ? JSON.stringify({ gatewayId: row.gatewayId, generation: row.leaseGeneration, leaseUntil: row.leaseUntil, status: row.status,
        ackedAt: row.ackedAt, quarantineCode: row.quarantineCode, receivedAt: row.receivedAt, rawSize: row.rawSize, rawSha256: row.rawSha256 }) : null,
      operation.now, operation.operationId).run());
    return { code, row, operation: (await this.getOperation(operation.operationId))! };
  }

  async claimOne(input: Parameters<GatewayStore['claimOne']>[0]): Promise<Awaited<ReturnType<GatewayStore['claimOne']>>> {
    const started = await this.begin(input.operation);
    if (started.resultCode === 'conflict') return { code: 'conflict', operation: started };
    if (started.state !== 'pending') {
      if (started.resultCode === 'empty') return { code: 'empty', operation: started };
      return { code: 'idempotent', row: started.gatewayId ? await this.getMessage(started.gatewayId) ?? undefined : undefined, operation: started };
    }
    const update = this.database.prepare(`UPDATE inbound_messages SET status='claimed',claimed_by=?,claim_token_hash=?,
      claim_operation_id=?,last_operation_id=?,lease_generation=lease_generation+1,lease_started_at=?,lease_until=?,claim_count=claim_count+1,updated_at=?
      WHERE gateway_id=(SELECT gateway_id FROM inbound_messages WHERE mailbox=? AND
        (status='available' OR (status='claimed' AND lease_until<=?)) ORDER BY received_at,gateway_id LIMIT 1)
      AND (status='available' OR (status='claimed' AND lease_until<=?))
      AND EXISTS(SELECT 1 FROM gateway_operations WHERE operation_id=? AND state='pending')`).bind(
      input.clientId,input.tokenHash,input.operation.operationId,input.operation.operationId,input.now,input.leaseUntil,input.now,
      input.mailbox,input.now,input.now,input.operation.operationId);
    const event = eventStatement(this.database, input.event, 'claim_operation_id=?', [input.operation.operationId]);
    const finish = this.database.prepare(`UPDATE gateway_operations SET state='committed',
      result_code=CASE WHEN EXISTS(SELECT 1 FROM inbound_messages WHERE claim_operation_id=?) THEN 'ok' ELSE 'empty' END,
      gateway_id=(SELECT gateway_id FROM inbound_messages WHERE claim_operation_id=?),
      lease_generation=(SELECT lease_generation FROM inbound_messages WHERE claim_operation_id=?),
      result_json=(SELECT json_object('gatewayId',gateway_id,'generation',lease_generation,'leaseUntil',lease_until,
        'receivedAt',received_at,'rawSize',raw_size,'rawSha256',raw_sha256,'status',status) FROM inbound_messages WHERE claim_operation_id=?),updated_at=?
      WHERE operation_id=? AND state='pending'`).bind(input.operation.operationId,input.operation.operationId,input.operation.operationId,
      input.operation.operationId,input.now,input.operation.operationId);
    await d1(() => this.database.batch([update,event,finish]));
    const operation = (await this.getOperation(input.operation.operationId))!;
    if (operation.state === 'pending') throw new D1StoreError('unknown');
    if (operation.resultCode === 'empty') return { code: 'empty', operation };
    return { code: 'ok', row: (await this.getMessage(operation.gatewayId!))!, operation };
  }

  private async classify(gatewayId: string, identity: Parameters<GatewayStore['renewLease']>[0]['identity'], now: string): Promise<MutationResult> {
    const value = await this.getMessage(gatewayId);
    if (!value) return { code: 'not_found' };
    if (value.status === 'quarantined') return { code: 'quarantined', row: value };
    if (value.status !== 'claimed' || value.claimedBy !== identity.clientId || value.claimTokenHash !== identity.tokenHash || value.leaseGeneration !== identity.generation) return { code: 'forbidden', row: value };
    if (!value.leaseUntil || value.leaseUntil <= now) return { code: 'expired', row: value };
    return { code: 'conflict', row: value };
  }

  async renewLease(input: Parameters<GatewayStore['renewLease']>[0]): Promise<MutationResult> {
    const started = await this.begin(input.operation); const replay = this.replayMutation(started); if (replay) return this.attachRow(replay);
    const update = this.database.prepare(`UPDATE inbound_messages SET lease_until=?,updated_at=?,last_operation_id=?
      WHERE gateway_id=? AND status='claimed' AND claimed_by=? AND claim_token_hash=? AND lease_generation=? AND lease_until>?
      AND EXISTS(SELECT 1 FROM gateway_operations WHERE operation_id=? AND state='pending')`).bind(
      input.leaseUntil,input.now,input.operation.operationId,input.gatewayId,input.identity.clientId,input.identity.tokenHash,
      input.identity.generation,input.now,input.operation.operationId);
    await this.mutationBatch(input.operation, input.event, update, input.gatewayId);
    const operation = (await this.getOperation(input.operation.operationId))!;
    if (operation.state !== 'pending') return { code: 'ok', row: (await this.getMessage(input.gatewayId))!, operation };
    const classified = await this.classify(input.gatewayId,input.identity,input.now); return this.reject(input.operation,classified.code,classified.row);
  }

  private async mutationBatch(operation: OperationIdentity, event: InboundEvent, update: D1PreparedStatement, gatewayId: string): Promise<void> {
    const eventInsert = eventStatement(this.database,event,'gateway_id=? AND last_operation_id=?',[gatewayId,operation.operationId]);
    const finish = this.database.prepare(`UPDATE gateway_operations SET state='committed',result_code='ok',gateway_id=?,
      lease_generation=(SELECT lease_generation FROM inbound_messages WHERE gateway_id=? AND last_operation_id=?),
      result_json=(SELECT json_object('gatewayId',gateway_id,'generation',lease_generation,'leaseUntil',lease_until,
        'status',status,'ackedAt',acked_at,'quarantineCode',quarantine_code) FROM inbound_messages WHERE gateway_id=? AND last_operation_id=?),updated_at=?
      WHERE operation_id=? AND state='pending' AND EXISTS(SELECT 1 FROM inbound_messages WHERE gateway_id=? AND last_operation_id=?)`).bind(
      gatewayId,gatewayId,operation.operationId,gatewayId,operation.operationId,operation.now,operation.operationId,gatewayId,operation.operationId);
    await d1(() => this.database.batch([update,eventInsert,finish]));
  }

  async ack(input: Parameters<GatewayStore['ack']>[0]): Promise<MutationResult> {
    const started = await this.begin(input.operation); const replay = this.replayMutation(started); if (replay) return this.attachRow(replay);
    const ack = this.database.prepare(`UPDATE inbound_messages SET status='acked',normalized_message_id=?,local_json_sha256=?,local_mail_id=?,
      acked_at=?,lease_until=NULL,updated_at=?,last_operation_id=? WHERE gateway_id=? AND status='claimed' AND claimed_by=? AND claim_token_hash=?
      AND lease_generation=? AND lease_until>? AND NOT EXISTS(SELECT 1 FROM inbound_messages other WHERE other.mailbox=inbound_messages.mailbox
        AND other.normalized_message_id=? AND other.raw_sha256<>inbound_messages.raw_sha256)
      AND EXISTS(SELECT 1 FROM gateway_operations WHERE operation_id=? AND state='pending')`).bind(
      input.proof.normalizedMessageId,input.proof.localJsonSha256,input.proof.localMailId,input.now,input.now,input.operation.operationId,
      input.gatewayId,input.identity.clientId,input.identity.tokenHash,input.identity.generation,input.now,input.proof.normalizedMessageId,input.operation.operationId);
    const quarantine = this.database.prepare(`UPDATE inbound_messages SET status='quarantined',quarantine_code='MESSAGE_ID_CONFLICT',
      quarantine_detail_redacted='normalized_identity_conflict',lease_until=NULL,updated_at=?,last_operation_id=?
      WHERE gateway_id=? AND status='claimed' AND claimed_by=? AND claim_token_hash=? AND lease_generation=? AND lease_until>?
      AND EXISTS(SELECT 1 FROM inbound_messages other WHERE other.mailbox=inbound_messages.mailbox AND other.normalized_message_id=?
        AND other.raw_sha256<>inbound_messages.raw_sha256) AND EXISTS(SELECT 1 FROM gateway_operations WHERE operation_id=? AND state='pending')`).bind(
      input.now,input.operation.operationId,input.gatewayId,input.identity.clientId,input.identity.tokenHash,input.identity.generation,input.now,
      input.proof.normalizedMessageId,input.operation.operationId);
    const event = this.database.prepare(`INSERT OR IGNORE INTO inbound_events
      (event_id,gateway_id,operation_id,kind,actor,lease_generation,detail_redacted,created_at)
      SELECT ?,gateway_id,?,CASE WHEN status='acked' THEN 'acked' ELSE 'quarantined' END,?,lease_generation,
      CASE WHEN status='acked' THEN ? ELSE '{"code":"MESSAGE_ID_CONFLICT"}' END,? FROM inbound_messages
      WHERE gateway_id=? AND last_operation_id=?`).bind(input.event.eventId,input.operation.operationId,input.event.actor,
      input.event.detailRedacted,input.now,input.gatewayId,input.operation.operationId);
    const finish = this.database.prepare(`UPDATE gateway_operations SET
      state=CASE WHEN (SELECT status FROM inbound_messages WHERE gateway_id=? AND last_operation_id=?)='acked' THEN 'committed' ELSE 'rejected' END,
      result_code=CASE WHEN (SELECT status FROM inbound_messages WHERE gateway_id=? AND last_operation_id=?)='acked' THEN 'ok' ELSE 'conflict' END,
      gateway_id=?,lease_generation=(SELECT lease_generation FROM inbound_messages WHERE gateway_id=? AND last_operation_id=?),
      result_json=(SELECT json_object('gatewayId',gateway_id,'generation',lease_generation,'leaseUntil',lease_until,
        'status',status,'ackedAt',acked_at,'quarantineCode',quarantine_code) FROM inbound_messages WHERE gateway_id=? AND last_operation_id=?),updated_at=?
      WHERE operation_id=? AND state='pending' AND EXISTS(SELECT 1 FROM inbound_messages WHERE gateway_id=? AND last_operation_id=?)`).bind(
      input.gatewayId,input.operation.operationId,input.gatewayId,input.operation.operationId,input.gatewayId,input.gatewayId,input.operation.operationId,
      input.gatewayId,input.operation.operationId,input.now,input.operation.operationId,input.gatewayId,input.operation.operationId);
    await d1(() => this.database.batch([ack,quarantine,event,finish]));
    const operation = (await this.getOperation(input.operation.operationId))!;
    if (operation.state !== 'pending') return { code: operation.resultCode as MutationResult['code'], row: (await this.getMessage(input.gatewayId))!, operation };
    const classified = await this.classify(input.gatewayId,input.identity,input.now); return this.reject(input.operation,classified.code,classified.row);
  }

  async quarantine(input: Parameters<GatewayStore['quarantine']>[0]): Promise<MutationResult> {
    const started = await this.begin(input.operation); const replay = this.replayMutation(started); if (replay) return this.attachRow(replay);
    const identityClause = input.identity ? ` AND status='claimed' AND claimed_by=? AND claim_token_hash=? AND lease_generation=? AND lease_until>?` : ` AND status IN ('available','claimed')`;
    const values: unknown[] = [input.code,input.detailRedacted ?? null,input.now,input.operation.operationId,input.gatewayId];
    if (input.identity) values.push(input.identity.clientId,input.identity.tokenHash,input.identity.generation,input.now);
    values.push(input.operation.operationId);
    const update = this.database.prepare(`UPDATE inbound_messages SET status='quarantined',quarantine_code=?,quarantine_detail_redacted=?,
      lease_until=NULL,updated_at=?,last_operation_id=? WHERE gateway_id=?${identityClause}
      AND EXISTS(SELECT 1 FROM gateway_operations WHERE operation_id=? AND state='pending')`).bind(...values);
    await this.mutationBatch(input.operation,input.event,update,input.gatewayId);
    const operation = (await this.getOperation(input.operation.operationId))!;
    if (operation.state !== 'pending') return { code: 'ok', row: (await this.getMessage(input.gatewayId))!, operation };
    if (input.identity) { const classified = await this.classify(input.gatewayId,input.identity,input.now); return this.reject(input.operation,classified.code,classified.row); }
    const current = await this.getMessage(input.gatewayId); return this.reject(input.operation,current ? 'conflict' : 'not_found',current ?? undefined);
  }
}

function metadata(key: string, value: R2ObjectLike): RawObjectMetadata {
  return { key, size: value.size, uploadedAt: value.customMetadata?.uploadedAt ?? value.uploaded?.toISOString() ?? '', metadata: { ...(value.customMetadata ?? {}) } };
}
export class R2RawObjectStore implements RawObjectStore {
  constructor(private readonly bucket: R2BucketLike) {}
  async putIfAbsent(key: string, bytes: Uint8Array, customMetadata: Record<string, string>): Promise<boolean> {
    const headers = new Headers(); headers.set('If-None-Match', '*');
    const digest = await crypto.subtle.digest('SHA-256', Uint8Array.from(bytes).buffer);
    const result = await this.bucket.put(key, bytes, { onlyIf: headers, customMetadata, sha256: digest });
    return result !== null;
  }
  async get(key: string): Promise<RawObject | null> { const value = await this.bucket.get(key); return value ? { bytes: new Uint8Array(await value.arrayBuffer()), metadata: { ...(value.customMetadata ?? {}) } } : null; }
  async head(key: string): Promise<RawObjectMetadata | null> { const value = await this.bucket.head(key); return value ? metadata(key,value) : null; }
  async list(input: { prefix: string; cursor?: string; limit: number }): Promise<RawObjectList> {
    const result = await this.bucket.list({ prefix: input.prefix, cursor: input.cursor, limit: input.limit, include: ['customMetadata'] });
    return { objects: result.objects.map((value) => metadata(value.key ?? '',value)), truncated: result.truncated, ...(result.cursor ? { cursor: result.cursor } : {}) };
  }
}
