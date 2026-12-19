import { createHash, randomUUID } from 'node:crypto';
import { link, lstat, mkdir, open, readFile, realpath, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { MAX_RESEND_ATTACHMENT_BYTES, type MailStore, type ResendAttachmentJob } from './mail.ts';

export const resendUuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const retryDelayMs=5*60_000;
class AttachmentError extends Error {}
type AttachmentIO={
  request(path:string):Promise<Record<string,unknown>>;
  fetchDownload(url:URL, init:RequestInit):Promise<Response>;
};

export async function readBoundedBody(response: Response, maxBytes: number) {
  if(!response.body) return Buffer.alloc(0);
  const reader=response.body.getReader();
  const chunks:Uint8Array[]=[];
  let size=0;
  try {
    for(;;) {
      const part=await reader.read();
      if(part.done) return Buffer.concat(chunks,size);
      size+=part.value.length;
      if(size>maxBytes) throw new AttachmentError('Resend 响应超过字节上限');
      chunks.push(part.value);
    }
  } finally { await reader.cancel().catch(()=>{}); }
}

// 2026-11-22 真实收件实测返回 cdn.resend.app；文档示例的 inbound-cdn.resend.com 仍保留兼容。
// 只放行 Resend 控制域及其子域，防止签名地址被换成外部主机。
const resendDownloadDomains=['resend.app','resend.com'];
function trustedDownloadHost(hostname:string) {
  const host=hostname.toLowerCase();
  return resendDownloadDomains.some(domain=>host.endsWith(`.${domain}`)&&host!==domain);
}
function downloadUrl(value: unknown) {
  const url=typeof value==='string'?URL.parse(value):null;
  if(!url||url.protocol!=='https:'||!trustedDownloadHost(url.hostname)||url.username||url.password||url.hash)
    throw new AttachmentError('Resend 附件下载地址不受信任');
  return url;
}

async function download(job: ResendAttachmentJob, io: AttachmentIO) {
  if(!resendUuid.test(job.providerEmailId)||!resendUuid.test(job.attachmentId)||!Number.isSafeInteger(job.size)||
    job.size<0||job.size>MAX_RESEND_ATTACHMENT_BYTES) throw new AttachmentError('Resend 附件登记无效');
  const meta=await io.request(`/emails/receiving/${job.providerEmailId}/attachments/${job.attachmentId}`);
  if(meta.id!==job.attachmentId||meta.size!==job.size) throw new AttachmentError('Resend 附件标识或大小与邮件记录不符');
  // 下载只访问固定 CDN，不跟随重定向，不带 Resend API 凭据或 Cookie。
  const response=await io.fetchDownload(downloadUrl(meta.download_url),{
    redirect:'error',credentials:'omit',signal:AbortSignal.timeout(15_000),
  });
  if(response.status!==200) {
    await response.body?.cancel().catch(()=>{});
    throw new AttachmentError(`Resend 附件下载 HTTP ${response.status}`);
  }
  const bytes=await readBoundedBody(response,job.size);
  if(bytes.length!==job.size) throw new AttachmentError('Resend 附件实际大小与登记不符');
  return bytes;
}

async function publish(rootPath:string, job:ResendAttachmentJob, bytes:Buffer) {
  if(!/^[a-f0-9]{64}$/.test(job.mailId)) throw new AttachmentError('Resend 本地邮件标识无效');
  await mkdir(rootPath,{recursive:true,mode:0o700});
  const root=await realpath(rootPath);
  const folder=join(root,job.mailId);
  try { await mkdir(folder,{mode:0o700}); }
  catch(error) { if((error as NodeJS.ErrnoException).code!=='EEXIST') throw error; }
  const folderStat=await lstat(folder);
  if(!folderStat.isDirectory()||folderStat.isSymbolicLink()||await realpath(folder)!==folder)
    throw new AttachmentError('Resend 附件目录不是受控的普通目录');
  // 外部文件名只用于显示；磁盘名不保留可执行扩展名或 Windows 特殊字符。
  const localPath=join(folder,`${job.attachmentId}.bin`);
  const temp=join(folder,`.${randomUUID()}.part`);
  const sha256=createHash('sha256').update(bytes).digest('hex');
  const handle=await open(temp,'wx',0o600);
  try {
    try { await handle.writeFile(bytes); await handle.sync(); }
    finally { await handle.close(); }
    try { await link(temp,localPath); }
    catch(error) {
      if((error as NodeJS.ErrnoException).code!=='EEXIST') throw error;
      // 上次可能在发布后、记录回执前退出。只有重新核对相同内容才补记，绝不覆盖。
      const existing=await lstat(localPath);
      if(!existing.isFile()||existing.isSymbolicLink()||existing.size!==bytes.length||
        !(await readFile(localPath)).equals(bytes)) throw new AttachmentError('Resend 附件本地文件冲突，未覆盖');
    }
  } finally { await unlink(temp); }
  return {state:'saved' as const,localPath,sha256};
}

export async function syncResendAttachments(store:MailStore, mailbox:string, since:string, root:string, io:AttachmentIO,
  clock=Date.now) {
  const start=Date.parse(since);
  if(!Number.isFinite(start)||!/(Z|[+-]\d\d:\d\d)$/.test(since)) return;
  const due=store.dueResendAttachments(mailbox,new Date(start).toISOString(),new Date(clock()).toISOString(),4);
  for(const job of due) {
    const next=new Date(clock()+retryDelayMs).toISOString();
    if(!store.claimResendAttachment(job,next)) continue;
    try {
      const bytes=await download(job,io);
      store.finishResendAttachment(job,next,await publish(root,job,bytes));
    } catch(error) {
      // 错误不暴露下载 URL、路径、凭据或服务商响应体。
      store.finishResendAttachment(job,next,{state:'retry',error:error instanceof AttachmentError?error.message:'Resend 附件请求或落盘失败'});
    }
  }
}
