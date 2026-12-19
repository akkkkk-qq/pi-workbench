import { D1GatewayStore, D1StoreError, R2RawObjectStore, type D1DatabaseLike, type R2BucketLike } from './d1-store.ts';
import { GatewayError, MailGateway, PLATFORM_MAX_RAW_BYTES, quietLogger, systemClock, systemRandom } from './gateway.ts';
import type { GatewayConfig, GatewayLogger, GatewaySecurity } from './contracts.ts';

export interface WorkerEnv {
  MAIL_D1: D1DatabaseLike;
  MAIL_R2: R2BucketLike;
  TARGET_MAILBOX: string;
  MAX_RAW_BYTES: string;
  CLAIM_LIMIT: string;
  INITIAL_LEASE_SECONDS: string;
  MAX_LEASE_SECONDS: string;
  MAX_LEASE_LIFETIME_SECONDS: string;
  API_BODY_MAX_BYTES: string;
  CREDENTIAL_PEPPER: string; // encrypted Worker Secret, never a plain vars value
  CREDENTIAL_PEPPER_VERSION: string;
  PREVIOUS_CREDENTIAL_PEPPER?: string; // optional encrypted Secret during bounded rotation
  PREVIOUS_CREDENTIAL_PEPPER_VERSION?: string;
  CLAIM_TOKEN_PEPPER: string; // independent encrypted Worker Secret
}
export interface EmailMessageLike { to: string; raw: ReadableStream<Uint8Array>; rawSize: number; setReject(reason: string): void; }

function integer(value: string, name: string, maximum: number): number {
  if (!/^\d+$/.test(value)) throw new Error(`missing or invalid ${name}`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > maximum) throw new Error(`missing or invalid ${name}`);
  return parsed;
}
export function configFromEnv(env: WorkerEnv): GatewayConfig {
  return {
    mailbox: env.TARGET_MAILBOX,
    maxRawBytes: integer(env.MAX_RAW_BYTES, 'MAX_RAW_BYTES', PLATFORM_MAX_RAW_BYTES),
    claimLimit: integer(env.CLAIM_LIMIT, 'CLAIM_LIMIT', 50),
    initialLeaseSeconds: integer(env.INITIAL_LEASE_SECONDS, 'INITIAL_LEASE_SECONDS', 86_400),
    maxLeaseSeconds: integer(env.MAX_LEASE_SECONDS, 'MAX_LEASE_SECONDS', 86_400),
    maxLeaseLifetimeSeconds: integer(env.MAX_LEASE_LIFETIME_SECONDS, 'MAX_LEASE_LIFETIME_SECONDS', 604_800),
    apiBodyMaxBytes: integer(env.API_BODY_MAX_BYTES, 'API_BODY_MAX_BYTES', 65_536),
  };
}
export function securityFromEnv(env: WorkerEnv): GatewaySecurity {
  const peppers: Record<string, string> = { [env.CREDENTIAL_PEPPER_VERSION]: env.CREDENTIAL_PEPPER };
  if (env.PREVIOUS_CREDENTIAL_PEPPER || env.PREVIOUS_CREDENTIAL_PEPPER_VERSION) {
    if (!env.PREVIOUS_CREDENTIAL_PEPPER || !env.PREVIOUS_CREDENTIAL_PEPPER_VERSION) throw new Error('incomplete previous credential pepper');
    if (env.PREVIOUS_CREDENTIAL_PEPPER_VERSION === env.CREDENTIAL_PEPPER_VERSION) throw new Error('credential pepper versions must be distinct');
    peppers[env.PREVIOUS_CREDENTIAL_PEPPER_VERSION] = env.PREVIOUS_CREDENTIAL_PEPPER;
  }
  return { activeCredentialVersion: env.CREDENTIAL_PEPPER_VERSION, credentialPeppers: peppers, claimTokenPepper: env.CLAIM_TOKEN_PEPPER };
}
function service(env: WorkerEnv, logger: GatewayLogger = quietLogger): MailGateway {
  return new MailGateway(new D1GatewayStore(env.MAIL_D1), new R2RawObjectStore(env.MAIL_R2), configFromEnv(env), securityFromEnv(env), systemClock, systemRandom, logger);
}
function response(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
}
async function body(request: Request, maximum: number): Promise<unknown> {
  const length = request.headers.get('content-length');
  if (length && (!/^\d+$/.test(length) || Number(length) > maximum)) throw new GatewayError(413, 'REQUEST_TOO_LARGE');
  const text = await request.text();
  if (new TextEncoder().encode(text).byteLength > maximum) throw new GatewayError(413, 'REQUEST_TOO_LARGE');
  if (!text) return {};
  try { return JSON.parse(text); } catch { throw new GatewayError(400, 'BAD_JSON'); }
}
function clientHeaders(request: Request): { clientId: string | null; credential: string | null } {
  const authorization = request.headers.get('authorization');
  return { clientId: request.headers.get('x-gateway-client'), credential: authorization?.startsWith('Bearer ') ? authorization.slice(7) : null };
}
function claimHeaders(request: Request, value: unknown): { token: string | null; generation: unknown } {
  const parsed = value && typeof value === 'object' ? value as Record<string, unknown> : {};
  const generationHeader = request.headers.get('x-lease-generation');
  return { token: request.headers.get('x-claim-token'), generation: generationHeader && /^\d+$/.test(generationHeader) ? Number(generationHeader) : parsed.generation };
}
function operationId(request: Request, value: unknown): unknown {
  const parsed = value && typeof value === 'object' ? value as Record<string, unknown> : {};
  return request.headers.get('x-operation-id') ?? parsed.operationId;
}

export async function handleGatewayRequest(request: Request, api: MailGateway, configuredMailbox: string): Promise<Response> {
  const url = new URL(request.url); const credentials = clientHeaders(request);
  if (request.method === 'POST' && url.pathname === '/v1/inbound/claims') {
    const value = await body(request, api.apiBodyMaxBytes) as Record<string, unknown>;
    if (value.mailbox !== configuredMailbox) throw new GatewayError(403, 'MAILBOX_SCOPE_DENIED');
    const client = await api.authenticate(credentials.clientId, credentials.credential, configuredMailbox, 'claim');
    return response({ claims: await api.claim(client, value.limit, value.operationIds) });
  }
  const operationMatch = /^\/v1\/operations\/([A-Za-z0-9_-]{16,100})$/.exec(url.pathname);
  if (operationMatch && request.method === 'GET') {
    const client = await api.authenticate(credentials.clientId, credentials.credential, configuredMailbox, 'status');
    return response(await api.operationStatus(client, operationMatch[1]));
  }
  const match = /^\/v1\/inbound\/([0-9a-f]{32})\/(raw|status|lease|ack|quarantine-report)$/.exec(url.pathname);
  if (!match) throw new GatewayError(404, 'NOT_FOUND');
  const [, gatewayId, action] = match;
  if (action === 'status' && request.method === 'GET') {
    const client = await api.authenticate(credentials.clientId, credentials.credential, configuredMailbox, 'status'); return response(await api.status(client, gatewayId));
  }
  if (action === 'raw' && request.method === 'GET') {
    const client = await api.authenticate(credentials.clientId, credentials.credential, configuredMailbox, 'read'); const claim = claimHeaders(request, {});
    const bytes = await api.raw(client, gatewayId, claim.token, claim.generation);
    return new Response(Uint8Array.from(bytes).buffer, { status: 200, headers: { 'content-type': 'application/octet-stream',
      'content-length': String(bytes.byteLength), 'cache-control': 'no-store', 'content-disposition': 'attachment; filename="message.eml"' } });
  }
  if (action === 'lease' && request.method === 'POST') {
    const value = await body(request, api.apiBodyMaxBytes) as Record<string, unknown>; const client = await api.authenticate(credentials.clientId, credentials.credential, configuredMailbox, 'lease');
    const claim = claimHeaders(request,value); return response(await api.renew(client,gatewayId,claim.token,claim.generation,value.seconds,operationId(request,value)));
  }
  if (action === 'ack' && request.method === 'POST') {
    const value = await body(request, api.apiBodyMaxBytes) as Record<string, unknown>; const client = await api.authenticate(credentials.clientId, credentials.credential, configuredMailbox, 'ack');
    const claim = claimHeaders(request,value); return response(await api.ack(client,gatewayId,claim.token,claim.generation,value,operationId(request,value)));
  }
  if (action === 'quarantine-report' && request.method === 'POST') {
    const value = await body(request, api.apiBodyMaxBytes) as Record<string, unknown>; const client = await api.authenticate(credentials.clientId, credentials.credential, configuredMailbox, 'quarantine');
    const claim = claimHeaders(request,value); return response(await api.quarantineReport(client,gatewayId,claim.token,claim.generation,value,operationId(request,value)));
  }
  throw new GatewayError(405, 'METHOD_NOT_ALLOWED');
}

export async function handleEmailMessage(message: EmailMessageLike, api: MailGateway): Promise<void> {
  try {
    api.preflightRawSize(message.rawSize); // Must happen before acquiring/reading the stream.
    await api.ingest({ envelopeRecipient: message.to, raw: message.raw, rawSize: message.rawSize });
  } catch (error) {
    if (error instanceof GatewayError && error.status < 500) { message.setReject(error.code === 'RECIPIENT_REJECTED' ? 'mailbox not accepted' : 'message rejected by policy'); return; }
    throw error;
  }
}

export const worker = {
  async email(message: EmailMessageLike, env: WorkerEnv): Promise<void> { await handleEmailMessage(message, service(env)); },
  async fetch(request: Request, env: WorkerEnv): Promise<Response> {
    const requestId = crypto.randomUUID();
    try { const result = await handleGatewayRequest(request, service(env), configFromEnv(env).mailbox); result.headers.set('x-request-id',requestId); return result; }
    catch (error) {
      let known: GatewayError;
      let outcome: 'known' | 'unknown' = 'known';
      if (error instanceof GatewayError) known = error;
      else if (error instanceof D1StoreError) {
        known = new GatewayError(error.failureClass === 'constraint' ? 409 : 503,
          error.failureClass === 'constraint' ? 'STORAGE_CONSTRAINT' : error.failureClass === 'transient' ? 'STORAGE_TRANSIENT' : 'STORAGE_UNKNOWN');
        outcome = error.failureClass === 'constraint' ? 'known' : 'unknown';
      } else { known = new GatewayError(500,'INTERNAL_ERROR'); outcome = 'unknown'; }
      const suppliedOperation = request.headers.get('x-operation-id');
      return response({ error: known.code, requestId, outcome,
        ...(outcome === 'unknown' && suppliedOperation ? { reconcile: `/v1/operations/${suppliedOperation}`, retryMutation: false } : {}) }, known.status);
    }
  },
};
export default worker;
