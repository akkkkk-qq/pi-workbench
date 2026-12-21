export type InboundStatus = 'available' | 'claimed' | 'acked' | 'quarantined';
export type OperationKind = 'claim' | 'lease' | 'ack' | 'quarantine';
export type OperationState = 'pending' | 'committed' | 'rejected';

export interface InboundMessage {
  gatewayId: string;
  mailbox: string;
  envelopeRecipient: string;
  cloudIdempotencyKey: string;
  providerEventId: string | null;
  r2Key: string;
  rawSha256: string;
  rawSize: number;
  receivedAt: string;
  status: InboundStatus;
  availableAt: string;
  claimedBy: string | null;
  claimTokenHash: string | null;
  claimOperationId: string | null;
  lastOperationId: string | null;
  leaseGeneration: number;
  leaseStartedAt: string | null;
  leaseUntil: string | null;
  claimCount: number;
  normalizedMessageId: string | null;
  localJsonSha256: string | null;
  localMailId: string | null;
  ackedAt: string | null;
  quarantineCode: string | null;
  quarantineDetailRedacted: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface GatewayClient {
  clientId: string;
  credentialHash: string;
  credentialVersion: string;
  mailboxScope: string;
  scopes: string[];
  enabled: boolean;
  notBefore: string | null;
  expiresAt: string | null;
}

export interface InboundEvent {
  eventId: string;
  gatewayId: string;
  operationId: string | null;
  kind: string;
  actor: string;
  leaseGeneration: number | null;
  detailRedacted: string | null;
  createdAt: string;
}

export interface GatewayOperation {
  operationId: string;
  clientId: string;
  mailbox: string;
  kind: OperationKind;
  payloadHash: string;
  state: OperationState;
  resultCode: MutationCode | 'empty' | 'unknown';
  gatewayId: string | null;
  leaseGeneration: number | null;
  resultJson: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface OperationIdentity {
  operationId: string;
  clientId: string;
  mailbox: string;
  kind: OperationKind;
  payloadHash: string;
  now: string;
}

export interface ClaimIdentity {
  clientId: string;
  tokenHash: string;
  generation: number;
}

export interface AckProof {
  normalizedMessageId: string;
  localJsonSha256: string;
  localMailId: string;
}

export type MutationCode =
  | 'ok'
  | 'idempotent'
  | 'not_found'
  | 'forbidden'
  | 'expired'
  | 'conflict'
  | 'quarantined';

export interface MutationResult {
  code: MutationCode;
  row?: InboundMessage;
  operation?: GatewayOperation;
}

export interface ClaimResult {
  code: 'ok' | 'idempotent' | 'conflict' | 'empty';
  row?: InboundMessage;
  operation?: GatewayOperation;
}

export interface InsertResult {
  inserted: boolean;
  row: InboundMessage;
}

export interface GatewayStore {
  getClient(clientId: string): Promise<GatewayClient | null>;
  getByIdempotencyKey(key: string): Promise<InboundMessage | null>;
  insertAvailable(row: InboundMessage, event: InboundEvent): Promise<InsertResult>;
  getMessage(gatewayId: string): Promise<InboundMessage | null>;
  hasR2Key(key: string): Promise<boolean>;
  getOperation(operationId: string): Promise<GatewayOperation | null>;
  claimOne(input: {
    operation: OperationIdentity;
    mailbox: string;
    clientId: string;
    tokenHash: string;
    now: string;
    leaseUntil: string;
    event: InboundEvent;
  }): Promise<ClaimResult>;
  renewLease(input: {
    operation: OperationIdentity;
    gatewayId: string;
    identity: ClaimIdentity;
    now: string;
    leaseUntil: string;
    event: InboundEvent;
  }): Promise<MutationResult>;
  ack(input: {
    operation: OperationIdentity;
    gatewayId: string;
    identity: ClaimIdentity;
    proof: AckProof;
    now: string;
    event: InboundEvent;
  }): Promise<MutationResult>;
  quarantine(input: {
    operation: OperationIdentity;
    gatewayId: string;
    identity?: ClaimIdentity;
    code: string;
    detailRedacted?: string;
    now: string;
    event: InboundEvent;
  }): Promise<MutationResult>;
}

export interface RawObject {
  bytes: Uint8Array;
  metadata: Record<string, string>;
}

export interface RawObjectMetadata {
  key: string;
  size: number;
  uploadedAt: string;
  metadata: Record<string, string>;
}

export interface RawObjectList {
  objects: RawObjectMetadata[];
  truncated: boolean;
  cursor?: string;
}

export interface RawObjectStore {
  putIfAbsent(key: string, bytes: Uint8Array, metadata: Record<string, string>): Promise<boolean>;
  get(key: string): Promise<RawObject | null>;
  head(key: string): Promise<RawObjectMetadata | null>;
  list(input: { prefix: string; cursor?: string; limit: number }): Promise<RawObjectList>;
}

export interface GatewayClock { now(): Date; }
export interface GatewayRandom { bytes(length: number): Uint8Array; }
export interface GatewayLogger {
  info(event: string, fields: Record<string, string | number | boolean | null>): void;
  error(event: string, fields: Record<string, string | number | boolean | null>): void;
}

export interface GatewayConfig {
  mailbox: string;
  maxRawBytes: number;
  claimLimit: number;
  initialLeaseSeconds: number;
  maxLeaseSeconds: number;
  maxLeaseLifetimeSeconds: number;
  apiBodyMaxBytes: number;
}

export interface GatewaySecurity {
  activeCredentialVersion: string;
  credentialPeppers: Readonly<Record<string, string>>;
  claimTokenPepper: string;
}
