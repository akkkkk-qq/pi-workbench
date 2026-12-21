/**
 * 飞书 Markdown 排版、Card JSON 2.0 渲染与卡片动作载荷编解码。
 *
 * 复用并 TypeScript 化 `vendor/pi-feishu-agent/{render.mjs,card.mjs}` 已验证的协议细节：
 * - Card JSON 2.0 30KB 字节预算裁剪与跨卡代码块围栏闭合；
 * - `div.text.text_size` / `text_color` 放置在 `div.text` 内规避飞书 200621 报错；
 * - 主 Pi 流式卡、绿色验收交付卡、橙色阻塞提醒卡、状态卡与交互审批卡骨架；
 * - 紧凑卡片按钮动作载荷 `{ v: 1, ns: "sd" | "del" | "ui", action, id }` 校验与解析。
 */
import { basename } from 'node:path';
import type { AcceptCardPayload, FeishuCardActionPayload } from './feishu-types.ts';

export const POST_CHUNK_MAX = 8_000;
export const TEXT_CHUNK_MAX = 4_000;
export const CARD_MAX_JSON_BYTES = 26_000;
export const CARD_BODY_CHUNK_BYTES = 14_000;
export const DEFAULT_STREAM_ELEMENT_ID = 'md_main';
export const POST_CONTENT_INVALID_RE = /content format of the post type is incorrect/i;

const MARKDOWN_TABLE_RE = /^\|.*\|\n\|[-|: ]+\|/m;
const MARKDOWN_FENCE_OPEN_RE = /^```([^\n`]*)\s*$/;
const MARKDOWN_FENCE_CLOSE_RE = /^```\s*$/;
const MARKDOWN_LINK_RE = /\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;

export type FeishuCardStatus = 'running' | 'done' | 'error' | 'aborted' | 'info' | 'warning';

const STATUS_META: Record<FeishuCardStatus, { template: string; icon: string; label: string }> = {
  running: { template: 'blue', icon: '⏳', label: '处理中' },
  done: { template: 'green', icon: '✅', label: '已完成' },
  error: { template: 'red', icon: '❌', label: '处理失败' },
  aborted: { template: 'grey', icon: '⏹️', label: '已中止' },
  info: { template: 'wathet', icon: 'ℹ️', label: '信息' },
  warning: { template: 'orange', icon: '⚠️', label: '提醒' },
};

export interface FeishuToolTraceEntry {
  readonly id: string;
  readonly name: string;
  readonly detail: string;
  status: 'running' | 'done' | 'error';
  readonly startedAt: number;
  durationMs: number | null;
}

export interface FeishuCardButtonSpec {
  readonly label: string;
  readonly style?: 'primary' | 'danger' | 'default';
  readonly payload: FeishuCardActionPayload;
}

export interface BuildCardJsonOptions {
  readonly title?: string;
  readonly status?: FeishuCardStatus;
  readonly markdown?: string;
  readonly tools?: readonly FeishuToolTraceEntry[];
  readonly toolsExpanded?: boolean;
  readonly buttons?: readonly FeishuCardButtonSpec[];
  /** 可选附加 Card JSON 2.0 元素（例如内嵌 `form` 表单），在非流式模式下置于按钮区下方、页脚上方。 */
  readonly extraElements?: ReadonlyArray<Record<string, unknown>>;
  readonly footer?: string;
  readonly summary?: string;
  readonly streamingMode?: boolean;
  readonly elementId?: string;
}

export interface FeishuCardDocument {
  readonly schema: '2.0';
  readonly config: {
    readonly wide_screen_mode: true;
    readonly update_multi: true;
    readonly summary: { readonly content: string };
    readonly streaming_mode?: true;
  };
  readonly header: {
    readonly title: { readonly tag: 'plain_text'; readonly content: string };
    readonly template: string;
  };
  readonly body: {
    readonly elements: Array<Record<string, unknown>>;
  };
}

/** 计算 UTF-8 字节长度（飞书 30KB 卡片限制按 UTF-8 字节计）。 */
export function utf8ByteLength(text: string): number {
  return Buffer.byteLength(String(text || ''), 'utf8');
}

/** 按 UTF-8 字节上限安全截断，保证不会截断多字节字符。 */
export function truncateUtf8(text: string, maxBytes: number, suffix = '\n\n……内容过长，已截断'): string {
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

/** 按字节上限拆分长 Markdown，并在跨段切分代码块时自动补齐并续开围栏。 */
export function splitMarkdownChunks(text: string, maxBytes = CARD_BODY_CHUNK_BYTES): string[] {
  const s = String(text || '').replace(/\r\n/gu, '\n');
  if (utf8ByteLength(s) <= maxBytes) return [s];

  const chunks: string[] = [];
  let buf = '';
  let openFence: string | null = null;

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

    const extraClose = isOpening ? utf8ByteLength('\n```') : (isClosing ? 0 : fenceCloseOverhead());
    if (buf && utf8ByteLength(nextBuf) + extraClose > maxBytes) {
      pushBuf();
    }

    const candidate = buf ? `${buf}\n${line}` : line;
    if (utf8ByteLength(candidate) + extraClose <= maxBytes) {
      buf = candidate;
    } else {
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

/** 去除常见 Markdown 标记，供纯文本兜底投递使用。 */
export function stripMarkdown(text: string): string {
  let plain = String(text || '').replace(/\r\n/gu, '\n');
  plain = plain.replace(/```[^\n]*\n([\s\S]*?)```/gu, (_m, body: string) => body.replace(/\n+$/u, '\n'));
  plain = plain.replace(/^```[^\n]*$/gmu, '');
  plain = plain.replace(MARKDOWN_LINK_RE, (_m, label: string, url: string) => `${label} (${url.trim()})`);
  plain = plain
    .replace(/^#{1,6}\s+/gmu, '')
    .replace(/^>\s?/gmu, '')
    .replace(/^\s*[-*]\s+/gmu, '• ')
    .replace(/^\s*\d+[.)]\s+/gmu, '· ')
    .replace(/^\s*---+\s*$/gmu, '---')
    .replace(/`([^`\n]+)`/gu, '$1')
    .replace(/\*\*([^*\n]+)\*\*/gu, '$1')
    .replace(/(^|\s)\*([^*\n]+)\*(?=\s|$)/gu, '$1$2')
    .replace(/~~([^~\n]+)~~/gu, '$1')
    .replace(/<u>([\s\S]*?)<\/u>/gu, '$1')
    .replace(/^\s+|\s+$/gmu, '');
  return plain.replace(/\n{3,}/gu, '\n\n').trim();
}

/** 将 Markdown 拆成飞书 post 的 `md` 行，独立隔离代码块避免移动端吞字。 */
export function buildPostRows(content: string): Array<Array<{ tag: 'md'; text: string }>> {
  const rows: Array<Array<{ tag: 'md'; text: string }>> = [];
  let current: string[] = [];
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

/** 构造飞书 post 消息体；含 Markdown 表格时返回 null 交由纯文本或卡片处理。 */
export function buildPostPayload(content: string): string | null {
  if (MARKDOWN_TABLE_RE.test(String(content))) return null;
  return JSON.stringify({ zh_cn: { content: buildPostRows(content) } });
}

export function splitLongText(text: string, max: number): string[] {
  const s = String(text || '');
  if (s.length <= max) return [s];
  const chunks: string[] = [];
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
  return chunks.flatMap((c) => {
    if (c.length <= max) return [c];
    const parts: string[] = [];
    for (let i = 0; i < c.length; i += max) parts.push(c.slice(i, i + max));
    return parts;
  });
}

export function formatDuration(ms: number): string {
  const safe = Math.max(0, Number(ms) || 0);
  if (safe < 1000) return `${Math.round(safe)}ms`;
  const sec = safe / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const min = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  return `${min}m${rem}s`;
}

/** 提取工具调用简短参数摘要并屏蔽疑似凭据片段。 */
export function summarizeToolArgs(toolName: string, args: unknown): string {
  if (!args || typeof args !== 'object') return '';
  const obj = args as Record<string, unknown>;
  const candidate = obj.path ?? obj.file_path ?? obj.filePath ?? obj.command ?? obj.query ?? obj.url ?? obj.task_id ?? '';
  if (typeof candidate !== 'string' || !candidate) return '';
  let text = candidate.replace(/\s+/gu, ' ').trim();
  if (/(sk-[a-z0-9]{10,}|bearer\s+\S+|token["'=:\s]+\S{8,}|secret["'=:\s]+\S{6,}|app_secret["'=:\s]+\S+)/iu.test(text)) {
    return '[含敏感参数已省略]';
  }
  if (toolName === 'read' || toolName === 'edit' || toolName === 'write') {
    text = basename(text) || text;
  }
  return text.length > 60 ? `${text.slice(0, 57)}…` : text;
}

export function formatToolTraceMarkdown(tools: readonly FeishuToolTraceEntry[] = []): string {
  if (!tools.length) return '';
  return tools.map((item) => {
    const icon = item.status === 'running' ? '⏳' : item.status === 'error' ? '❌' : '✅';
    const dur = item.durationMs !== null ? ` (${formatDuration(item.durationMs)})` : '';
    const detail = item.detail ? ` — ${item.detail}` : '';
    return `- ${icon} \`${item.name}\`${detail}${dur}`;
  }).join('\n');
}

/** 编码飞书卡片按钮回调载荷，保持结构稳定便于幂等校验。 */
export function encodeCardAction(payload: FeishuCardActionPayload): Record<string, unknown> {
  return {
    v: 1,
    ns: payload.ns,
    action: payload.action,
    id: payload.id,
  };
}

/** 解析并校验 `card.action.trigger` 中的 `action.value` 载荷；非法载荷一律返回 undefined。 */
export function parseCardAction(raw: unknown): FeishuCardActionPayload | undefined {
  let obj: unknown = raw;
  if (typeof raw === 'string') {
    try { obj = JSON.parse(raw); } catch { return undefined; }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return undefined;
  const rec = obj as Record<string, unknown>;
  if (rec.v !== 1) return undefined;
  if (rec.ns !== 'sd' && rec.ns !== 'del' && rec.ns !== 'ui') return undefined;
  if (typeof rec.action !== 'string' || !rec.action.trim() || rec.action.length > 48) return undefined;
  if (typeof rec.id !== 'string' || !rec.id.trim() || rec.id.length > 128) return undefined;
  return {
    v: 1,
    ns: rec.ns,
    action: rec.action.trim(),
    id: rec.id.trim(),
  };
}

/** 生成卡片按钮幂等去重键（返工/确认结束按卡片 messageId 隔离，避免多轮验收卡相互锁死）。 */
export function cardActionIdempotencyKey(payload: FeishuCardActionPayload, messageId?: string): string {
  const scopeByMessage = payload.ns === 'sd' && (payload.action === 'rework' || payload.action === 'confirm_done');
  if (scopeByMessage && messageId?.trim()) {
    return `${payload.ns}:${payload.id}:${payload.action}:${messageId.trim()}`;
  }
  return `${payload.ns}:${payload.id}:${payload.action}`;
}

/** 构建飞书 Card JSON 2.0 卡片对象，并自动控制总字节体积在 30KB 硬限制以内。 */
export function buildCardJson(options: BuildCardJsonOptions = {}): FeishuCardDocument {
  const {
    title = 'Pi 工作台',
    status = 'done',
    markdown = '',
    tools = [],
    toolsExpanded = false,
    buttons = [],
    extraElements = [],
    footer = '',
    summary = '',
    streamingMode = false,
    elementId = DEFAULT_STREAM_ELEMENT_ID,
  } = options;

  const meta = STATUS_META[status] ?? STATUS_META.info;
  const headerTitle = title.startsWith(meta.icon) ? title : `${meta.icon} ${title}`;
  const summaryText = (summary || `${headerTitle} ${markdown}`.replace(/\s+/gu, ' ').trim()).slice(0, 100);

  const makeCard = (mdText: string, toolEntries: readonly FeishuToolTraceEntry[], footerText: string): FeishuCardDocument => {
    const elements: Array<Record<string, unknown>> = [];
    if (toolEntries.length > 0) {
      const doneCount = toolEntries.filter((t) => t.status !== 'running').length;
      const runningCount = toolEntries.length - doneCount;
      const panelTitle = runningCount > 0
        ? `🔧 工具执行摘要（进行中 ${runningCount} / 共 ${toolEntries.length} 次）`
        : `🔧 工具执行摘要（共 ${toolEntries.length} 次，点击展开）`;
      elements.push({
        tag: 'collapsible_panel',
        expanded: Boolean(toolsExpanded),
        background_color: 'grey',
        header: {
          title: { tag: 'plain_text', content: panelTitle },
          vertical_align: 'center',
        },
        elements: [{ tag: 'markdown', content: formatToolTraceMarkdown(toolEntries) }],
      });
    }

    elements.push({
      tag: 'markdown',
      element_id: elementId,
      content: mdText || ' ',
    });

    if (buttons.length > 0 && !streamingMode) {
      elements.push({
        tag: 'column_set',
        flex_mode: 'none',
        horizontal_spacing: 'small',
        columns: buttons.map((btn) => ({
          tag: 'column',
          width: 'auto',
          elements: [
            {
              tag: 'button',
              text: { tag: 'plain_text', content: btn.label },
              type: btn.style ?? 'default',
              size: 'small',
              value: encodeCardAction(btn.payload),
            },
          ],
        })),
      });
    }

    if (extraElements.length > 0 && !streamingMode) {
      for (const el of extraElements) {
        elements.push(el);
      }
    }

    if (footerText) {
      elements.push({ tag: 'hr' });
      // Card JSON 2.0 规定 text_size / text_color 必须位于 div.text 内部，放在 div 顶层会报 200621
      elements.push({
        tag: 'div',
        text: {
          tag: 'plain_text',
          content: footerText,
          text_size: 'notation',
          text_color: 'grey',
        },
      });
    }

    return {
      schema: '2.0',
      config: {
        wide_screen_mode: true,
        update_multi: true,
        summary: { content: summaryText || headerTitle },
        ...(streamingMode ? { streaming_mode: true } : {}),
      },
      header: {
        title: { tag: 'plain_text', content: headerTitle },
        template: meta.template,
      },
      body: { elements },
    };
  };

  let keptTools = Array.isArray(tools) ? tools.slice(-25) : [];
  let md = String(markdown || '');
  let card = makeCard(md, keptTools, footer);

  if (utf8ByteLength(JSON.stringify(card)) > CARD_MAX_JSON_BYTES && keptTools.length > 8) {
    keptTools = keptTools.slice(-8);
    card = makeCard(md, keptTools, footer);
  }
  if (utf8ByteLength(JSON.stringify(card)) > CARD_MAX_JSON_BYTES) {
    const emptyCardBytes = utf8ByteLength(JSON.stringify(makeCard('', keptTools, footer)));
    const budget = Math.max(1024, Math.floor((CARD_MAX_JSON_BYTES - emptyCardBytes) * 0.85));
    md = truncateUtf8(md, budget);
    card = makeCard(md, keptTools, footer);
  }
  return card;
}

/** 渲染主 Pi 流式卡片（蓝头，正文主元素 `md_main`）。 */
export function buildMainStreamingCard(options: {
  readonly title?: string;
  readonly markdown: string;
  readonly streamingMode?: boolean;
  readonly tools?: readonly FeishuToolTraceEntry[];
  readonly footer?: string;
}): FeishuCardDocument {
  return buildCardJson({
    title: options.title ?? 'Pi 工作台 · 处理中',
    status: 'running',
    markdown: options.markdown,
    tools: options.tools,
    toolsExpanded: false,
    footer: options.footer,
    streamingMode: options.streamingMode ?? true,
    elementId: DEFAULT_STREAM_ELEMENT_ID,
  });
}

export interface DispatchTaskCardOptions {
  readonly taskId: string;
  readonly title: string;
  readonly workerName: string;
  readonly workerKind?: string;
  readonly cwd?: string;
  readonly branchName?: string | null;
  readonly round?: number;
  readonly resolvedStatus?: 'cancelled' | 'done' | 'failed';
  readonly resolvedNote?: string;
}

/** 渲染派活任务进度/控制卡片（蓝头，带「查看进度 / 中止任务」按钮；终态隐藏按钮）。 */
export function buildDispatchTaskCard(options: DispatchTaskCardOptions): FeishuCardDocument {
  const lines: string[] = [
    `**任务**：${options.title}（\`${options.taskId}\`）`,
    `**执行 Worker**：\`${options.workerName}\`${options.workerKind ? `（${options.workerKind}）` : ''}${options.round && options.round > 1 ? ` · 第 ${options.round} 轮` : ''}`,
  ];
  if (options.cwd) lines.push(`**目录**：\`${options.cwd}\``);
  if (options.branchName) lines.push(`**分支**：\`${options.branchName}\``);
  if (options.resolvedNote?.trim()) {
    lines.push('', `**处理结果**：${options.resolvedNote.trim()}`);
  }

  const isTerminal = Boolean(options.resolvedStatus);
  const statusMap: Record<NonNullable<DispatchTaskCardOptions['resolvedStatus']>, FeishuCardStatus> = {
    cancelled: 'aborted',
    done: 'done',
    failed: 'error',
  };
  const titlePrefix = options.resolvedStatus === 'cancelled'
    ? '任务已中止'
    : options.resolvedStatus === 'done'
      ? '任务已完成'
      : options.resolvedStatus === 'failed'
        ? '任务失败'
        : (options.round && options.round > 1 ? '返工执行中' : '后台派活中');

  const buttons: FeishuCardButtonSpec[] = isTerminal
    ? []
    : [
        { label: '📋 查看进度', style: 'default', payload: { v: 1, ns: 'sd', action: 'view_progress', id: options.taskId } },
        { label: '⏹️ 中止任务', style: 'danger', payload: { v: 1, ns: 'sd', action: 'cancel', id: options.taskId } },
      ];

  return buildCardJson({
    title: `${titlePrefix} · ${options.title}`,
    status: options.resolvedStatus ? statusMap[options.resolvedStatus] : 'running',
    markdown: lines.join('\n'),
    buttons,
    footer: isTerminal
      ? `任务 ${options.taskId} · ${titlePrefix}`
      : `任务 ${options.taskId} · 后台静音推进，完成后主 Pi 自动验收回传`,
    summary: `${titlePrefix}：${options.title}`,
  });
}

export interface BuildAcceptCardOptions {
  /** 终态覆写：点击「确认结束」或「提交返工」后隐藏按钮与表单并展示当前状态。 */
  readonly resolvedState?: 'confirmed' | 'reworking';
  readonly resolvedNote?: string;
}

/** 渲染绿色验收交付卡片（默认即已完成收口，不放多余确认按钮或表单；如需继续改直接在话题回复即可）。 */
export function buildAcceptCard(
  payload: AcceptCardPayload,
  options: BuildAcceptCardOptions = {},
): FeishuCardDocument {
  const lines: string[] = [
    `**任务**：${payload.title}（\`${payload.taskId}\`）`,
    '',
    payload.summary.trim(),
  ];

  if (payload.checks.length > 0) {
    lines.push('', '**核验依据**：');
    for (const item of payload.checks) {
      const clean = item.trim();
      if (clean) lines.push(`- ${clean}`);
    }
  }

  if (payload.artifactName) {
    lines.push('', `**交付产物**：\`${payload.artifactName}\``);
  }
  if (payload.linkUrl) {
    lines.push('', `**在线查看**：[打开已核验页面](${payload.linkUrl})`);
  }
  if (options.resolvedNote?.trim()) {
    lines.push('', `**最新状态**：${options.resolvedNote.trim()}`);
  }

  const footerParts = [`任务 ${payload.taskId}`];
  if (payload.worker) footerParts.push(`Worker ${payload.worker}`);
  if (options.resolvedState === 'confirmed') {
    footerParts.push('已确认结束');
  } else if (options.resolvedState === 'reworking') {
    footerParts.push('已提交返工');
  } else {
    footerParts.push(payload.threadHint?.trim() || '如需继续修改，直接在本话题回复即可');
  }

  const titlePrefix = options.resolvedState === 'reworking'
    ? '已派发返工'
    : options.resolvedState === 'confirmed'
      ? '已确认结束'
      : '验收通过';

  return buildCardJson({
    title: `${titlePrefix} · ${payload.title}`,
    status: options.resolvedState === 'reworking' ? 'running' : 'done',
    markdown: lines.join('\n'),
    footer: footerParts.join(' · '),
    summary: `${titlePrefix}：${payload.title}`,
  });
}

/** 渲染橙色阻塞提醒卡片。 */
export function buildBlockedCard(options: {
  readonly taskId: string;
  readonly title: string;
  readonly workerName?: string;
  readonly snapshot?: string;
  readonly hint: string;
}): FeishuCardDocument {
  const lines: string[] = [
    `**任务**：${options.title}（\`${options.taskId}\`）`,
    ...(options.workerName ? [`**Worker**：\`${options.workerName}\``] : []),
  ];
  if (options.snapshot?.trim()) {
    lines.push('', '**当前等待信息**：', '```', options.snapshot.trim().slice(0, 1200), '```');
  }
  lines.push('', options.hint);

  return buildCardJson({
    title: `等待确认 · ${options.title}`,
    status: 'warning',
    markdown: lines.join('\n'),
    buttons: [
      { label: '📋 查看进度', style: 'default', payload: { v: 1, ns: 'sd', action: 'view_progress', id: options.taskId } },
      { label: '⏹️ 中止任务', style: 'danger', payload: { v: 1, ns: 'sd', action: 'cancel', id: options.taskId } },
    ],
    footer: `任务 ${options.taskId} · 直接在本话题回复即可推进`,
  });
}

/** 渲染简明状态/命令卡片（用于 `/work` `/model` `/abort` `/new` `/restart`）。 */
export function buildStatusCard(options: {
  readonly title: string;
  readonly markdown: string;
  readonly status?: FeishuCardStatus;
  readonly footer?: string;
}): FeishuCardDocument {
  return buildCardJson({
    title: options.title,
    status: options.status ?? 'info',
    markdown: options.markdown,
    footer: options.footer,
  });
}

/** 渲染 `send_to_user` 交互卡片（含审批/接管确定性按钮，处理后支持原卡更新为终态并隐藏按钮）。 */
export function buildInteractionCard(options: {
  readonly kind: 'information' | 'approval' | 'takeover' | 'message';
  readonly requestId?: string;
  readonly promptText: string;
  readonly resolvedStatus?: 'done' | 'aborted';
  readonly resolvedLabel?: string;
}): FeishuCardDocument {
  const titleMap: Record<typeof options.kind, string> = {
    information: '需要补充信息',
    approval: '请确认本次操作',
    takeover: '请在本机页面亲自处理',
    message: '工作台通知',
  };
  const statusMap: Record<typeof options.kind, FeishuCardStatus> = {
    information: 'warning',
    approval: 'warning',
    takeover: 'warning',
    message: 'info',
  };

  const isResolved = Boolean(options.resolvedStatus);
  const buttons: FeishuCardButtonSpec[] = [];
  if (!isResolved && options.requestId && options.kind === 'approval') {
    buttons.push(
      { label: '✅ 同意这次操作', style: 'primary', payload: { v: 1, ns: 'ui', action: 'approve', id: options.requestId } },
      { label: '❌ 取消', style: 'danger', payload: { v: 1, ns: 'ui', action: 'reject', id: options.requestId } },
    );
  } else if (!isResolved && options.requestId && options.kind === 'takeover') {
    buttons.push(
      { label: '✅ 我已处理完', style: 'primary', payload: { v: 1, ns: 'ui', action: 'done', id: options.requestId } },
      { label: '❌ 取消', style: 'danger', payload: { v: 1, ns: 'ui', action: 'reject', id: options.requestId } },
    );
  }

  const markdown = options.resolvedLabel
    ? `${options.promptText}\n\n**处理结果**：${options.resolvedLabel}`
    : options.promptText;

  return buildCardJson({
    title: options.resolvedLabel ? `${titleMap[options.kind]} · ${options.resolvedLabel}` : titleMap[options.kind],
    status: options.resolvedStatus ?? statusMap[options.kind],
    markdown,
    buttons,
    footer: options.requestId
      ? (options.resolvedLabel ? `请求 ${options.requestId} · ${options.resolvedLabel}` : `请求 ${options.requestId}`)
      : undefined,
  });
}

/** 渲染删除保护确认卡片（含「同意删除 / 拒绝」按钮；决定/超时后原卡更新为终态并隐藏按钮）。 */
export function buildDeleteApprovalCard(options: {
  readonly requestId: string;
  readonly requester: string;
  readonly command: string;
  readonly paths: readonly string[];
  readonly cwd: string;
  readonly resolvedStatus?: 'approved' | 'rejected' | 'timeout' | 'cancelled';
  readonly resolvedNote?: string;
}): FeishuCardDocument {
  const lines = [
    `**发起方**：${options.requester}`,
    `**目录**：\`${options.cwd}\``,
    `**命令**：\`${options.command}\``,
    '',
    '**涉及已有路径**：',
    ...options.paths.slice(0, 12).map((p) => `- \`${p}\``),
    ...(options.paths.length > 12 ? [`- …另有 ${options.paths.length - 12} 项`] : []),
  ];

  const resolvedTitleMap: Record<NonNullable<typeof options.resolvedStatus>, { title: string; status: FeishuCardStatus; defaultNote: string }> = {
    approved: { title: '危险删除确认 · 已批准', status: 'done', defaultNote: '用户已批准本次删除操作。' },
    rejected: { title: '危险删除确认 · 已拒绝', status: 'aborted', defaultNote: '用户已拒绝本次删除操作。' },
    timeout: { title: '危险删除确认 · 已超时拒绝', status: 'aborted', defaultNote: '等待确认超时，已自动按拒绝处理。' },
    cancelled: { title: '危险删除确认 · 已取消拒绝', status: 'aborted', defaultNote: '本次操作已中止，已按拒绝处理。' },
  };
  const resolved = options.resolvedStatus ? resolvedTitleMap[options.resolvedStatus] : undefined;
  if (resolved) {
    lines.push('', `**处理结果**：${options.resolvedNote?.trim() || resolved.defaultNote}`);
  }

  return buildCardJson({
    title: resolved ? resolved.title : '危险删除确认',
    status: resolved ? resolved.status : 'warning',
    markdown: lines.join('\n'),
    buttons: resolved
      ? []
      : [
          { label: '✅ 同意删除', style: 'danger', payload: { v: 1, ns: 'del', action: 'approve', id: options.requestId } },
          { label: '❌ 拒绝', style: 'default', payload: { v: 1, ns: 'del', action: 'reject', id: options.requestId } },
        ],
    footer: resolved
      ? `删除确认 ${options.requestId} · ${resolved.defaultNote}`
      : `删除确认 ${options.requestId} · 超时默认拒绝`,
  });
}
