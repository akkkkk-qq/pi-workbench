// 飞书 Card JSON 2.0 与 CardKit 流式卡片引擎。
// 设计原则：
// 1. 优先尝试 CardKit 原生打字机流式卡片（需 cardkit:card:write 权限）；
// 2. 若权限缺失或被拒绝，自动降级为 Card JSON 2.0 + PATCH /im/v1/messages/:id 节流更新（无需额外权限）；
// 3. 若卡片接口整体失败，兜底回退到上层传入的 post / 纯文本回复函数；
// 4. 所有网络更新通过串行 Promise 链与单调递增 sequence 保护，避免乱序覆盖或 200850/300309 错误。

import { randomUUID } from 'node:crypto';
import { splitMarkdownChunks, truncateUtf8, utf8ByteLength } from './render.mjs';

// 飞书卡片 JSON 上限 30KB，留出转义与外层信封余量
export const CARD_MAX_JSON_BYTES = 26000;
export const CARD_BODY_CHUNK_BYTES = 14000;

const CARDKIT_THROTTLE_MS = 280;
const PATCH_THROTTLE_MS = 750;
const DEFAULT_ELEMENT_ID = 'md_main';

// CardKit 权限缺失或不可用的典型错误码（如 99991672 缺 cardkit:card:write）
const PERMISSION_DENIED_CODES = new Set([99991672, 99991668, 99991663, 99991403]);
// 飞书会话不支持话题回复（reply_in_thread）的错误码
const THREAD_UNSUPPORTED_CODES = new Set([230071]);

const STATUS_META = {
  running: { template: 'blue', icon: '⏳', label: '处理中' },
  done: { template: 'green', icon: '✅', label: '已完成' },
  error: { template: 'red', icon: '❌', label: '处理失败' },
  aborted: { template: 'grey', icon: '⏹️', label: '已中止' },
  info: { template: 'wathet', icon: 'ℹ️', label: '信息' },
  warning: { template: 'orange', icon: '⚠️', label: '提醒' },
};

/** 判断错误是否为当前会话/群组不支持话题回复（230071），用于自动降级普通引用回复。 */
export function isThreadReplyUnsupportedError(body) {
  const code = Number(body?.code);
  if (THREAD_UNSUPPORTED_CODES.has(code)) return true;
  const msg = String(body?.msg || '').toLowerCase();
  return msg.includes('not support reply in thread') || msg.includes('reply_in_thread');
}

/** 把飞书 API 响应中的权限错误转换成明确判定，便于自动降级并提示所需 scope。 */
export function isFeishuPermissionError(status, body) {
  if (status === 403) return true;
  const code = Number(body?.code);
  if (PERMISSION_DENIED_CODES.has(code)) return true;
  const msg = String(body?.msg || '').toLowerCase();
  return msg.includes('permission') || msg.includes('scope') || msg.includes('cardkit:card:write');
}

/** 格式化耗时（毫秒 -> 可读短文本）。 */
export function formatDuration(ms) {
  const safe = Math.max(0, Number(ms) || 0);
  if (safe < 1000) return `${Math.round(safe)}ms`;
  const sec = safe / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const min = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  return `${min}m${rem}s`;
}

/** 格式化折叠面板内的工具调用清单。 */
export function formatToolTraceMarkdown(tools = []) {
  if (!tools.length) return '';
  const lines = [];
  for (const item of tools) {
    const icon = item.status === 'running' ? '⏳' : item.status === 'error' ? '❌' : '✅';
    const dur = item.durationMs != null ? ` (${formatDuration(item.durationMs)})` : '';
    const detail = item.detail ? ` — ${item.detail}` : '';
    lines.push(`- ${icon} \`${item.name}\`${detail}${dur}`);
  }
  return lines.join('\n');
}

/**
 * 构建飞书 Card JSON 2.0 卡片对象。
 * 支持：状态着色标题栏、原生 Markdown（含表格/代码块）、工具轨迹折叠面板、灰色注脚。
 * 会自动校验 UTF-8 序列化体积，防止超出飞书 30KB 硬限制。
 */
export function buildCardJson({
  title = 'Pi Agent',
  status = 'done',
  markdown = '',
  tools = [],
  toolsExpanded = false,
  footer = '',
  summary = '',
  streamingMode = false,
  elementId = DEFAULT_ELEMENT_ID,
} = {}) {
  const meta = STATUS_META[status] || STATUS_META.info;
  const headerTitle = title.startsWith(meta.icon) ? title : `${meta.icon} ${title}`;
  const summaryText = (summary || `${headerTitle} ${markdown}`.replace(/\s+/g, ' ').trim()).slice(0, 100);

  const makeCard = (mdText, toolEntries, footerText) => {
    const elements = [];
    if (toolEntries.length) {
      const doneCount = toolEntries.filter((t) => t.status !== 'running').length;
      const runningCount = toolEntries.length - doneCount;
      const panelTitle = runningCount > 0
        ? `🔧 工具执行轨迹（进行中 ${runningCount} / 共 ${toolEntries.length} 次）`
        : `🔧 工具执行轨迹（共 ${toolEntries.length} 次，点击展开）`;
      elements.push({
        tag: 'collapsible_panel',
        expanded: Boolean(toolsExpanded),
        background_color: 'grey',
        header: {
          title: {
            tag: 'plain_text',
            content: panelTitle,
          },
          vertical_align: 'center',
        },
        elements: [
          {
            tag: 'markdown',
            content: formatToolTraceMarkdown(toolEntries),
          },
        ],
      });
    }

    elements.push({
      tag: 'markdown',
      element_id: elementId,
      content: mdText || ' ',
    });

    if (footerText) {
      elements.push({ tag: 'hr' });
      // Card JSON 2.0 规定 text_size / text_color 必须位于 div.text 内部，放在 div 根层会触发 200621 报错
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

    const config = {
      wide_screen_mode: true,
      update_multi: true,
      summary: { content: summaryText || headerTitle },
    };
    if (streamingMode) {
      config.streaming_mode = true;
    }

    return {
      schema: '2.0',
      config,
      header: {
        title: {
          tag: 'plain_text',
          content: headerTitle,
        },
        template: meta.template,
      },
      body: { elements },
    };
  };

  // 先尝试全量组装；若超过飞书 30KB 限制，优先压缩工具轨迹，再按字节安全截断正文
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

/**
 * 底层飞书卡片 HTTP 传输器。
 * 维护进程级 CardKit 能力缓存：首次探测到缺少 cardkit:card:write 后自动切换 PATCH 模式，避免每次请求多一次失败往返。
 */
export class FeishuCardClient {
  constructor({
    openBaseUrl,
    getToken,
    fetchImpl = fetch,
    cardMode = 'auto', // 'auto' | 'cardkit' | 'patch' | 'post'
    replyInThreadMode = 'auto', // 'auto' | 'always' | 'never'
    onWarn = (msg) => console.warn(msg),
  }) {
    this.openBaseUrl = String(openBaseUrl || 'https://open.feishu.cn').replace(/\/+$/, '');
    this.getToken = getToken;
    this.fetch = fetchImpl;
    this.cardMode = String(cardMode || 'auto').toLowerCase();
    this.replyInThreadMode = String(replyInThreadMode || 'auto').toLowerCase();
    this.onWarn = onWarn;
    this.cardkitDisabledReason = null;
    this.threadUnsupportedChats = new Set();
  }

  shouldReplyInThread(chatId, override) {
    if (override === false || this.replyInThreadMode === 'never') return false;
    if (override === true) return !(chatId && this.threadUnsupportedChats.has(chatId));
    if (this.replyInThreadMode === 'always') return !(chatId && this.threadUnsupportedChats.has(chatId));
    return !(chatId && this.threadUnsupportedChats.has(chatId));
  }

  markThreadUnsupported(chatId) {
    if (chatId && !this.threadUnsupportedChats.has(chatId)) {
      this.threadUnsupportedChats.add(chatId);
      this.onWarn(`[thread] 会话 ${chatId} 不支持话题回复 (230071)，已自动回退普通引用回复`);
    }
  }

  effectiveMode() {
    if (this.cardMode === 'post') return 'post';
    if (this.cardMode === 'patch') return 'patch';
    if (this.cardMode === 'cardkit') return 'cardkit';
    return this.cardkitDisabledReason ? 'patch' : 'cardkit';
  }

  async _request(path, { method = 'POST', body } = {}) {
    const token = await this.getToken();
    const res = await this.fetch(`${this.openBaseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json; charset=utf-8',
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok && !data.code, status: res.status, data };
  }

  /** 创建 CardKit 卡片实体；若缺权限则返回 { permissionDenied: true } 供上层降级。 */
  async createCardKitEntity(cardJson) {
    const resp = await this._request('/open-apis/cardkit/v1/cards', {
      method: 'POST',
      body: {
        type: 'card_json',
        data: JSON.stringify(cardJson),
      },
    });
    if (resp.ok && resp.data?.data?.card_id) {
      return { ok: true, cardId: resp.data.data.card_id };
    }
    const permissionDenied = isFeishuPermissionError(resp.status, resp.data);
    return {
      ok: false,
      permissionDenied,
      status: resp.status,
      body: resp.data,
      error: `CardKit create failed: ${resp.status} ${JSON.stringify(resp.data)}`,
    };
  }

  /** 将 CardKit 卡片实体作为回复发出；默认尝试话题回复，若会话不支持 (230071) 自动降级重试。 */
  async replyCardKit(replyToMessageId, cardId, { chatId, replyInThread } = {}) {
    const useThread = this.shouldReplyInThread(chatId, replyInThread);
    const content = JSON.stringify({ type: 'card', data: { card_id: cardId } });
    let resp = await this._request(`/open-apis/im/v1/messages/${replyToMessageId}/reply`, {
      method: 'POST',
      body: {
        msg_type: 'interactive',
        content,
        ...(useThread ? { reply_in_thread: true } : {}),
      },
    });
    if (!resp.ok && useThread && isThreadReplyUnsupportedError(resp.data)) {
      this.markThreadUnsupported(chatId);
      resp = await this._request(`/open-apis/im/v1/messages/${replyToMessageId}/reply`, {
        method: 'POST',
        body: { msg_type: 'interactive', content },
      });
    }
    if (!resp.ok) {
      throw new Error(`Reply CardKit failed: ${resp.status} ${JSON.stringify(resp.data)}`);
    }
    return resp.data?.data?.message_id || null;
  }

  /** CardKit 流式更新指定文本/Markdown 组件内容（需严格递增 sequence）。 */
  async streamCardKitContent(cardId, elementId, content, sequence) {
    const resp = await this._request(`/open-apis/cardkit/v1/cards/${cardId}/elements/${elementId}/content`, {
      method: 'PUT',
      body: {
        content: String(content || ' '),
        sequence,
        uuid: randomUUID(),
      },
    });
    if (!resp.ok) {
      throw new Error(`CardKit stream content failed: ${resp.status} ${JSON.stringify(resp.data)}`);
    }
  }

  /** CardKit 更新卡片全局配置（用于显式关闭 streaming_mode）。 */
  async patchCardKitSettings(cardId, settingsObj, sequence) {
    const resp = await this._request(`/open-apis/cardkit/v1/cards/${cardId}/settings`, {
      method: 'PATCH',
      body: {
        settings: JSON.stringify(settingsObj),
        sequence,
        uuid: randomUUID(),
      },
    });
    if (!resp.ok) {
      throw new Error(`CardKit patch settings failed: ${resp.status} ${JSON.stringify(resp.data)}`);
    }
  }

  /** CardKit 全量替换卡片（关闭流式后用于应用最终标题色、折叠工具面板与注脚）。 */
  async updateCardKitFull(cardId, cardJson, sequence) {
    const resp = await this._request(`/open-apis/cardkit/v1/cards/${cardId}`, {
      method: 'PUT',
      body: {
        card: {
          type: 'card_json',
          data: JSON.stringify(cardJson),
        },
        sequence,
        uuid: randomUUID(),
      },
    });
    if (!resp.ok) {
      throw new Error(`CardKit full update failed: ${resp.status} ${JSON.stringify(resp.data)}`);
    }
  }

  /** 直接回复一张 Card JSON 2.0 卡片（无需 CardKit 权限）；默认支持话题回复并自动降级 230071。 */
  async replyCard(replyToMessageId, cardJson, { chatId, replyInThread } = {}) {
    const useThread = this.shouldReplyInThread(chatId, replyInThread);
    const content = JSON.stringify(cardJson);
    let resp = await this._request(`/open-apis/im/v1/messages/${replyToMessageId}/reply`, {
      method: 'POST',
      body: {
        msg_type: 'interactive',
        content,
        ...(useThread ? { reply_in_thread: true } : {}),
      },
    });
    if (!resp.ok && useThread && isThreadReplyUnsupportedError(resp.data)) {
      this.markThreadUnsupported(chatId);
      resp = await this._request(`/open-apis/im/v1/messages/${replyToMessageId}/reply`, {
        method: 'POST',
        body: { msg_type: 'interactive', content },
      });
    }
    if (!resp.ok) {
      throw new Error(`Reply card failed: ${resp.status} ${JSON.stringify(resp.data)}`);
    }
    return resp.data?.data?.message_id || null;
  }

  /** 原地更新已发出的互动卡片（遵循 SDK 定义：PATCH body 仅含 { content: string }）。 */
  async patchCardMessage(messageId, cardJson) {
    const resp = await this._request(`/open-apis/im/v1/messages/${messageId}`, {
      method: 'PATCH',
      body: {
        content: JSON.stringify(cardJson),
      },
    });
    if (!resp.ok) {
      throw new Error(`Patch card failed: ${resp.status} ${JSON.stringify(resp.data)}`);
    }
  }

  /**
   * 探测当前应用是否已开通 CardKit 权限（不向任何会话发送消息）。
   * 用于 doctor 自检清晰提示权限状态。
   */
  async probeCardKitCapability() {
    const card = buildCardJson({
      title: 'CardKit 能力探测',
      status: 'info',
      markdown: 'probe',
      streamingMode: true,
    });
    const created = await this.createCardKitEntity(card);
    if (created.ok) {
      // 立即关闭流式，避免探测实体滞留流式状态
      await this.patchCardKitSettings(created.cardId, { config: { streaming_mode: false } }, 1).catch(() => {});
      return { supported: true, cardId: created.cardId };
    }
    return {
      supported: false,
      permissionDenied: created.permissionDenied,
      detail: created.permissionDenied
        ? '缺少 cardkit:card:write 权限（将自动降级为 Card 2.0 PATCH 卡片模式，仍可正常使用）'
        : created.error,
    };
  }
}

/**
 * 单轮对话的流式卡片控制器。
 * 封装生命周期：start() → updateThinking/recordTool/updateText → finish() / fail() / abort()。
 * 内部通过串行链 + 节流保证并发 token 到达时不会出现乱序或超频。
 */
export class FeishuCardStream {
  constructor({
    client,
    replyToMessageId,
    chatId = '',
    replyInThread,
    title = 'Pi Agent',
    modelLabel = '',
    fallbackReply = null, // 兜底文本/post 回复函数 (messageId, text, replyOpts) => Promise
    cardkitThrottleMs = CARDKIT_THROTTLE_MS,
    patchThrottleMs = PATCH_THROTTLE_MS,
  }) {
    this.client = client;
    this.replyToMessageId = replyToMessageId;
    this.chatId = chatId;
    this.replyInThread = replyInThread;
    this.title = title;
    this.modelLabel = modelLabel;
    this.fallbackReply = fallbackReply;
    this.cardkitThrottleMs = cardkitThrottleMs;
    this.patchThrottleMs = patchThrottleMs;

    this.startedAt = Date.now();
    this.mode = null; // 'cardkit' | 'patch' | 'fallback'
    this.cardId = null;
    this.messageId = null;
    this.seq = 0;
    this.chain = Promise.resolve();
    this.closed = false;

    this.tools = [];
    this.activeTools = new Map();
    this.thinking = false;
    this.latestText = '';
    this.lastPushedBody = '';
    this.lastPushAt = 0;
    this.pendingTimer = null;
    this.initPromise = null;
  }

  _nextSeq() {
    this.seq += 1;
    return this.seq;
  }

  _buildRunningBody() {
    const parts = [];
    if (this.latestText.trim()) {
      // 在 CardKit 流式模式下，为了避免工具栏变化导致打字机频繁回退，正文开始后优先展示纯净正文
      if (this.mode === 'cardkit') {
        return truncateUtf8(this.latestText, CARD_BODY_CHUNK_BYTES, '\n\n……（继续生成中）');
      }
      parts.push(truncateUtf8(this.latestText, CARD_BODY_CHUNK_BYTES, '\n\n……（继续生成中）'));
      return parts.join('\n\n');
    }

    if (this.tools.length) {
      const recent = this.tools.slice(-6);
      parts.push(`🔧 **正在执行工具**（共 ${this.tools.length} 次）\n${formatToolTraceMarkdown(recent)}`);
    } else if (this.thinking) {
      parts.push('💭 正在思考分析…');
    } else {
      parts.push('⏳ 正在处理请求…');
    }
    return parts.join('\n\n');
  }

  _buildFooter(extraNote = '') {
    const elapsed = formatDuration(Date.now() - this.startedAt);
    const segments = [`耗时 ${elapsed}`];
    if (this.tools.length) segments.push(`工具 ${this.tools.length} 次`);
    if (this.modelLabel) segments.push(`模型 ${this.modelLabel}`);
    if (this.mode === 'cardkit') segments.push('流式卡片');
    else if (this.mode === 'patch') segments.push('互动卡片');
    if (extraNote) segments.push(extraNote);
    return segments.join(' · ');
  }

  /** 启动卡片：按配置在 CardKit → Card 2.0 PATCH → fallback 之间自动选择。 */
  async ensureStarted() {
    if (this.mode) return this.mode;
    if (this.initPromise) return this.initPromise;

    this.initPromise = (async () => {
      const preferred = this.client.effectiveMode();
      if (preferred === 'post') {
        this.mode = 'fallback';
        return this.mode;
      }

      const initialBody = this._buildRunningBody();

      if (preferred === 'cardkit') {
        const cardJson = buildCardJson({
          title: `${this.title} · 处理中`,
          status: 'running',
          markdown: initialBody,
          streamingMode: true,
        });
        const created = await this.client.createCardKitEntity(cardJson);
        if (created.ok) {
          try {
            this.messageId = await this.client.replyCardKit(this.replyToMessageId, created.cardId, {
              chatId: this.chatId,
              replyInThread: this.replyInThread,
            });
            this.cardId = created.cardId;
            this.mode = 'cardkit';
            this.lastPushedBody = initialBody;
            this.lastPushAt = Date.now();
            return this.mode;
          } catch (err) {
            this.client.onWarn(`[cardkit reply failed, falling back to patch] ${err.message}`);
            // 关闭未发出的流式实体，避免残留
            await this.client.patchCardKitSettings(created.cardId, { config: { streaming_mode: false } }, this._nextSeq()).catch(() => {});
          }
        } else if (created.permissionDenied && this.client.cardMode === 'auto') {
          this.client.cardkitDisabledReason = created.error;
          this.client.onWarn('[cardkit] 未开通 cardkit:card:write 权限，本进程自动降级为 Card 2.0 PATCH 卡片模式');
        } else {
          this.client.onWarn(`[cardkit create failed, falling back to patch] ${created.error}`);
        }
      }

      // 降级为 Card JSON 2.0 + PATCH 模式（无需 CardKit 权限）
      try {
        const cardJson = buildCardJson({
          title: `${this.title} · 处理中`,
          status: 'running',
          markdown: initialBody,
          tools: this.tools,
          toolsExpanded: false,
          footer: this._buildFooter(),
        });
        this.messageId = await this.client.replyCard(this.replyToMessageId, cardJson, {
          chatId: this.chatId,
          replyInThread: this.replyInThread,
        });
        this.mode = 'patch';
        this.lastPushedBody = initialBody;
        this.lastPushAt = Date.now();
        return this.mode;
      } catch (err) {
        this.client.onWarn(`[card reply failed, falling back to post/text] ${err.message}`);
        this.mode = 'fallback';
        return this.mode;
      }
    })();

    return this.initPromise;
  }

  _scheduleFlush() {
    if (this.closed) return;
    const throttleMs = this.mode === 'cardkit' ? this.cardkitThrottleMs : this.patchThrottleMs;
    const wait = Math.max(0, throttleMs - (Date.now() - this.lastPushAt));
    if (this.pendingTimer) return;
    this.pendingTimer = setTimeout(() => {
      this.pendingTimer = null;
      if (!this.closed) this._enqueueProgressPush();
    }, wait);
  }

  _enqueueProgressPush() {
    this.chain = this.chain.then(async () => {
      if (this.closed) return;
      const mode = await this.ensureStarted();
      if (this.closed || mode === 'fallback') return;

      const body = this._buildRunningBody();
      if (body === this.lastPushedBody && mode === 'cardkit') return;
      this.lastPushedBody = body;
      this.lastPushAt = Date.now();

      try {
        if (mode === 'cardkit' && this.cardId) {
          await this.client.streamCardKitContent(this.cardId, DEFAULT_ELEMENT_ID, body, this._nextSeq());
        } else if (mode === 'patch' && this.messageId) {
          const cardJson = buildCardJson({
            title: `${this.title} · 处理中`,
            status: 'running',
            markdown: body,
            tools: this.tools,
            toolsExpanded: false,
            footer: this._buildFooter(),
          });
          await this.client.patchCardMessage(this.messageId, cardJson);
        }
      } catch (err) {
        this.client.onWarn(`[stream progress update failed] ${err.message}`);
      }
    });
  }

  onThinking() {
    if (this.closed || this.thinking) return;
    this.thinking = true;
    this._scheduleFlush();
  }

  onToolStart({ toolCallId, name, detail = '' }) {
    if (this.closed) return;
    const entry = {
      id: toolCallId || `tool-${this.tools.length + 1}`,
      name: name || 'tool',
      detail,
      status: 'running',
      startedAt: Date.now(),
      durationMs: null,
    };
    this.tools.push(entry);
    this.activeTools.set(entry.id, entry);
    this._scheduleFlush();
  }

  onToolEnd({ toolCallId, name, isError = false }) {
    if (this.closed) return;
    let entry = toolCallId ? this.activeTools.get(toolCallId) : null;
    if (!entry) {
      entry = [...this.tools].reverse().find((t) => t.name === name && t.status === 'running');
    }
    if (entry) {
      entry.status = isError ? 'error' : 'done';
      entry.durationMs = Date.now() - entry.startedAt;
      this.activeTools.delete(entry.id);
    }
    this._scheduleFlush();
  }

  onTextDelta(fullText) {
    if (this.closed) return;
    this.latestText = String(fullText || '');
    this._scheduleFlush();
  }

  /**
   * 结束本轮并落定最终卡片（成功 / 失败 / 已中止）。
   * 若最终文本超过单张卡片上限，主卡展示第 1 段并附带续卡卡片。
   */
  async finalize({ status = 'done', text = '', extraFooter = '' } = {}) {
    if (this.closed) return;
    this.closed = true;
    if (this.pendingTimer) {
      clearTimeout(this.pendingTimer);
      this.pendingTimer = null;
    }

    // 清理未收到结束事件的工具项，避免最终卡片仍残留“进行中”状态
    for (const entry of this.activeTools.values()) {
      entry.status = status === 'error' ? 'error' : 'done';
      entry.durationMs = Date.now() - entry.startedAt;
    }
    this.activeTools.clear();

    // 等待排队中的中间更新完毕，再串行执行最终落定
    await this.chain;

    const finalText = String(text || this.latestText || '（无文本输出）').trim();
    const chunks = splitMarkdownChunks(finalText, CARD_BODY_CHUNK_BYTES);
    const statusLabel = (STATUS_META[status] || STATUS_META.done).label;
    const primaryTitle = chunks.length > 1
      ? `${this.title} · ${statusLabel} (1/${chunks.length})`
      : `${this.title} · ${statusLabel}`;
    const footer = this._buildFooter(extraFooter);

    const replyOpts = { chatId: this.chatId, replyInThread: this.replyInThread };
    const mode = await this.ensureStarted();
    if (mode === 'fallback') {
      if (this.fallbackReply) {
        const prefix = status === 'error' ? '❌ ' : status === 'aborted' ? '⏹️ ' : '✅ ';
        await this.fallbackReply(this.replyToMessageId, `${prefix}${finalText}`, replyOpts);
      }
      return;
    }

    const firstBody = chunks.length > 1
      ? `${chunks[0]}\n\n*（内容较长，续见下方第 2/${chunks.length} 张卡片）*`
      : chunks[0];

    const finalCard = buildCardJson({
      title: primaryTitle,
      status,
      markdown: firstBody,
      tools: this.tools,
      toolsExpanded: false,
      footer,
      streamingMode: false,
    });

    if (mode === 'cardkit' && this.cardId) {
      // 1. 先把最终首段内容刷入流式元素，确保即使后续全量替换失败也不丢正文
      await this.client
        .streamCardKitContent(this.cardId, DEFAULT_ELEMENT_ID, firstBody, this._nextSeq())
        .catch((err) => this.client.onWarn(`[cardkit final content flush failed] ${err.message}`));

      // 2. 显式关闭 streaming_mode，规避流式未关导致的 300309 全量更新冲突
      await this.client
        .patchCardKitSettings(
          this.cardId,
          { config: { streaming_mode: false, summary: finalCard.config.summary } },
          this._nextSeq(),
        )
        .catch((err) => this.client.onWarn(`[cardkit close streaming failed] ${err.message}`));

      // 3. 全量更新成带最终状态标题色、折叠工具面板与注脚的完整 Card 2.0
      await this.client
        .updateCardKitFull(this.cardId, finalCard, this._nextSeq())
        .catch((err) => this.client.onWarn(`[cardkit full update failed] ${err.message}`));
    } else if (mode === 'patch' && this.messageId) {
      try {
        await this.client.patchCardMessage(this.messageId, finalCard);
      } catch (err) {
        this.client.onWarn(`[card final patch failed, sending fresh card/fallback] ${err.message}`);
        try {
          await this.client.replyCard(this.replyToMessageId, finalCard, replyOpts);
        } catch (err2) {
          if (this.fallbackReply) {
            await this.fallbackReply(this.replyToMessageId, finalText, replyOpts);
          } else {
            throw err2;
          }
        }
      }
    }

    // 多段续卡：以标准 Card JSON 2.0 卡片依次发出
    for (let i = 1; i < chunks.length; i++) {
      const partCard = buildCardJson({
        title: `${this.title} · 续 (${i + 1}/${chunks.length})`,
        status,
        markdown: chunks[i],
        footer: i === chunks.length - 1 ? footer : '',
        streamingMode: false,
      });
      try {
        await this.client.replyCard(this.replyToMessageId, partCard, replyOpts);
      } catch (err) {
        this.client.onWarn(`[continuation card failed, falling back] ${err.message}`);
        if (this.fallbackReply) await this.fallbackReply(this.replyToMessageId, chunks[i], replyOpts);
      }
    }
  }
}

/** 便捷发送单张静态 Card JSON 2.0 卡片（用于 Team 阶段、/status、/help 等），失败自动兜底。 */
export async function replyStaticCard(client, replyToMessageId, cardOptions, fallbackReply) {
  const replyOpts = { chatId: cardOptions.chatId || '', replyInThread: cardOptions.replyInThread };
  if (client.effectiveMode() === 'post') {
    if (fallbackReply) return fallbackReply(replyToMessageId, cardOptions.markdown || cardOptions.title, replyOpts);
    return null;
  }
  const chunks = splitMarkdownChunks(cardOptions.markdown || '', CARD_BODY_CHUNK_BYTES);
  let firstId = null;
  for (let i = 0; i < chunks.length; i++) {
    const title = chunks.length > 1
      ? `${cardOptions.title || 'Pi Agent'} (${i + 1}/${chunks.length})`
      : (cardOptions.title || 'Pi Agent');
    const card = buildCardJson({
      ...cardOptions,
      title,
      markdown: chunks[i],
      footer: i === chunks.length - 1 ? (cardOptions.footer || '') : '',
      tools: i === 0 ? (cardOptions.tools || []) : [],
    });
    try {
      const id = await client.replyCard(replyToMessageId, card, replyOpts);
      if (!firstId) firstId = id;
    } catch (err) {
      client.onWarn(`[static card failed, falling back] ${err.message}`);
      if (fallbackReply) {
        const id = await fallbackReply(replyToMessageId, chunks[i], replyOpts);
        if (!firstId) firstId = id;
      } else {
        throw err;
      }
    }
  }
  return firstId;
}
