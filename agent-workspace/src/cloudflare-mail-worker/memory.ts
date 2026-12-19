import {
  type GatewayClient,
  type GatewayOperation,
  type GatewayStore,
  type InboundEvent,
  type InboundMessage,
  type InsertResult,
  type MutationResult,
  type OperationIdentity,
  type RawObject,
  type RawObjectList,
  type RawObjectMetadata,
  type RawObjectStore,
} from './contracts.ts';

function copyRow(row: InboundMessage): InboundMessage { return { ...row }; }
function copyOperation(value: GatewayOperation): GatewayOperation { return { ...value }; }

/** Offline-only deterministic D1 substitute. It deliberately models one serialized writer. */
export class MemoryGatewayStore implements GatewayStore {
  readonly messages = new Map<string, InboundMessage>();
  readonly clients = new Map<string, GatewayClient>();
  readonly events: InboundEvent[] = [];
  readonly operations = new Map<string, GatewayOperation>();
  failNextInsert = false;
  private tail: Promise<void> = Promise.resolve();

  private async transaction<T>(operation: () => T | Promise<T>): Promise<T> {
    let release!: () => void;
    const preceding = this.tail;
    this.tail = new Promise<void>((resolve) => { release = resolve; });
    await preceding;
    try { return await operation(); } finally { release(); }
  }
  addClient(client: GatewayClient): void { this.clients.set(client.clientId, { ...client, scopes: [...client.scopes] }); }
  async getClient(clientId: string): Promise<GatewayClient | null> {
    const value = this.clients.get(clientId); return value ? { ...value, scopes: [...value.scopes] } : null;
  }
  async getByIdempotencyKey(key: string): Promise<InboundMessage | null> {
    const value = [...this.messages.values()].find((candidate) => candidate.cloudIdempotencyKey === key); return value ? copyRow(value) : null;
  }
  async getMessage(gatewayId: string): Promise<InboundMessage | null> { const value = this.messages.get(gatewayId); return value ? copyRow(value) : null; }
  async hasR2Key(key: string): Promise<boolean> { return [...this.messages.values()].some((value) => value.r2Key === key); }
  async getOperation(id: string): Promise<GatewayOperation | null> { const value = this.operations.get(id); return value ? copyOperation(value) : null; }

  async insertAvailable(row: InboundMessage, event: InboundEvent): Promise<InsertResult> {
    return this.transaction(() => {
      if (this.failNextInsert) { this.failNextInsert = false; throw new Error('synthetic D1 insertion failure'); }
      const duplicate = [...this.messages.values()].find((candidate) => candidate.cloudIdempotencyKey === row.cloudIdempotencyKey);
      if (duplicate) return { inserted: false, row: copyRow(duplicate) };
      if ([...this.messages.values()].some((candidate) => candidate.r2Key === row.r2Key)) throw new Error('duplicate R2 key');
      this.messages.set(row.gatewayId, copyRow(row)); this.events.push({ ...event, gatewayId: row.gatewayId });
      return { inserted: true, row: copyRow(row) };
    });
  }

  private replay(operation: OperationIdentity): GatewayOperation | 'conflict' | null {
    const existing = this.operations.get(operation.operationId);
    if (!existing) return null;
    if (existing.clientId !== operation.clientId || existing.mailbox !== operation.mailbox || existing.kind !== operation.kind || existing.payloadHash !== operation.payloadHash) return 'conflict';
    return copyOperation(existing);
  }
  private finish(operation: OperationIdentity, resultCode: GatewayOperation['resultCode'], row?: InboundMessage): GatewayOperation {
    const value: GatewayOperation = { operationId: operation.operationId, clientId: operation.clientId, mailbox: operation.mailbox,
      kind: operation.kind, payloadHash: operation.payloadHash, state: resultCode === 'ok' || resultCode === 'empty' ? 'committed' : 'rejected',
      resultCode, gatewayId: row?.gatewayId ?? null, leaseGeneration: row?.leaseGeneration ?? null, resultJson: row ? JSON.stringify({
        gatewayId: row.gatewayId, generation: row.leaseGeneration, leaseUntil: row.leaseUntil, status: row.status,
        ackedAt: row.ackedAt, quarantineCode: row.quarantineCode, receivedAt: row.receivedAt, rawSize: row.rawSize, rawSha256: row.rawSha256,
      }) : null,
      createdAt: operation.now, updatedAt: operation.now };
    this.operations.set(value.operationId, value); return value;
  }

  async claimOne(input: Parameters<GatewayStore['claimOne']>[0]): Promise<Awaited<ReturnType<GatewayStore['claimOne']>>> {
    return this.transaction(() => {
      const replay = this.replay(input.operation);
      if (replay === 'conflict') return { code: 'conflict' };
      if (replay) return replay.resultCode === 'empty' ? { code: 'empty', operation: replay } : { code: 'idempotent', row: replay.gatewayId ? copyRow(this.messages.get(replay.gatewayId)!) : undefined, operation: replay };
      const row = [...this.messages.values()].filter((candidate) => candidate.mailbox === input.mailbox
        && (candidate.status === 'available' || (candidate.status === 'claimed' && !!candidate.leaseUntil && candidate.leaseUntil <= input.now)))
        .sort((left, right) => left.receivedAt.localeCompare(right.receivedAt) || left.gatewayId.localeCompare(right.gatewayId))[0];
      if (!row) return { code: 'empty', operation: this.finish(input.operation, 'empty') };
      row.status = 'claimed'; row.claimedBy = input.clientId; row.claimTokenHash = input.tokenHash; row.claimOperationId = input.operation.operationId;
      row.lastOperationId = input.operation.operationId; row.leaseGeneration += 1; row.leaseStartedAt = input.now; row.leaseUntil = input.leaseUntil;
      row.claimCount += 1; row.updatedAt = input.now;
      this.events.push({ ...input.event, gatewayId: row.gatewayId, operationId: input.operation.operationId, leaseGeneration: row.leaseGeneration, createdAt: input.now });
      return { code: 'ok', row: copyRow(row), operation: this.finish(input.operation, 'ok', row) };
    });
  }

  private claimResult(row: InboundMessage | undefined, identity: Parameters<GatewayStore['renewLease']>[0]['identity'], now: string): MutationResult | null {
    if (!row) return { code: 'not_found' };
    if (row.status === 'quarantined') return { code: 'quarantined', row: copyRow(row) };
    if (row.status !== 'claimed' || row.claimedBy !== identity.clientId || row.claimTokenHash !== identity.tokenHash || row.leaseGeneration !== identity.generation) return { code: 'forbidden', row: copyRow(row) };
    if (!row.leaseUntil || row.leaseUntil <= now) return { code: 'expired', row: copyRow(row) };
    return null;
  }
  private replayMutation(operation: OperationIdentity): MutationResult | null {
    const replay = this.replay(operation);
    if (replay === 'conflict') return { code: 'conflict' };
    if (!replay) return null;
    const row = replay.gatewayId ? this.messages.get(replay.gatewayId) : undefined;
    return { code: replay.resultCode === 'ok' ? 'idempotent' : replay.resultCode as MutationResult['code'], row: row ? copyRow(row) : undefined, operation: replay };
  }
  private reject(operation: OperationIdentity, result: MutationResult): MutationResult {
    return { ...result, operation: this.finish(operation, result.code, result.row) };
  }

  async renewLease(input: Parameters<GatewayStore['renewLease']>[0]): Promise<MutationResult> {
    return this.transaction(() => {
      const replay = this.replayMutation(input.operation); if (replay) return replay;
      const row = this.messages.get(input.gatewayId); const invalid = this.claimResult(row, input.identity, input.now);
      if (invalid) return this.reject(input.operation, invalid);
      row!.leaseUntil = input.leaseUntil; row!.updatedAt = input.now; row!.lastOperationId = input.operation.operationId;
      this.events.push({ ...input.event, operationId: input.operation.operationId, createdAt: input.now });
      return { code: 'ok', row: copyRow(row!), operation: this.finish(input.operation, 'ok', row) };
    });
  }

  async ack(input: Parameters<GatewayStore['ack']>[0]): Promise<MutationResult> {
    return this.transaction(() => {
      const replay = this.replayMutation(input.operation); if (replay) return replay;
      const row = this.messages.get(input.gatewayId); const invalid = this.claimResult(row, input.identity, input.now);
      if (invalid) return this.reject(input.operation, invalid);
      const conflict = [...this.messages.values()].find((candidate) => candidate.gatewayId !== row!.gatewayId && candidate.mailbox === row!.mailbox
        && candidate.normalizedMessageId === input.proof.normalizedMessageId && candidate.rawSha256 !== row!.rawSha256);
      if (conflict) {
        row!.status = 'quarantined'; row!.quarantineCode = 'MESSAGE_ID_CONFLICT'; row!.quarantineDetailRedacted = 'normalized_identity_conflict';
        row!.leaseUntil = null; row!.lastOperationId = input.operation.operationId; row!.updatedAt = input.now;
        this.events.push({ ...input.event, operationId: input.operation.operationId, kind: 'quarantined', detailRedacted: '{"code":"MESSAGE_ID_CONFLICT"}', createdAt: input.now });
        return this.reject(input.operation, { code: 'conflict', row: copyRow(row!) });
      }
      row!.status = 'acked'; row!.normalizedMessageId = input.proof.normalizedMessageId; row!.localJsonSha256 = input.proof.localJsonSha256;
      row!.localMailId = input.proof.localMailId; row!.ackedAt = input.now; row!.leaseUntil = null; row!.lastOperationId = input.operation.operationId; row!.updatedAt = input.now;
      this.events.push({ ...input.event, operationId: input.operation.operationId, createdAt: input.now });
      return { code: 'ok', row: copyRow(row!), operation: this.finish(input.operation, 'ok', row) };
    });
  }

  async quarantine(input: Parameters<GatewayStore['quarantine']>[0]): Promise<MutationResult> {
    return this.transaction(() => {
      const replay = this.replayMutation(input.operation); if (replay) return replay;
      const row = this.messages.get(input.gatewayId);
      if (!row) return this.reject(input.operation, { code: 'not_found' });
      if (row.status === 'acked') return this.reject(input.operation, { code: 'conflict', row: copyRow(row) });
      if (row.status === 'quarantined') return this.reject(input.operation, { code: row.quarantineCode === input.code ? 'ok' : 'conflict', row: copyRow(row) });
      if (input.identity) { const invalid = this.claimResult(row, input.identity, input.now); if (invalid) return this.reject(input.operation, invalid); }
      row.status = 'quarantined'; row.quarantineCode = input.code; row.quarantineDetailRedacted = input.detailRedacted ?? null;
      row.leaseUntil = null; row.lastOperationId = input.operation.operationId; row.updatedAt = input.now;
      this.events.push({ ...input.event, operationId: input.operation.operationId, createdAt: input.now });
      return { code: 'ok', row: copyRow(row), operation: this.finish(input.operation, 'ok', row) };
    });
  }
}

export class MemoryRawObjectStore implements RawObjectStore {
  readonly objects = new Map<string, RawObject>();
  readonly putAttempts: string[] = [];
  async putIfAbsent(key: string, bytes: Uint8Array, metadata: Record<string, string>): Promise<boolean> {
    this.putAttempts.push(key); if (this.objects.has(key)) return false;
    this.objects.set(key, { bytes: bytes.slice(), metadata: { ...metadata } }); return true;
  }
  async get(key: string): Promise<RawObject | null> { const value = this.objects.get(key); return value ? { bytes: value.bytes.slice(), metadata: { ...value.metadata } } : null; }
  async head(key: string): Promise<RawObjectMetadata | null> {
    const value = this.objects.get(key); if (!value) return null;
    return { key, size: value.bytes.byteLength, uploadedAt: value.metadata.uploadedAt ?? '', metadata: { ...value.metadata } };
  }
  async list(input: { prefix: string; cursor?: string; limit: number }): Promise<RawObjectList> {
    const keys = [...this.objects.keys()].filter((key) => key.startsWith(input.prefix)).sort();
    const start = input.cursor ? Math.max(0, keys.findIndex((key) => key > input.cursor!)) : 0;
    const selected = keys.slice(start, start + input.limit); const truncated = start + selected.length < keys.length;
    return { objects: (await Promise.all(selected.map((key) => this.head(key)))).filter((value): value is RawObjectMetadata => !!value),
      truncated, ...(truncated && selected.length ? { cursor: selected.at(-1) } : {}) };
  }
}
