/**
 * 飞书媒体与入站消息解析辅助模块。
 *
 * 复用 `vendor/pi-feishu-agent/media.mjs` 已验证的 MIME 识别、敏感凭据文件拦截、
 * 飞书入站消息（text / image / file / post / audio / media）解析与本地附件拉取逻辑。
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { basename, extname, join, normalize } from 'node:path';

export const MAX_INBOUND_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_INBOUND_FILE_BYTES = 20 * 1024 * 1024;
export const MAX_RPC_IMAGE_BYTES = 8 * 1024 * 1024;
export const MAX_OUTBOUND_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_OUTBOUND_FILE_BYTES = 30 * 1024 * 1024;

const RPC_SUPPORTED_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp']);

const MIME_TO_EXT: Record<string, string> = {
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

const EXT_TO_MIME: Record<string, string> = {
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

/** 严禁通过飞书外发的敏感凭据/密钥文件黑名单。 */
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

export interface ParsedFeishuInbound {
  readonly messageType: string;
  readonly text: string;
  readonly images: ReadonlyArray<{ readonly key: string }>;
  readonly files: ReadonlyArray<{ readonly key: string; readonly name: string; readonly resourceType: 'file' | 'image' }>;
  readonly unsupported: boolean;
}

export interface DownloadedFeishuAttachments {
  readonly savedImages: Array<{ readonly path: string; readonly mimeType: string; readonly bytes: number; readonly key: string }>;
  readonly savedFiles: Array<{ readonly path: string; readonly name: string; readonly mimeType: string; readonly bytes: number; readonly key: string }>;
  readonly promptImages: Array<{ readonly type: 'image'; readonly data: string; readonly mimeType: string }>;
  readonly errors: string[];
}

export function stripMentions(text: string): string {
  return String(text || '').replace(/@_user_\d+\s*/gu, '').replace(/@[^\s]+/gu, '').trim();
}

export function sanitizeFileName(name: string, fallback = 'attachment'): string {
  const base = basename(String(name || '')).replace(/[<>:"/\\|?*\x00-\x1f]/gu, '_').replace(/^\.+/u, '').trim();
  if (!base) return fallback;
  return base.slice(0, 120);
}

export function isImageExtension(filePath: string): boolean {
  return IMAGE_EXTENSIONS.has(extname(String(filePath || '')).toLowerCase());
}

export function detectMimeType(buffer: Buffer, contentType = '', fileName = ''): string {
  if (Buffer.isBuffer(buffer) && buffer.length >= 12) {
    if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return 'image/png';
    if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
    if (buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x38) return 'image/gif';
    if (buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
    if (buffer[0] === 0x42 && buffer[1] === 0x4d) return 'image/bmp';
    if (buffer.toString('ascii', 0, 4) === '%PDF') return 'application/pdf';
  }
  const cleanHeader = String(contentType || '').split(';')[0]?.trim().toLowerCase() ?? '';
  if (cleanHeader && cleanHeader !== 'application/octet-stream') return cleanHeader;
  const ext = extname(String(fileName || '')).toLowerCase();
  return EXT_TO_MIME[ext] ?? 'application/octet-stream';
}

export function feishuFileType(fileName: string): 'opus' | 'mp4' | 'pdf' | 'doc' | 'xls' | 'ppt' | 'stream' {
  const ext = extname(String(fileName || '')).toLowerCase();
  if (ext === '.opus') return 'opus';
  if (ext === '.mp4') return 'mp4';
  if (ext === '.pdf') return 'pdf';
  if (ext === '.doc' || ext === '.docx') return 'doc';
  if (ext === '.xls' || ext === '.xlsx') return 'xls';
  if (ext === '.ppt' || ext === '.pptx') return 'ppt';
  return 'stream';
}

/** 拦截敏感凭据/密钥路径，避免通过飞书误发。 */
export function isBlockedSensitivePath(filePath: string): boolean {
  const normalized = normalize(String(filePath || '')).replace(/\\/gu, '/').toLowerCase();
  const base = basename(normalized);
  if (BLOCKED_BASENAMES.has(base)) return true;
  if (base === '.env' || base.startsWith('.env.') || base.endsWith('.env')) return true;
  if (BLOCKED_EXTS.has(extname(base))) return true;
  if (normalized.endsWith('/feishu-agent/config.json')) return true;
  if (normalized.includes('/.pi-agent-joye/credentials/')) return true;
  return false;
}

/** 解析飞书 `im.message.receive_v1` 事件中的文本、图片与文件。 */
export function parseInboundMessage(event: Record<string, any>): ParsedFeishuInbound {
  const msg = event?.message ?? {};
  const messageType = String(msg.message_type ?? msg.msg_type ?? '');
  let content: Record<string, any> = {};
  try {
    content = typeof msg.content === 'string' ? JSON.parse(msg.content) : (msg.content ?? {});
  } catch {
    content = {};
  }

  if (messageType === 'text') {
    return {
      messageType,
      text: stripMentions(String(content.text ?? '')),
      images: [],
      files: [],
      unsupported: false,
    };
  }

  if (messageType === 'image') {
    const key = String(content.image_key ?? '').trim();
    return {
      messageType,
      text: '',
      images: key ? [{ key }] : [],
      files: [],
      unsupported: !key,
    };
  }

  if (messageType === 'file') {
    const key = String(content.file_key ?? '').trim();
    const name = sanitizeFileName(String(content.file_name ?? 'file'), 'file');
    return {
      messageType,
      text: '',
      images: [],
      files: key ? [{ key, name, resourceType: 'file' }] : [],
      unsupported: !key,
    };
  }

  if (messageType === 'audio' || messageType === 'media') {
    const key = String(content.file_key ?? '').trim();
    const defaultName = messageType === 'audio' ? 'audio.opus' : 'video.mp4';
    const name = sanitizeFileName(String(content.file_name ?? defaultName), defaultName);
    return {
      messageType,
      text: '',
      images: [],
      files: key ? [{ key, name, resourceType: 'file' }] : [],
      unsupported: !key,
    };
  }

  if (messageType === 'post') {
    const postObj = Array.isArray(content.content)
      ? content
      : (content.zh_cn ?? content.en_us ?? Object.values(content).find((v: any) => v && Array.isArray(v.content)) ?? {});
    const lines: string[] = [];
    const images: Array<{ key: string }> = [];
    const files: Array<{ key: string; name: string; resourceType: 'file' | 'image' }> = [];
    if (postObj.title) lines.push(String(postObj.title).trim());
    for (const row of Array.isArray(postObj.content) ? postObj.content : []) {
      if (!Array.isArray(row)) continue;
      const parts: string[] = [];
      for (const el of row) {
        if (!el || typeof el !== 'object') continue;
        if (el.tag === 'text' || el.tag === 'md') parts.push(String(el.text ?? ''));
        else if (el.tag === 'a') parts.push(el.href ? `[${el.text || el.href}](${el.href})` : String(el.text ?? ''));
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

/** 拉取飞书入站图片/文件资源并落盘到 inbox 目录，同时编码视觉图片供多模态回合直接读取。 */
export async function downloadInboundAttachments(options: {
  readonly downloadResource: (params: {
    messageId: string;
    fileKey: string;
    type: 'image' | 'file';
    maxBytes: number;
  }) => Promise<{ buffer: Buffer; contentType: string }>;
  readonly messageId: string;
  readonly parsed: ParsedFeishuInbound;
  readonly inboxDir: string;
}): Promise<DownloadedFeishuAttachments> {
  const savedImages: DownloadedFeishuAttachments['savedImages'] = [];
  const savedFiles: DownloadedFeishuAttachments['savedFiles'] = [];
  const promptImages: DownloadedFeishuAttachments['promptImages'] = [];
  const errors: string[] = [];

  if (!options.parsed.images.length && !options.parsed.files.length) {
    return { savedImages, savedFiles, promptImages, errors };
  }

  const day = new Date().toISOString().slice(0, 10);
  const targetDir = join(options.inboxDir, day);
  await mkdir(targetDir, { recursive: true });
  const safeMsgId = sanitizeFileName(options.messageId || 'msg', 'msg').slice(-24);

  for (let i = 0; i < options.parsed.images.length; i += 1) {
    const item = options.parsed.images[i]!;
    try {
      const { buffer, contentType } = await options.downloadResource({
        messageId: options.messageId,
        fileKey: item.key,
        type: 'image',
        maxBytes: MAX_INBOUND_IMAGE_BYTES,
      });
      const mimeType = detectMimeType(buffer, contentType, 'image.png');
      const ext = MIME_TO_EXT[mimeType] ?? '.png';
      const localPath = join(targetDir, `${safeMsgId}-img${i + 1}${ext}`);
      await writeFile(localPath, buffer);
      savedImages.push({ path: localPath, mimeType, bytes: buffer.length, key: item.key });
      if (RPC_SUPPORTED_IMAGE_MIMES.has(mimeType) && buffer.length <= MAX_RPC_IMAGE_BYTES) {
        promptImages.push({ type: 'image', data: buffer.toString('base64'), mimeType });
      }
    } catch (error) {
      errors.push(`图片 #${i + 1}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  for (let i = 0; i < options.parsed.files.length; i += 1) {
    const item = options.parsed.files[i]!;
    try {
      const { buffer, contentType } = await options.downloadResource({
        messageId: options.messageId,
        fileKey: item.key,
        type: item.resourceType,
        maxBytes: MAX_INBOUND_FILE_BYTES,
      });
      const mimeType = detectMimeType(buffer, contentType, item.name);
      const safeName = sanitizeFileName(item.name || `file${i + 1}`, `file${i + 1}`);
      const localPath = join(targetDir, `${safeMsgId}-${safeName}`);
      await writeFile(localPath, buffer);
      savedFiles.push({ path: localPath, name: safeName, mimeType, bytes: buffer.length, key: item.key });
    } catch (error) {
      errors.push(`文件 ${item.name || `#${i + 1}`}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  return { savedImages, savedFiles, promptImages, errors };
}

/** 融合入站文本与已下载附件提示，生成交给主 Pi 的提示正文。 */
export function buildPromptWithAttachments(userText: string, downloaded: DownloadedFeishuAttachments): string {
  const lines: string[] = [];
  if (userText) lines.push(userText);

  if (downloaded.savedImages.length) {
    lines.push('', '【用户随消息发送了图片】');
    for (const img of downloaded.savedImages) {
      lines.push(`- 本地路径：${img.path} (${img.mimeType}, ${(img.bytes / 1024).toFixed(1)} KB)`);
    }
    if (downloaded.promptImages.length) {
      lines.push('（图片已作为多模态视觉输入直接附上，可直接查看内容；如需脚本处理也可读取上述本地路径。）');
    } else {
      lines.push('（图片格式或体积未直接内嵌到视觉输入，请按上述本地路径读取分析。）');
    }
  }

  if (downloaded.savedFiles.length) {
    lines.push('', '【用户随消息发送了文件】');
    for (const f of downloaded.savedFiles) {
      lines.push(`- 文件名：${f.name} | 本地路径：${f.path} (${f.mimeType}, ${(f.bytes / 1024).toFixed(1)} KB)`);
    }
    lines.push('（请按需直接读取或处理上述本地文件。）');
  }

  if (downloaded.errors.length) {
    lines.push('', `【部分附件下载失败】\n${downloaded.errors.map((e) => `- ${e}`).join('\n')}`);
  }

  if (!userText && (downloaded.savedImages.length || downloaded.savedFiles.length)) {
    lines.unshift('用户发送了图片/文件但未附带文字，请先说明你看到了什么内容，并询问需要如何处理。');
  }

  return lines.join('\n').trim();
}
