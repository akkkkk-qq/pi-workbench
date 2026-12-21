// Mobile-first Feishu message rendering.
// Patterns adapted from the hermes Feishu adapter's battle-tested design:
//   - post messages with `md` elements render markdown properly on Feishu
//     mobile (bold, lists, inline code, fenced code blocks, links)
//   - fenced code blocks must be isolated into their own row or the md
//     renderer swallows trailing content on mobile
//   - markdown tables render blank inside post `md` elements → plain text
//   - long replies are split at line boundaries into several messages
//   - post payloads rejected by the API fall back to stripped plain text

export const POST_CHUNK_MAX = 8000;                       // max chars per post chunk
export const TEXT_CHUNK_MAX = 4000;                       // max chars per text chunk

const MARKDOWN_TABLE_RE = /^\|.*\|\n\|[-|: ]+\|/m;
const MARKDOWN_FENCE_OPEN_RE = /^```([^\n`]*)\s*$/;
const MARKDOWN_FENCE_CLOSE_RE = /^```\s*$/;
const MARKDOWN_LINK_RE = /\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
export const POST_CONTENT_INVALID_RE = /content format of the post type is incorrect/i;

/** 计算字符串的 UTF-8 字节长度（飞书卡片 30KB 上限按字节计）。 */
export function utf8ByteLength(text) {
  return Buffer.byteLength(String(text || ''), 'utf8');
}

/** 按 UTF-8 字节上限安全截断，避免把多字节字符或尾部截断成乱码。 */
export function truncateUtf8(text, maxBytes, suffix = '\n\n……内容过长，已截断') {
  const s = String(text || '');
  if (utf8ByteLength(s) <= maxBytes) return s;
  const suffixBytes = utf8ByteLength(suffix);
  const target = Math.max(0, maxBytes - suffixBytes);
  let low = 0;
  let high = s.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (utf8ByteLength(s.slice(0, mid)) <= target) low = mid;
    else high = mid - 1;
  }
  return `${s.slice(0, low)}${suffix}`;
}

/**
 * 按字节上限拆分长 Markdown，并在跨段切分代码块时自动补齐围栏（```），
 * 防止后续卡片把剩余文本吞进未闭合代码块。
 */
export function splitMarkdownChunks(text, maxBytes = 14000) {
  const s = String(text || '').replace(/\r\n/g, '\n');
  if (utf8ByteLength(s) <= maxBytes) return [s];

  const chunks = [];
  let buf = '';
  let openFence = null; // 当前未闭合的代码块起始行，例如 "```ts"

  const fenceCloseOverhead = () => (openFence ? utf8ByteLength('\n```') : 0);
  const pushBuf = () => {
    if (!buf) return;
    chunks.push(openFence ? `${buf}\n\`\`\`` : buf);
    buf = openFence ? `${openFence}\n` : '';
  };

  for (const line of s.split('\n')) {
    const trimmed = line.trim();
    const isOpening = !openFence && MARKDOWN_FENCE_OPEN_RE.test(trimmed);
    const isClosing = Boolean(openFence) && MARKDOWN_FENCE_CLOSE_RE.test(trimmed);
    const nextBuf = buf ? `${buf}\n${line}` : line;

    // 预留可能闭合围栏的字节数，避免溢出单卡限制
    const extraClose = isOpening ? utf8ByteLength('\n```') : (isClosing ? 0 : fenceCloseOverhead());
    if (buf && utf8ByteLength(nextBuf) + extraClose > maxBytes) {
      pushBuf();
    }

    const candidate = buf ? `${buf}\n${line}` : line;
    if (utf8ByteLength(candidate) + extraClose <= maxBytes) {
      buf = candidate;
    } else {
      // 单行超长时按字节硬切，确保每段严格不超限
      let rest = line;
      const budget = Math.max(256, maxBytes - extraClose - utf8ByteLength(openFence ? `${openFence}\n` : '') - 16);
      while (rest) {
        let low = 1;
        let high = rest.length;
        while (low < high) {
          const mid = Math.ceil((low + high) / 2);
          if (utf8ByteLength(rest.slice(0, mid)) <= budget) low = mid;
          else high = mid - 1;
        }
        const piece = rest.slice(0, low);
        rest = rest.slice(low);
        buf = buf ? `${buf}\n${piece}` : piece;
        if (rest) pushBuf();
      }
    }

    if (isOpening) openFence = trimmed;
    else if (isClosing) openFence = null;
  }

  if (buf) {
    chunks.push(openFence ? `${buf}\n\`\`\`` : buf);
  }
  return chunks.length ? chunks : [''];
}

export function stripMarkdown(text) {
  let plain = String(text || '').replace(/\r\n/g, '\n');
  // fenced code blocks: keep the content, drop the fences and language tag
  plain = plain.replace(/```[^\n]*\n([\s\S]*?)```/g, (m, body) => body.replace(/\n+$/, '\n'));
  plain = plain.replace(/^```[^\n]*$/gm, '');
  plain = plain.replace(MARKDOWN_LINK_RE, (m, label, url) => `${label} (${url.trim()})`);
  plain = plain
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^>\s?/gm, '')
    .replace(/^\s*[-*]\s+/gm, '• ')
    .replace(/^\s*\d+[.)]\s+/gm, '· ')
    .replace(/^\s*---+\s*$/gm, '---')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/(^|\s)\*([^*\n]+)\*(?=\s|$)/g, '$1$2')
    .replace(/~~([^~\n]+)~~/g, '$1')
    .replace(/<u>([\s\S]*?)<\/u>/g, '$1')
    .replace(/^\s+|\s+$/gm, '');
  return plain.replace(/\n{3,}/g, '\n\n').trim();
}

export function buildPostRows(content) {
  const rows = [];
  let current = [];
  let inCode = false;
  const flush = () => {
    if (current.length) {
      const segment = current.join('\n');
      if (segment.trim()) rows.push([{ tag: 'md', text: segment }]);
      current = [];
    }
  };
  for (const rawLine of String(content).split('\n')) {
    const stripped = rawLine.trim();
    const isFence = inCode
      ? MARKDOWN_FENCE_CLOSE_RE.test(stripped)
      : MARKDOWN_FENCE_OPEN_RE.test(stripped);
    if (isFence) {
      if (!inCode) flush();
      current.push(rawLine);
      inCode = !inCode;
      if (!inCode) flush();
      continue;
    }
    current.push(rawLine);
  }
  flush();
  return rows.length ? rows : [[{ tag: 'md', text: String(content) }]];
}

export function buildPostPayload(content) {
  if (MARKDOWN_TABLE_RE.test(String(content))) return null;
  return JSON.stringify({ zh_cn: { content: buildPostRows(content) } });
}

export function splitLongText(text, max) {
  const s = String(text || '');
  if (s.length <= max) return [s];
  const chunks = [];
  let buf = '';
  for (const line of s.split('\n')) {
    if (buf && buf.length + line.length + 1 > max) {
      chunks.push(buf);
      buf = line;
    } else {
      buf = buf ? `${buf}\n${line}` : line;
    }
  }
  if (buf) chunks.push(buf);
  // hard-split any single over-long line (very rare)
  return chunks.flatMap((c) => (c.length > max ? c.match(new RegExp(`.{1,${max}}`, 'g')) : [c]));
}
