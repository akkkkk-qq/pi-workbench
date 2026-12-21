import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { DeliveryNotSentError, DeliveryOutcomeUnknownError } from './delivery-contract.mjs';
import type { ArtifactEvidence } from './delivery-protocol.ts';
import type {PagePublication} from './page-publication.ts';

export async function sendVerifiedTelegramPage(agentDir:string,publication:PagePublication,artifact:ArtifactEvidence,title:string,send:typeof fetch=fetch) {
  let data:Buffer<ArrayBuffer>;
  try {
    data=readFileSync(artifact.path);
  } catch (error) {
    // 发网前读取验收产物失败，可证明尚未发起任何 Telegram 请求。
    throw new DeliveryNotSentError(`验收产物不可读：${error instanceof Error?error.message:String(error)}`,'artifact_unreadable');
  }
  if(publication.state!=='verified'||!publication.verification_id||publication.sha256!==artifact.sha256||publication.size!==data.length||createHash('sha256').update(data).digest('hex')!==artifact.sha256)throw new DeliveryNotSentError('页面不对应当前已验收产物','page_artifact');
  let profile:{botToken?:unknown;allowedUserId?:unknown}|undefined;
  try{profile=JSON.parse(readFileSync(join(agentDir,'telegram.json'),'utf8'))?.profiles?.default;}
  catch{throw new DeliveryNotSentError('Telegram 页面投递配置不可读','config');}
  const botToken=profile?.botToken;
  const allowedUserId=profile?.allowedUserId;
  if(typeof botToken!=='string'||!botToken||!Number.isSafeInteger(allowedUserId))throw new DeliveryNotSentError('Telegram 页面投递目标不可用','target');
  const text=`✅ ${Array.from(title).slice(0,300).join('')}\n已验收报告：${publication.url}`;
  let result:any;
  try {const response=await send(`https://api.telegram.org/bot${botToken}/sendMessage`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({chat_id:allowedUserId,text,link_preview_options:{is_disabled:true}}),signal:AbortSignal.timeout(45_000)});result=await response.json();}
  catch{throw new DeliveryOutcomeUnknownError('Telegram 链接发送回执未知，不自动重发');}
  if(result?.ok===false&&Number.isSafeInteger(result.error_code)&&typeof result.description==='string')throw new DeliveryNotSentError('Telegram 明确拒绝链接消息','rejected');
  if(result?.ok!==true)throw new DeliveryOutcomeUnknownError('Telegram 链接响应缺少有效成功或拒绝回执，不自动重发');
  if(!Number.isSafeInteger(result.result?.message_id)||result.result?.chat?.id!==allowedUserId||result.result?.text!==text)throw new DeliveryOutcomeUnknownError('Telegram 链接回执不完整，不自动重发');
  return {channel:'telegram',target:JSON.stringify({chatId:allowedUserId}),messageId:String(result.result.message_id),pageUrl:publication.url,publicationId:publication.id,verificationId:publication.verification_id,fileName:basename(artifact.path),sha256:artifact.sha256,fileSize:artifact.size};
}

export interface TelegramDocumentReceipt {
  channel: 'telegram'; target: string; messageId: string;
  fileName: string; sha256: string; fileSize: number;
}

interface TelegramDocumentResponse {
  ok?: boolean;
  error_code?: unknown;
  description?: unknown;
  result?: { message_id?: unknown; chat?:{id?:unknown}; document?: { file_name?: unknown; file_size?: unknown } };
}

/**
 * Upload one already accepted artifact to the paired private chat. Never log the Bot token.
 *
 * The two failure shapes are deliberately different types, because they authorize different
 * follow-up actions:
 *   DeliveryNotSentError          — provably nothing reached Telegram (bad artifact, unreadable
 *                                   config, unusable target, explicit Telegram rejection).
 *   DeliveryOutcomeUnknownError   — the request may have arrived and no usable receipt came
 *                                   back. Never recorded as delivered, never resent blindly.
 */
export async function sendVerifiedTelegramDocument(
  agentDir: string,
  artifact: ArtifactEvidence,
  caption: string,
  send: typeof fetch = fetch,
): Promise<TelegramDocumentReceipt> {
  let data: Buffer<ArrayBuffer>;
  try {
    data = readFileSync(artifact.path);
  } catch (error) {
    // 发网前读取验收产物失败，可证明尚未发起任何 Telegram 请求。
    throw new DeliveryNotSentError(
      `验收产物不可读：${error instanceof Error ? error.message : String(error)}`,
      'artifact_unreadable',
    );
  }
  const hash = createHash('sha256').update(data).digest('hex');
  if (!data.length || data.length > 20_000_000 || data.length !== artifact.size || hash !== artifact.sha256) {
    throw new DeliveryNotSentError('文件与当前 Run 的验收产物不一致或超过 20 MB', 'artifact_mismatch');
  }
  let config: { profiles?: { default?: { botToken?: unknown; allowedUserId?: unknown } } } | null;
  try { config = JSON.parse(readFileSync(join(agentDir, 'telegram.json'), 'utf8')); }
  catch { throw new DeliveryNotSentError('Telegram 文件投递配置不可读', 'config'); }
  const token = config?.profiles?.default?.botToken;
  const chatId = config?.profiles?.default?.allowedUserId;
  if (typeof token !== 'string' || !token || !Number.isSafeInteger(chatId)) {
    throw new DeliveryNotSentError('Telegram 文件投递目标不可用', 'target');
  }
  const fileName = basename(artifact.path);
  const form = new FormData();
  form.append('chat_id', String(chatId));
  form.append('caption', Array.from(caption).slice(0, 1024).join(''));
  form.append('document', new Blob([data], { type: 'application/octet-stream' }), fileName);
  let response: Response;
  try {
    response = await send(`https://api.telegram.org/bot${token}/sendDocument`, {
      method: 'POST', body: form, signal: AbortSignal.timeout(45_000),
    });
  } catch {
    // Network error, abort or timeout: the upload may or may not have been processed.
    throw new DeliveryOutcomeUnknownError('Telegram 文件发送结果未知；核对聊天回执后人工处理');
  }
  let result: TelegramDocumentResponse;
  try { result = await response.json() as TelegramDocumentResponse; }
  catch { throw new DeliveryOutcomeUnknownError('Telegram 未返回可解析回执，发送结果未知；核对聊天回执后人工处理'); }
  if (result?.ok === false && Number.isSafeInteger(result.error_code) && typeof result.description === 'string') {
    // 只有完整的明确拒绝回执才能证明未发送；HTTP 状态或缺字段不能开放重试。
    throw new DeliveryNotSentError(`Telegram 明确拒绝发送：${result.description}`, 'rejected');
  }
  if (result?.ok !== true) throw new DeliveryOutcomeUnknownError('Telegram 文件响应缺少有效成功或拒绝回执；核对聊天回执后人工处理');
  const messageId = result?.result?.message_id;
  const document = result?.result?.document;
  if (!Number.isSafeInteger(messageId) || result.result?.chat?.id !== chatId || document?.file_name !== fileName || document?.file_size !== data.length) {
    throw new DeliveryOutcomeUnknownError('Telegram 文件回执不完整；核对聊天回执后人工处理');
  }
  return { channel: 'telegram', target: JSON.stringify({ chatId }), messageId: String(messageId), fileName, sha256: hash, fileSize: data.length };
}
