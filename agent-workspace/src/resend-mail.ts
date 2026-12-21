import { setTimeout as delay } from 'node:timers/promises';
import { mailRecordId, type MailStore, type IncomingMail, type ResendAttachment } from './mail.ts';
import { readBoundedBody, resendUuid, syncResendAttachments } from './resend-attachments.ts';

type Row = Record<string, unknown>;
type Request = (path: string) => Promise<Row>;
function strings(value: unknown): string[] {
  if(value===undefined || value===null) return [];
  if(!Array.isArray(value) || value.length>200 || value.some(v=>typeof v!=='string'||v.length>2000)) throw Error('Resend invalid address/header array');
  return value as string[];
}
function addressed(row: Row, mailbox: string) {
  return [...strings(row.to),...strings(row.cc),...strings(row.bcc)].some(v=>(v.match(/<([^<>]+)>/)?.[1]??v).trim().toLowerCase()===mailbox.toLowerCase());
}
function identifier(row: Row) {
  if(typeof row.id!=='string'||!resendUuid.test(row.id)) throw Error('Resend invalid provider ID');
  return row.id;
}
function stamp(row: Row) {
  if(typeof row.created_at!=='string'||!Number.isFinite(Date.parse(row.created_at))) throw Error('Resend invalid date');
  return Date.parse(row.created_at);
}
export function normalizeResend(row: Row, mailbox: string): IncomingMail {
  const id=identifier(row);
  if(!addressed(row,mailbox)) throw Error('Resend recipient mismatch');
  if(typeof row.from!=='string'||typeof row.subject!=='string'||(row.text!==null&&row.text!==undefined&&typeof row.text!=='string')) throw Error('Resend invalid mail fields');
  if(row.html!==null&&row.html!==undefined&&typeof row.html!=='string') throw Error('Resend invalid HTML');
  const html=String(row.html??'');
  if(html.length>1000000) throw Error('Resend HTML exceeds limit');
  // 不渲染外部 HTML，也不加载其中的资源。
  const text=typeof row.text==='string'&&row.text ? row.text : '[HTML 邮件：无纯文本正文；请在 Resend 控制台审阅。]';
  const headers=row.headers && typeof row.headers==='object' ? row.headers as Row : {};
  const refs=typeof headers.references==='string' ? headers.references.match(/<[^<>\s]{1,1900}>/g)??[] : [];
  const reply=typeof headers['in-reply-to']==='string' ? headers['in-reply-to'].match(/<[^<>\s]{1,1900}>/)?.[0] : undefined;
  const attachments=row.attachments??[];
  if(!Array.isArray(attachments)||attachments.length>100) throw Error('Resend invalid attachments');
  return {mailbox,messageId:`resend:${id}`,from:row.from,subject:row.subject,date:new Date(stamp(row)).toISOString(),text,
    to:strings(row.to),cc:strings(row.cc),html:html||undefined,inReplyTo:reply,references:strings(refs),
    attachments:attachments.map((a: Row)=>{
      if(!a||typeof a.filename!=='string'||a.filename.length>2000) throw Error('Resend invalid attachment metadata');
      return {name:a.filename.replace(/[\p{Cc}\p{Cf}]/gu,''),
        contentType:typeof a.content_type==='string'?a.content_type:undefined,
        size:typeof a.size==='number'&&Number.isSafeInteger(a.size)&&a.size>=0?a.size:undefined,
        ...(typeof a.content_id==='string'?{contentId:a.content_id}:{}),
        ...(typeof a.id==='string'&&resendUuid.test(a.id)?{attachmentId:a.id}:{})};
    })};
}
export async function syncResend(store: MailStore, mailbox: string, since: string, request: Request, batch=10) {
  const start=Date.parse(since);
  if(!Number.isFinite(start)||!/(Z|[+-]\d\d:\d\d)$/.test(since)) throw Error('PI_AGENT_RESEND_SINCE requires an ISO date with timezone');
  const rows=new Map<string,Row>();
  let after='';
  let complete=false;
  for(let page=0;page<20;page++) {
    const result=await request(`/emails/receiving?limit=100${after?`&after=${encodeURIComponent(after)}`:''}`);
    if(!Array.isArray(result.data)||result.data.length>100||typeof result.has_more!=='boolean') throw Error('Resend invalid page');
    for(const row of result.data as Row[]) {
      const id=identifier(row);
      if(rows.has(id)) throw Error('Resend repeated pagination ID');
      rows.set(id,row);
    }
    if(!result.has_more) {complete=true;break;}
    if(!result.data.length) throw Error('Resend empty continuation');
    after=identifier(result.data.at(-1) as Row);
  }
  if(!complete) throw Error('Resend scan limit exceeded; no mail skipped');
  let count=0;
  for(const row of [...rows.values()].sort((a,b)=>stamp(a)-stamp(b))) {
    if(stamp(row)<start||!addressed(row,mailbox)) continue;
    const id=identifier(row);
    if(store.hasMessage(mailRecordId(mailbox,`resend:${id}`))) continue;
    if(count>=batch) break;
    const detail=await request(`/emails/receiving/${id}?html_format=cid`);
    if(identifier(detail)!==id||stamp(detail)!==stamp(row)) throw Error('Resend detail mismatch');
    const mail=normalizeResend(detail,mailbox);
    const attachments=(mail.attachments??[]).filter((a):a is ResendAttachment=>a.attachmentId!==undefined&&a.size!==undefined);
    store.ingestResend(mail,attachments);
    count++;
  }
  return count;
}
export async function backfillResendAttachments(store: MailStore, mailbox: string, since: string, request: Request, limit=5) {
  const start=Date.parse(since);
  if(!Number.isFinite(start)||!/(Z|[+-]\d\d:\d\d)$/.test(since)) throw Error('PI_AGENT_RESEND_SINCE requires an ISO date with timezone');
  for(const row of store.resendMailsNeedingAttachmentScan(mailbox,new Date(start).toISOString(),limit)) {
    const detail=await request(`/emails/receiving/${row.providerEmailId}?html_format=cid`);
    if(identifier(detail)!==row.providerEmailId) throw Error('Resend detail mismatch');
    const mail=normalizeResend(detail,mailbox);
    const attachments=(mail.attachments??[]).filter((a):a is ResendAttachment=>a.attachmentId!==undefined&&a.size!==undefined);
    store.ingestResend(mail,attachments);
    store.markResendAttachmentScanned(row.mailId);
  }
}
export function resendMailConfig(store: MailStore, attachmentRoot: string, fetcher=fetch) {
  const mailbox=process.env.PI_AGENT_RESEND_MAILBOX?.trim()??'';
  const key=process.env.PI_AGENT_RESEND_API_KEY?.trim();
  const since=process.env.PI_AGENT_RESEND_SINCE??'';
  let backfilled=false;
  const request=async (path:string) => {
    await delay(600);
    const response=await fetcher(`https://api.resend.com${path}`,{headers:{Authorization:`Bearer ${key}`},redirect:'error',signal:AbortSignal.timeout(15_000)});
    if(!response.ok) {
      await response.body?.cancel().catch(()=>{});
      throw Error(`Resend HTTP ${response.status}`);
    }
    return JSON.parse((await readBoundedBody(response,2_000_000)).toString('utf8')) as Row;
  };
  return {account:mailbox||'resend',inbox:undefined,
    async sync(): Promise<string[]> {
      if(!key||!mailbox||!since) return ['Resend 接收需配置 PI_AGENT_RESEND_API_KEY、PI_AGENT_RESEND_MAILBOX、PI_AGENT_RESEND_SINCE'];
      try { await syncResend(store,mailbox,since,request); }
      catch(error) {
        // 不暴露响应体、凭据、URL、网络异常或外部邮件内容。
        const message=error instanceof Error&&/^(Resend |PI_AGENT_RESEND_SINCE)/.test(error.message)?error.message:'Resend 同步失败（网络或数据格式）';
        return [`${message}；下次同步会重试未入账邮件`];
      }
      if(!backfilled) {
        // 旧版本先入账的邮件没有附件队列；进程启动后补登一次，失败保留给下一轮。
        try { await backfillResendAttachments(store,mailbox,since,request);backfilled=true; }
        catch { return ['Resend 附件补登失败；下一轮重试']; }
      }
      return [];
    },
    async syncAttachments() {
      if(key&&mailbox&&since) await syncResendAttachments(store,mailbox,since,attachmentRoot,{request,fetchDownload:fetcher});
    },
  };
}
