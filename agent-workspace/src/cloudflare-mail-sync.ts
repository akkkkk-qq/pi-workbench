import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, realpathSync, lstatSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { MailStore, type IncomingMail } from './mail.ts';

const exec = promisify(execFile);
const digest = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');
export interface PullConfig { url: string; mailbox: string; clientId: string; bearer: string; accessId: string; accessSecret: string }
interface Claim { gatewayId: string; generation: number; claimToken: string; leaseUntil: string; rawSize: number; rawSha256: string; operationId: string }
interface Job { claimOperation: string; ackOperation?: string; claim?: Omit<Claim,'claimToken'>; proof?: {normalizedMessageId:string;localJsonSha256:string;localMailId:string}; phase: 'claim'|'download'|'ack'|'done' }
export class PullError extends Error { constructor(public code: string) { super(code); } }
export type Requester = (path:string, method:string, body?:unknown, headers?:Record<string,string>, maxBytes?:number)=>Promise<Uint8Array>;

export function validatePullConfig(c: PullConfig): void {
  const url=new URL(c.url);
  if(url.protocol!=='https:' || url.username || url.password || url.search || url.hash || url.pathname!=='/') throw new PullError('HTTPS_ORIGIN_REQUIRED');
  if(!/^[^\s@]+@[^\s@]+$/.test(c.mailbox) || c.mailbox!==c.mailbox.toLowerCase()) throw new PullError('BAD_MAILBOX');
  for(const key of ['clientId','bearer','accessId','accessSecret'] as const) {
    if(typeof c[key]!=='string' || !c[key] || /[\r\n]/.test(c[key])) throw new PullError('MISSING_CREDENTIAL');
  }
  if(Buffer.byteLength(c.bearer)<32) throw new PullError('SHORT_CREDENTIAL');
}

/** Redirects are rejected before any credential can be forwarded to another origin. */
export function httpsRequester(c: PullConfig): Requester {
  validatePullConfig(c);
  return async(path,method,body,extra={},maxBytes=65_536)=>{
    try {
      const response=await fetch(new URL(path,c.url),{method,redirect:'error',signal:AbortSignal.timeout(20_000),
        headers:{authorization:`Bearer ${c.bearer}`,'x-gateway-client':c.clientId,
          'CF-Access-Client-Id':c.accessId,'CF-Access-Client-Secret':c.accessSecret,'content-type':'application/json',...extra},
        body:body===undefined?undefined:JSON.stringify(body)});
      if(!response.ok) { await response.body?.cancel(); throw new PullError(`HTTP_${response.status}`); }
      const chunks:Uint8Array[]=[];let length=0;
      if(!response.body) throw new PullError('EMPTY_RESPONSE');
      const reader=response.body.getReader();
      try {
        while(true) { const part=await reader.read();if(part.done) break;length+=part.value.length;
          if(length>maxBytes) throw new PullError('RESPONSE_TOO_LARGE');chunks.push(part.value); }
      } finally { await reader.cancel().catch(()=>{}); }
      return Buffer.concat(chunks);
    } catch(e) { if(e instanceof PullError) throw e;throw new PullError('NETWORK_UNKNOWN'); }
  };
}

export interface PullOptions { stateDir:string; inbox:string; db:string; mailbox:string; clientId:string; url:string; request:Requester; python?:string }
/** Journal contains operation IDs and proofs, never credentials or claim tokens. */
export class CloudflareMailPuller {
  private journal:DatabaseSync;
  private lock:DatabaseSync;
  private mail:MailStore;
  constructor(private options:PullOptions) {
    mkdirSync(options.stateDir,{recursive:true});mkdirSync(options.inbox,{recursive:true});
    this.lock=new DatabaseSync(join(options.stateDir,'lock.db'));
    this.journal=new DatabaseSync(join(options.stateDir,'pull.db'));
    this.journal.exec('PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS state (id INTEGER PRIMARY KEY CHECK(id=1), binding TEXT NOT NULL, job TEXT NOT NULL)');
    this.mail=new MailStore(options.db);
  }
  close() { this.mail.close();this.journal.close();this.lock.close(); }
  private save(job:Job) {
    this.journal.prepare('INSERT INTO state VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET job=excluded.job').run(this.binding(),JSON.stringify(job));
  }
  private binding() { return JSON.stringify([this.options.url,this.options.clientId,this.options.mailbox,resolve(this.options.inbox),resolve(this.options.db)]); }
  private async json(path:string,method='GET',body?:unknown,headers?:Record<string,string>):Promise<any> {
    const bytes=await this.options.request(path,method,body,headers);
    try { return JSON.parse(Buffer.from(bytes).toString('utf8')); } catch { throw new PullError('BAD_RESPONSE'); }
  }
  private async status(operation:string) {
    const result=await this.json(`/v1/operations/${operation}`);
    if(result.operationId!==operation || result.state!=='committed') throw new PullError('OPERATION_UNRESOLVED');
    return result;
  }
  private validateClaim(value:any,operation:string):Claim {
    if(!value || !/^[a-f0-9]{32}$/.test(value.gatewayId) || !/^[a-f0-9]{64}$/.test(value.rawSha256)
      || typeof value.claimToken!=='string' || !/^[a-f0-9]{64}$/.test(value.claimToken)
      || !Number.isSafeInteger(value.generation) || value.generation<1 || value.operationId!==operation
      || !Number.isSafeInteger(value.rawSize) || value.rawSize<1 || value.rawSize>5_000_000
      || !Number.isFinite(Date.parse(value.leaseUntil))) throw new PullError('BAD_CLAIM');
    return value;
  }
  private async claim(job:Job,recover:boolean):Promise<Claim|undefined> {
    if(recover) {
      const status=await this.status(job.claimOperation);
      if(status.kind!=='claim') throw new PullError('OPERATION_MISMATCH');
      if(status.resultCode==='empty') return undefined;
      if(!['ok','idempotent'].includes(status.resultCode)) throw new PullError('CLAIM_REJECTED');
    }
    // Only a known committed operation is replayed. Unknown/pending/404 requires operator reconciliation.
    const result=await this.json('/v1/inbound/claims','POST',{mailbox:this.options.mailbox,limit:1,operationIds:[job.claimOperation]});
    if(!Array.isArray(result.claims) || result.claims.length>1) throw new PullError('BAD_CLAIM');
    return result.claims.length?this.validateClaim(result.claims[0],job.claimOperation):undefined;
  }
  private async publish(claim:Claim) {
    const bytes=await this.options.request(`/v1/inbound/${claim.gatewayId}/raw`,'GET',undefined,
      {'x-claim-token':claim.claimToken,'x-lease-generation':String(claim.generation)},5_000_000);
    if(bytes.length!==claim.rawSize || digest(bytes)!==claim.rawSha256) throw new PullError('RAW_INTEGRITY');
    const temp=mkdtempSync(join(this.options.stateDir,'raw-'));
    try {
      const eml=join(temp,'input.eml');writeFileSync(eml,bytes,{flag:'wx'});
      let result:any;
      try {
        const {stdout}=await exec(this.options.python||process.env.PI_SEARCH_PYTHON||'C:/Program Files/Python312/python.exe',
          [join(import.meta.dirname,'..','scripts','eml-to-incoming-mail.py'),'--eml',eml,'--inbox',this.options.inbox,
            '--mailbox',this.options.mailbox,'--expected-sha256',claim.rawSha256],{timeout:20_000,windowsHide:true,maxBuffer:65_536});
        result=JSON.parse(stdout);
      } catch { throw new PullError('NORMALIZE_OR_PUBLISH_FAILED'); }
      if(!result.ok || !/^[a-f0-9]{64}$/.test(result.mailId)) throw new PullError('BAD_NORMALIZER_RESULT');
      const path=join(this.options.inbox,`${result.mailId}.json`);
      if(lstatSync(path).isSymbolicLink() || realpathSync(path)!==join(realpathSync(this.options.inbox),`${result.mailId}.json`)) throw new PullError('UNSAFE_JSON_PATH');
      const json=readFileSync(path);if(json.length>2_000_000) throw new PullError('JSON_TOO_LARGE');
      const record=JSON.parse(json.toString('utf8')) as IncomingMail;
      if(record.mailbox!==this.options.mailbox || digest(JSON.stringify([record.mailbox.trim(),record.messageId.trim()]))!==result.mailId) throw new PullError('LOCAL_ID_MISMATCH');
      const localId=this.mail.ingest(record);
      // INSERT OR IGNORE alone cannot prove a matching body. Check every persisted content field before ACK.
      const check=new DatabaseSync(this.options.db,{readOnly:true});
      try {
        const row=check.prepare('SELECT * FROM mail_messages WHERE id=?').get(localId);
        const expected={mailbox:record.mailbox.trim(),message_id:record.messageId.trim(),sender:record.from,subject:record.subject,
          date:new Date(record.date).toISOString(),body:record.text,recipients:JSON.stringify(record.to??[]),cc:JSON.stringify(record.cc??[]),
          in_reply_to:record.inReplyTo??null,references_json:JSON.stringify(record.references??[]),html:record.html??null,attachments:JSON.stringify(record.attachments??[])};
        if(!row || Object.entries(expected).some(([key,value])=>row[key]!==value)) throw new PullError('LOCAL_CONTENT_CONFLICT');
      } finally { check.close(); }
      return {normalizedMessageId:record.messageId,localJsonSha256:digest(json),localMailId:localId};
    } finally { rmSync(temp,{recursive:true,force:true}); }
  }
  async once():Promise<{status:string;mailId?:string}> {
    try { this.lock.exec('BEGIN EXCLUSIVE'); } catch { throw new PullError('SYNC_ALREADY_RUNNING'); }
    try {
      const row=this.journal.prepare('SELECT * FROM state WHERE id=1').get();
      if(row && row.binding!==this.binding()) throw new PullError('STATE_BINDING_MISMATCH');
      let job:Job=row?JSON.parse(String(row.job)):{phase:'done',claimOperation:''};
      const recover=job.phase!=='done';
      if(!recover) { job={phase:'claim',claimOperation:randomUUID()};this.save(job); }
      if(job.phase==='ack') {
        const status=await this.status(job.ackOperation!);
        if(status.kind!=='ack' || status.gatewayId!==job.claim?.gatewayId || status.generation!==job.claim?.generation
          || !['ok','idempotent'].includes(status.resultCode)) throw new PullError('ACK_UNRESOLVED');
        job.phase='done';this.save(job);
        this.mail.recordSync(this.options.mailbox,'cloudflare_gateway',{ok:true,cursor:job.claim?.gatewayId});
        return {status:'acked_reconciled',mailId:job.proof?.localMailId};
      }
      const claim=await this.claim(job,recover);
      if(!claim) {job.phase='done';this.save(job);this.mail.recordSync(this.options.mailbox,'cloudflare_gateway',{ok:true});return {status:'empty'};}
      if(Date.parse(claim.leaseUntil)<=Date.now()) {
        // Known old generation: leave its message in the server queue for a new claim next run.
        job.phase='done';this.save(job);throw new PullError('LEASE_EXPIRED');
      }
      const {claimToken,...safe}=claim;job.claim=safe;job.phase='download';this.save(job);
      job.proof=await this.publish(claim);
      if(Date.parse(claim.leaseUntil)<=Date.now()) throw new PullError('LEASE_EXPIRED');
      job.phase='ack';job.ackOperation=randomUUID();this.save(job);
      await this.json(`/v1/inbound/${claim.gatewayId}/ack`,'POST',{...job.proof,generation:claim.generation},
        {'x-claim-token':claimToken,'x-operation-id':job.ackOperation});
      const status=await this.status(job.ackOperation);
      if(status.kind!=='ack' || status.gatewayId!==claim.gatewayId || status.generation!==claim.generation
        || !['ok','idempotent'].includes(status.resultCode)) throw new PullError('ACK_UNRESOLVED');
      job.phase='done';this.save(job);this.mail.recordSync(this.options.mailbox,'cloudflare_gateway',{ok:true,cursor:claim.gatewayId});
      return {status:'acked',mailId:job.proof.localMailId};
    } catch(e) {
      const code=e instanceof PullError?e.code:'LOCAL_SYNC_FAILED';
      this.mail.recordSync(this.options.mailbox,'cloudflare_gateway',{ok:false,error:code});throw new PullError(code);
    } finally { this.lock.exec('ROLLBACK'); }
  }
}
