// 飞书媒体与附件收发模块：
// - 入站解析：支持 text / image / file / post（含图文混排）/ audio / media；
// - 入站下载：从 /open-apis/im/v1/messages/:id/resources/:key 拉取到本地 inbox，
//   并将图片同时编码为 Pi RPC 原生 ImageContent，供多模态模型直接看图；
// - 出站上传：支持 [FEISHU_IMAGE: path] / [FEISHU_FILE: path] 标记或 /send <path> 命令，
//   通过 /im/v1/images 与 /im/v1/files 上传并回复；内置敏感凭据文件黑名单拦截。

import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { basename, extname, isAbsolute, join, normalize, resolve } from 'node:path';
import { isFeishuPermissionError, isThreadReplyUnsupportedError } from './card.mjs';

export const MAX_INBOUND_IMAGE_BYTES = 10 * 1024 * 1024; // 10 MB
export const MAX_INBOUND_FILE_BYTES = 20 * 1024 * 1024;  // 20 MB
export const MAX_RPC_IMAGE_BYTES = 8 * 1024 * 1024;      // 传给多模态 RPC 的单图上限
export const MAX_OUTBOUND_IMAGE_BYTES = 10 * 1024 * 1024; // 飞书图片接口上限 10 MB
export const MAX_OUTBOUND_FILE_BYTES = 30 * 1024 * 1024;  // 飞书文件接口上限 30 MB

const RPC_SUPPORTED_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp']);

const MIME_TO_EXT = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/bmp': '.bmp',
  'application/pdf': '.pdf',
  'text/plain': '.txt',
  'text/markdown': '.md',
  'application/json': '.json',
  'application/zip': '.zip',
};

const EXT_TO_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.json': 'application/json',
  '.csv': 'text/csv',
  '.html': 'text/html',
  '.zip': 'application/zip',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.mp4': 'video/mp4',
  '.opus': 'audio/opus',
};

// 严格禁止通过飞书外发的凭据/密钥文件，防止误操作泄露
const BLOCKED_BASENAMES = new Set([
  'auth.json',
  'mcp-auth.json',
  'telegram.json',
  'local-secrets.env',
  'r2-upload.env',
  'mem0-config.json',
  'models-store.json',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
]);

const BLOCKED_EXTS = new Set(['.pem', '.key', '.p12', '.pfx']);

export function stripMentions(text) {
  return String(text || '').replace(/@_user_\d+\s*/g, '').replace(/@[^\s]+/g, '').trim();
}

/** 清理文件名中的路径穿越与 Windows 非法字符。 */
export function sanitizeFileName(name, fallback = 'attachment') {
  const base = basename(String(name || '')).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/^\.+/, '').trim();
  if (!base) return fallback;
  return base.slice(0, 120);
}

/** 通过文件头魔数、HTTP Content-Type 与后缀推断 MIME 类型。 */
export function detectMimeType(buffer, contentType = '', fileName = '') {
  if (Buffer.isBuffer(buffer) && buffer.length >= 12) {
    if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return 'image/png';
    if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
    if (buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x38) return 'image/gif';
    if (buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
    if (buffer[0] === 0x42 && buffer[1] === 0x4d) return 'image/bmp';
    if (buffer.toString('ascii', 0, 4) === '%PDF') return 'application/pdf';
  }
  const cleanHeader = String(contentType || '').split(';')[0].trim().toLowerCase();
  if (cleanHeader && cleanHeader !== 'application/octet-stream') return cleanHeader;
  const ext = extname(String(fileName || '')).toLowerCase();
  return EXT_TO_MIME[ext] || 'application/octet-stream';
}

/** 映射本地文件后缀到飞书 /open-apis/im/v1/files 规定的 file_type。 */
export function feishuFileType(fileName) {
  const ext = extname(String(fileName || '')).toLowerCase();
  if (ext === '.opus') return 'opus';
  if (ext === '.mp4') return 'mp4';
  if (ext === '.pdf') return 'pdf';
  if (ext === '.doc' || ext === '.docx') return 'doc';
  if (ext === '.xls' || ext === '.xlsx') return 'xls';
  if (ext === '.ppt' || ext === '.pptx') return 'ppt';
  return 'stream';
}

/** 判断本地路径是否命中敏感凭据黑名单。 */
export function isBlockedSensitivePath(filePath) {
  const normalized = normalize(String(filePath || '')).replace(/\\/g, '/').toLowerCase();
  const base = basename(normalized);
  if (BLOCKED_BASENAMES.has(base)) return true;
  if (base === '.env' || base.startsWith('.env.') || base.endsWith('.env')) return true;
  if (BLOCKED_EXTS.has(extname(base))) return true;
  if (normalized.endsWith('/feishu-agent/config.json')) return true;
  if (normalized.includes('/.pi-agent-joye/credentials/')) return true;
  return false;
}

/**
 * 解析飞书 im.message.receive_v1 事件。
 * 统一输出 { messageType, text, images: [{key}], files: [{key, name, resourceType}], unsupported }。
 */
export function parseInboundMessage(event) {
  const msg = event?.message || {};
  const messageType = String(msg.message_type || msg.msg_type || '');
  let content = {};
  try {
    content = typeof msg.content === 'string' ? JSON.parse(msg.content) : (msg.content || {});
  } catch {
    content = {};
  }

  if (messageType === 'text') {
    return {
      messageType,
      text: stripMentions(content.text || ''),
      images: [],
      files: [],
      unsupported: false,
    };
  }

  if (messageType === 'image') {
    const key = String(content.image_key || '').trim();
    return {
      messageType,
      text: '',
      images: key ? [{ key }] : [],
      files: [],
      unsupported: !key,
    };
  }

  if (messageType === 'file') {
    const key = String(content.file_key || '').trim();
    const name = sanitizeFileName(content.file_name || 'file', 'file');
    return {
      messageType,
      text: '',
      images: [],
      files: key ? [{ key, name, resourceType: 'file' }] : [],
      unsupported: !key,
    };
  }

  if (messageType === 'audio' || messageType === 'media') {
    const key = String(content.file_key || '').trim();
    const defaultName = messageType === 'audio' ? 'audio.opus' : 'video.mp4';
    const name = sanitizeFileName(content.file_name || defaultName, defaultName);
    return {
      messageType,
      text: '',
      images: [],
      files: key ? [{ key, name, resourceType: 'file' }] : [],
      unsupported: !key,
    };
  }

  if (messageType === 'post') {
    // 兼容顶层 { title, content } 与嵌套语言 { zh_cn: { title, content } }
    const postObj = Array.isArray(content.content)
      ? content
      : (content.zh_cn || content.en_us || Object.values(content).find((v) => v && Array.isArray(v.content)) || {});
    const lines = [];
    const images = [];
    const files = [];
    if (postObj.title) lines.push(String(postObj.title).trim());
    for (const row of Array.isArray(postObj.content) ? postObj.content : []) {
      if (!Array.isArray(row)) continue;
      const parts = [];
      for (const el of row) {
        if (!el || typeof el !== 'object') continue;
        if (el.tag === 'text' || el.tag === 'md') parts.push(String(el.text || ''));
        else if (el.tag === 'a') parts.push(el.href ? `[${el.text || el.href}](${el.href})` : String(el.text || ''));
        else if (el.tag === 'code_block') parts.push(`\n\`\`\`${el.language || ''}\n${el.text || ''}\n\`\`\`\n`);
        else if (el.tag === 'img' && el.image_key) images.push({ key: String(el.image_key) });
        else if (el.tag === 'media' && el.file_key) files.push({ key: String(el.file_key), name: 'media.mp4', resourceType: 'file' });
      }
      const line = parts.join('').trim();
      if (line) lines.push(line);
    }
    const text = stripMentions(lines.join('\n'));
    return {
      messageType,
      text,
      images,
      files,
      unsupported: !text && !images.length && !files.length,
    };
  }

  return {
    messageType,
    text: '',
    images: [],
    files: [],
    unsupported: true,
  };
}

/** 下载单条飞书消息中的图片或文件资源。 */
export async function downloadMessageResource({
  openBaseUrl,
  getToken,
  fetchImpl = fetch,
  messageId,
  fileKey,
  type = 'file', // 'image' | 'file'
  maxBytes = MAX_INBOUND_FILE_BYTES,
}) {
  const token = await getToken();
  const base = String(openBaseUrl || 'https://open.feishu.cn').replace(/\/+$/, '');
  const url = `${base}/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(fileKey)}?type=${encodeURIComponent(type)}`;
  const res = await fetchImpl(url, {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}` },
  });

  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    const perm = isFeishuPermissionError(res.status, body);
    const err = new Error(
      perm
        ? `下载飞书附件被拒（可能缺少 im:resource 或消息读取权限）：${res.status} ${JSON.stringify(body)}`
        : `下载飞书附件失败：${res.status} ${JSON.stringify(body)}`,
    );
    err.permissionDenied = perm;
    throw err;
  }

  const contentLength = Number(res.headers?.get?.('content-length') || 0);
  if (contentLength > maxBytes) {
    throw new Error(`附件体积（${(contentLength / 1024 / 1024).toFixed(1)} MB）超过允许上限（${Math.round(maxBytes / 1024 / 1024)} MB）`);
  }

  const arrayBuf = await res.arrayBuffer();
  const buffer = Buffer.from(arrayBuf);
  if (buffer.length > maxBytes) {
    throw new Error(`附件体积（${(buffer.length / 1024 / 1024).toFixed(1)} MB）超过允许上限（${Math.round(maxBytes / 1024 / 1024)} MB）`);
  }

  const contentType = res.headers?.get?.('content-type') || '';
  return { buffer, contentType };
}

/**
 * 批量拉取入站消息的图片与文件，落盘到 inbox 目录，并生成可直接传给 Pi RPC 的 ImageContent 数组。
 */
export async function downloadInboundAttachments({
  openBaseUrl,
  getToken,
  fetchImpl = fetch,
  messageId,
  parsed,
  inboxDir,
}) {
  const savedImages = [];
  const savedFiles = [];
  const rpcImages = [];
  const errors = [];

  if (!parsed?.images?.length && !parsed?.files?.length) {
    return { savedImages, savedFiles, rpcImages, errors };
  }

  const day = new Date().toISOString().slice(0, 10);
  const targetDir = join(inboxDir, day);
  await mkdir(targetDir, { recursive: true });
  const safeMsgId = sanitizeFileName(messageId || 'msg', 'msg').slice(-24);

  for (let i = 0; i < (parsed.images || []).length; i++) {
    const item = parsed.images[i];
    try {
      const { buffer, contentType } = await downloadMessageResource({
        openBaseUrl,
        getToken,
        fetchImpl,
        messageId,
        fileKey: item.key,
        type: 'image',
        maxBytes: MAX_INBOUND_IMAGE_BYTES,
      });
      const mimeType = detectMimeType(buffer, contentType, 'image.png');
      const ext = MIME_TO_EXT[mimeType] || '.png';
      const fileName = `${safeMsgId}-img${i + 1}${ext}`;
      const localPath = join(targetDir, fileName);
      await writeFile(localPath, buffer);
      savedImages.push({ path: localPath, mimeType, bytes: buffer.length, key: item.key });
      if (RPC_SUPPORTED_IMAGE_MIMES.has(mimeType) && buffer.length <= MAX_RPC_IMAGE_BYTES) {
        rpcImages.push({ type: 'image', data: buffer.toString('base64'), mimeType });
      }
    } catch (err) {
      errors.push(`图片 #${i + 1}: ${err.message}`);
    }
  }

  for (let i = 0; i < (parsed.files || []).length; i++) {
    const item = parsed.files[i];
    try {
      const { buffer, contentType } = await downloadMessageResource({
        openBaseUrl,
        getToken,
        fetchImpl,
        messageId,
        fileKey: item.key,
        type: item.resourceType || 'file',
        maxBytes: MAX_INBOUND_FILE_BYTES,
      });
      const mimeType = detectMimeType(buffer, contentType, item.name);
      const safeName = sanitizeFileName(item.name || `file${i + 1}`, `file${i + 1}`);
      const localPath = join(targetDir, `${safeMsgId}-${safeName}`);
      await writeFile(localPath, buffer);
      savedFiles.push({ path: localPath, name: safeName, mimeType, bytes: buffer.length, key: item.key });
    } catch (err) {
      errors.push(`文件 ${item.name || `#${i + 1}`}: ${err.message}`);
    }
  }

  return { savedImages, savedFiles, rpcImages, errors };
}

/**
 * 从模型回复中提取 [FEISHU_IMAGE: <path>] / [FEISHU_FILE: <path>] 外发标记，
 * 并返回清理后的展示正文与待发送附件列表（去重，单轮最多 8 个）。
 */
export function extractOutboundAttachments(text) {
  const attachments = [];
  const seenPaths = new Set();
  const directiveRe = /^[ \t]*\[FEISHU_(IMAGE|FILE)\s*:\s*([^\]]+)\][ \t]*$/gim;

  const cleanText = String(text || '')
    .replace(directiveRe, (_match, rawKind, rawVal) => {
      const kind = String(rawKind).toLowerCase() === 'image' ? 'image' : 'file';
      const trimmed = String(rawVal || '').trim().replace(/^["'`]|["'`]$/g, '').trim();
      if (trimmed && !seenPaths.has(`${kind}:${trimmed}`) && attachments.length < 8) {
        seenPaths.add(`${kind}:${trimmed}`);
        attachments.push({ kind, rawPath: trimmed });
      }
      return '';
    })
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return { cleanText, attachments };
}

/** 上传本地图片到飞书并返回 image_key。 */
export async function uploadFeishuImage({ openBaseUrl, getToken, fetchImpl = fetch, buffer, fileName, mimeType }) {
  const token = await getToken();
  const base = String(openBaseUrl || 'https://open.feishu.cn').replace(/\/+$/, '');
  const form = new FormData();
  form.append('image_type', 'message');
  form.append('image', new Blob([buffer], { type: mimeType || 'image/png' }), sanitizeFileName(fileName, 'image.png'));

  const res = await fetchImpl(`${base}/open-apis/im/v1/images`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: form,
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.code || !body?.data?.image_key) {
    const perm = isFeishuPermissionError(res.status, body);
    const err = new Error(
      perm
        ? `上传图片被拒（需在飞书后台开通 im:resource 权限）：${res.status} ${JSON.stringify(body)}`
        : `上传图片失败：${res.status} ${JSON.stringify(body)}`,
    );
    err.permissionDenied = perm;
    throw err;
  }
  return body.data.image_key;
}

/** 上传本地文件到飞书并返回 file_key。 */
export async function uploadFeishuFile({ openBaseUrl, getToken, fetchImpl = fetch, buffer, fileName, mimeType }) {
  const token = await getToken();
  const base = String(openBaseUrl || 'https://open.feishu.cn').replace(/\/+$/, '');
  const safeName = sanitizeFileName(fileName, 'file.bin');
  const form = new FormData();
  form.append('file_type', feishuFileType(safeName));
  form.append('file_name', safeName);
  form.append('file', new Blob([buffer], { type: mimeType || 'application/octet-stream' }), safeName);

  const res = await fetchImpl(`${base}/open-apis/im/v1/files`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: form,
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.code || !body?.data?.file_key) {
    const perm = isFeishuPermissionError(res.status, body);
    const err = new Error(
      perm
        ? `上传文件被拒（需在飞书后台开通 im:resource 权限）：${res.status} ${JSON.stringify(body)}`
        : `上传文件失败：${res.status} ${JSON.stringify(body)}`,
    );
    err.permissionDenied = perm;
    throw err;
  }
  return body.data.file_key;
}

/**
 * 校验本地文件安全性与大小后，上传并以图片/文件消息回复到飞书会话。
 * kind 可为 'auto' | 'image' | 'file'。
 */
export async function sendLocalAttachment({
  openBaseUrl,
  getToken,
  fetchImpl = fetch,
  replyToMessageId,
  filePath,
  cwd = process.cwd(),
  kind = 'auto',
  replyInThread = false,
  onThreadUnsupported = null,
}) {
  const resolvedPath = isAbsolute(filePath) ? filePath : resolve(cwd, filePath);
  if (isBlockedSensitivePath(resolvedPath)) {
    throw new Error(`出于安全边界，禁止通过飞书发送敏感凭据文件：${basename(resolvedPath)}`);
  }

  let info;
  try {
    info = await stat(resolvedPath);
  } catch {
    throw new Error(`文件不存在：${resolvedPath}`);
  }
  if (!info.isFile()) throw new Error(`目标不是普通文件：${resolvedPath}`);
  if (info.size === 0) throw new Error(`文件为空，飞书不支持上传空文件：${basename(resolvedPath)}`);

  const ext = extname(resolvedPath).toLowerCase();
  const sendAsImage = kind === 'image' || (kind === 'auto' && IMAGE_EXTENSIONS.has(ext));
  const limit = sendAsImage ? MAX_OUTBOUND_IMAGE_BYTES : MAX_OUTBOUND_FILE_BYTES;
  if (info.size > limit) {
    throw new Error(`文件体积（${(info.size / 1024 / 1024).toFixed(1)} MB）超过飞书限制（${Math.round(limit / 1024 / 1024)} MB）`);
  }

  const buffer = await readFile(resolvedPath);
  const fileName = basename(resolvedPath);
  const mimeType = detectMimeType(buffer, '', fileName);
  const base = String(openBaseUrl || 'https://open.feishu.cn').replace(/\/+$/, '');
  const token = await getToken();

  let msgType;
  let content;
  if (sendAsImage) {
    const imageKey = await uploadFeishuImage({ openBaseUrl: base, getToken, fetchImpl, buffer, fileName, mimeType });
    msgType = 'image';
    content = JSON.stringify({ image_key: imageKey });
  } else {
    const fileKey = await uploadFeishuFile({ openBaseUrl: base, getToken, fetchImpl, buffer, fileName, mimeType });
    msgType = 'file';
    content = JSON.stringify({ file_key: fileKey });
  }

  const postReply = async (inThread) => {
    const r = await fetchImpl(`${base}/open-apis/im/v1/messages/${replyToMessageId}/reply`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json; charset=utf-8',
      },
      body: JSON.stringify({ msg_type: msgType, content, ...(inThread ? { reply_in_thread: true } : {}) }),
    });
    const data = await r.json().catch(() => ({}));
    return { ok: r.ok && !data.code, status: r.status, body: data };
  };

  let res = await postReply(Boolean(replyInThread));
  if (!res.ok && replyInThread && isThreadReplyUnsupportedError(res.body)) {
    onThreadUnsupported?.();
    res = await postReply(false);
  }
  if (!res.ok) {
    throw new Error(`发送${sendAsImage ? '图片' : '文件'}消息失败：${res.status} ${JSON.stringify(res.body)}`);
  }
  return {
    kind: msgType,
    fileName,
    bytes: info.size,
    path: resolvedPath,
    messageId: res.body?.data?.message_id || null,
  };
}
