/**
 * 主 Pi 飞书 CardKit 流式卡片节流更新器。
 *
 * 职责：
 * - 为每次飞书发起的主 Pi 对话回合维护一张卡片生命周期：start -> thinking / tool / textDelta -> finalize；
 * - 优先使用 CardKit v1 流式卡片（280ms 节流 + 单调 sequence 串行链），无权限时自动降级为 Card 2.0 PATCH（750ms 节流）或 post/纯文本；
 * - 流式正文优先展示主 Pi 输出，将工具调用与思考轨迹收拢为折叠摘要，不刷屏后台 Worker 执行噪音。
 */
import type { FeishuClient, FeishuDeliveryTarget } from './feishu-client.ts';
import {
  buildCardJson,
  buildMainStreamingCard,
  CARD_BODY_CHUNK_BYTES,
  DEFAULT_STREAM_ELEMENT_ID,
  formatDuration,
  formatToolTraceMarkdown,
  splitMarkdownChunks,
  truncateUtf8,
  type FeishuCardButtonSpec,
  type FeishuCardStatus,
  type FeishuToolTraceEntry,
} from './feishu-render.ts';

const CARDKIT_THROTTLE_MS = 280;
const PATCH_THROTTLE_MS = 750;

export interface FeishuCardStreamOptions {
  readonly client: FeishuClient;
  readonly target: FeishuDeliveryTarget;
  readonly replyInThread?: boolean;
  readonly title?: string;
  readonly modelLabel?: string;
  readonly cardkitThrottleMs?: number;
  readonly patchThrottleMs?: number;
  readonly now?: () => number;
}

export class FeishuCardStream {
  readonly #client: FeishuClient;
  readonly #target: FeishuDeliveryTarget;
  readonly #replyInThread: boolean | undefined;
  readonly #title: string;
  readonly #modelLabel: string;
  readonly #cardkitThrottleMs: number;
  readonly #patchThrottleMs: number;
  readonly #now: () => number;
  readonly #startedAt: number;

  #mode: 'cardkit' | 'patch' | 'fallback' | null = null;
  #cardId: string | null = null;
  #messageId: string | null = null;
  #seq = 0;
  #chain: Promise<void> = Promise.resolve();
  #closed = false;
  #initPromise: Promise<'cardkit' | 'patch' | 'fallback'> | null = null;

  readonly #tools: FeishuToolTraceEntry[] = [];
  readonly #activeTools = new Map<string, FeishuToolTraceEntry>();
  #thinking = false;
  #latestText = '';
  #lastPushedBody = '';
  #lastPushAt = 0;
  #pendingTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: FeishuCardStreamOptions) {
    this.#client = options.client;
    this.#target = options.target;
    this.#replyInThread = options.replyInThread;
    this.#title = options.title ?? 'Pi 工作台';
    this.#modelLabel = options.modelLabel ?? '';
    this.#cardkitThrottleMs = options.cardkitThrottleMs ?? CARDKIT_THROTTLE_MS;
    this.#patchThrottleMs = options.patchThrottleMs ?? PATCH_THROTTLE_MS;
    this.#now = options.now ?? (() => Date.now());
    this.#startedAt = this.#now();
  }

  get messageId(): string | null {
    return this.#messageId;
  }

  get cardId(): string | null {
    return this.#cardId;
  }

  get mode(): 'cardkit' | 'patch' | 'fallback' | null {
    return this.#mode;
  }

  #nextSeq(): number {
    this.#seq += 1;
    return this.#seq;
  }

  #buildRunningBody(): string {
    if (this.#latestText.trim()) {
      return truncateUtf8(this.#latestText, CARD_BODY_CHUNK_BYTES, '\n\n……（继续生成中）');
    }
    if (this.#tools.length > 0) {
      const recent = this.#tools.slice(-6);
      return `🔧 **主 Pi 正在调用工具**（共 ${this.#tools.length} 次）\n${formatToolTraceMarkdown(recent)}`;
    }
    if (this.#thinking) {
      return '💭 正在思考分析…';
    }
    return '⏳ 正在处理请求…';
  }

  #buildFooter(extraNote = ''): string {
    const elapsed = formatDuration(this.#now() - this.#startedAt);
    const segments = [`耗时 ${elapsed}`];
    if (this.#tools.length > 0) segments.push(`工具 ${this.#tools.length} 次`);
    if (this.#modelLabel) segments.push(`模型 ${this.#modelLabel}`);
    if (this.#mode === 'cardkit') segments.push('流式卡片');
    else if (this.#mode === 'patch') segments.push('互动卡片');
    if (extraNote) segments.push(extraNote);
    return segments.join(' · ');
  }

  /** 启动卡片：按配置与权限自动选择 CardKit -> Card 2.0 PATCH -> post/纯文本兜底。 */
  async ensureStarted(): Promise<'cardkit' | 'patch' | 'fallback'> {
    if (this.#mode) return this.#mode;
    if (this.#initPromise) return this.#initPromise;

    this.#initPromise = (async () => {
      const preferred = this.#client.effectiveCardMode();
      if (preferred === 'post') {
        this.#mode = 'fallback';
        return this.#mode;
      }

      const initialBody = this.#buildRunningBody();

      if (preferred === 'cardkit') {
        const cardJson = buildMainStreamingCard({
          title: `${this.#title} · 处理中`,
          markdown: initialBody,
          streamingMode: true,
        });
        const created = await this.#client.createCardKitEntity(cardJson);
        if (created.ok && created.cardId) {
          try {
            const receipt = await this.#client.deliverCardKit(this.#target, created.cardId, {
              replyInThread: this.#replyInThread,
            });
            this.#messageId = receipt.messageId;
            this.#cardId = created.cardId;
            this.#mode = 'cardkit';
            this.#lastPushedBody = initialBody;
            this.#lastPushAt = this.#now();
            return this.#mode;
          } catch (error) {
            this.#client.onWarn(`[feishu-stream] CardKit 发送失败，降级 PATCH：${error instanceof Error ? error.message : String(error)}`);
            await this.#client.patchCardKitSettings(created.cardId, { config: { streaming_mode: false } }, this.#nextSeq()).catch(() => {});
          }
        } else if (created.permissionDenied && this.#client.cardMode === 'auto') {
          this.#client.cardkitDisabledReason = created.error ?? 'permission_denied';
          this.#client.onWarn('[feishu-stream] 未开通 cardkit:card:write，已自动降级为 Card 2.0 PATCH 模式');
        } else {
          this.#client.onWarn(`[feishu-stream] CardKit 创建失败，降级 PATCH：${created.error ?? 'unknown'}`);
        }
      }

      try {
        const cardJson = buildCardJson({
          title: `${this.#title} · 处理中`,
          status: 'running',
          markdown: initialBody,
          tools: this.#tools,
          toolsExpanded: false,
          footer: this.#buildFooter(),
        });
        const receipt = await this.#client.sendCard(this.#target, cardJson, {
          replyInThread: this.#replyInThread,
        });
        this.#messageId = receipt.messageId;
        this.#mode = 'patch';
        this.#lastPushedBody = initialBody;
        this.#lastPushAt = this.#now();
        return this.#mode;
      } catch (error) {
        this.#client.onWarn(`[feishu-stream] 卡片发送失败，降级纯文本：${error instanceof Error ? error.message : String(error)}`);
        this.#mode = 'fallback';
        return this.#mode;
      }
    })();

    return this.#initPromise;
  }

  #scheduleFlush(): void {
    if (this.#closed || this.#pendingTimer) return;
    const throttleMs = this.#mode === 'cardkit' ? this.#cardkitThrottleMs : this.#patchThrottleMs;
    const wait = Math.max(0, throttleMs - (this.#now() - this.#lastPushAt));
    this.#pendingTimer = setTimeout(() => {
      this.#pendingTimer = null;
      if (!this.#closed) this.#enqueueProgressPush();
    }, wait);
    this.#pendingTimer.unref?.();
  }

  #enqueueProgressPush(): void {
    this.#chain = this.#chain.then(async () => {
      if (this.#closed) return;
      const mode = await this.ensureStarted();
      if (this.#closed || mode === 'fallback') return;

      const body = this.#buildRunningBody();
      if (body === this.#lastPushedBody && mode === 'cardkit') return;
      this.#lastPushedBody = body;
      this.#lastPushAt = this.#now();

      try {
        if (mode === 'cardkit' && this.#cardId) {
          await this.#client.streamCardKitContent(this.#cardId, DEFAULT_STREAM_ELEMENT_ID, body, this.#nextSeq());
        } else if (mode === 'patch' && this.#messageId) {
          const cardJson = buildCardJson({
            title: `${this.#title} · 处理中`,
            status: 'running',
            markdown: body,
            tools: this.#tools,
            toolsExpanded: false,
            footer: this.#buildFooter(),
          });
          await this.#client.patchCardMessage(this.#messageId, cardJson);
        }
      } catch (error) {
        this.#client.onWarn(`[feishu-stream] 流式刷新失败：${error instanceof Error ? error.message : String(error)}`);
      }
    });
  }

  onThinking(): void {
    if (this.#closed || this.#thinking) return;
    this.#thinking = true;
    this.#scheduleFlush();
  }

  onToolStart(info: { readonly toolCallId?: string; readonly name: string; readonly detail?: string }): void {
    if (this.#closed) return;
    const entry: FeishuToolTraceEntry = {
      id: info.toolCallId || `tool-${this.#tools.length + 1}`,
      name: info.name || 'tool',
      detail: info.detail ?? '',
      status: 'running',
      startedAt: this.#now(),
      durationMs: null,
    };
    this.#tools.push(entry);
    this.#activeTools.set(entry.id, entry);
    this.#scheduleFlush();
  }

  onToolEnd(info: { readonly toolCallId?: string; readonly name: string; readonly isError?: boolean }): void {
    if (this.#closed) return;
    let entry = info.toolCallId ? this.#activeTools.get(info.toolCallId) : undefined;
    if (!entry) {
      entry = [...this.#tools].reverse().find((t) => t.name === info.name && t.status === 'running');
    }
    if (entry) {
      entry.status = info.isError ? 'error' : 'done';
      entry.durationMs = this.#now() - entry.startedAt;
      this.#activeTools.delete(entry.id);
    }
    this.#scheduleFlush();
  }

  /** 多工具回合开启新一轮助手消息时重置流式正文缓冲，防止旧过渡句混入终稿。 */
  resetAssistantText(): void {
    if (this.#closed) return;
    this.#latestText = '';
  }

  onTextDelta(fullText: string): void {
    if (this.#closed) return;
    this.#latestText = String(fullText || '');
    this.#scheduleFlush();
  }

  /** 结束流式卡片并落定最终状态；超长正文自动拆分为多张续卡。 */
  async finalize(options: {
    readonly status?: FeishuCardStatus;
    readonly text?: string;
    readonly extraFooter?: string;
    readonly buttons?: readonly FeishuCardButtonSpec[];
  } = {}): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#pendingTimer) {
      clearTimeout(this.#pendingTimer);
      this.#pendingTimer = null;
    }

    const status: FeishuCardStatus = options.status ?? 'done';
    for (const entry of this.#activeTools.values()) {
      entry.status = status === 'error' ? 'error' : 'done';
      entry.durationMs = this.#now() - entry.startedAt;
    }
    this.#activeTools.clear();

    await this.#chain;

    const finalText = String(options.text || this.#latestText || '（无文本输出）').trim();
    const chunks = splitMarkdownChunks(finalText, CARD_BODY_CHUNK_BYTES);
    const statusLabel = status === 'error' ? '处理失败' : status === 'aborted' ? '已中止' : '已完成';
    const primaryTitle = chunks.length > 1
      ? `${this.#title} · ${statusLabel} (1/${chunks.length})`
      : `${this.#title} · ${statusLabel}`;
    const footer = this.#buildFooter(options.extraFooter);

    const mode = await this.ensureStarted();
    if (mode === 'fallback') {
      const prefix = status === 'error' ? '❌ ' : status === 'aborted' ? '⏹️ ' : '';
      await this.#client.sendTextOrPost(this.#target, `${prefix}${finalText}`, {
        replyInThread: this.#replyInThread,
      });
      return;
    }

    const firstBody = chunks.length > 1
      ? `${chunks[0]}\n\n*（内容较长，续见下方第 2/${chunks.length} 张卡片）*`
      : chunks[0]!;

    const finalCard = buildCardJson({
      title: primaryTitle,
      status,
      markdown: firstBody,
      tools: this.#tools,
      toolsExpanded: false,
      buttons: chunks.length === 1 ? options.buttons : undefined,
      footer,
      streamingMode: false,
    });

    if (mode === 'cardkit' && this.#cardId) {
      // 1. 先刷最终正文，防止后续全量更新失败丢字
      await this.#client
        .streamCardKitContent(this.#cardId, DEFAULT_STREAM_ELEMENT_ID, firstBody, this.#nextSeq())
        .catch((err) => this.#client.onWarn(`[feishu-stream] 终稿刷写失败：${err instanceof Error ? err.message : String(err)}`));
      // 2. 显式关闭 streaming_mode，规避 300309 全量替换冲突
      await this.#client
        .patchCardKitSettings(this.#cardId, { config: { streaming_mode: false, summary: finalCard.config.summary } }, this.#nextSeq())
        .catch((err) => this.#client.onWarn(`[feishu-stream] 关闭流式模式失败：${err instanceof Error ? err.message : String(err)}`));
      // 3. 全量替换成带最终状态标题色、折叠工具摘要与注脚的 Card 2.0
      await this.#client
        .updateCardKitFull(this.#cardId, finalCard, this.#nextSeq())
        .catch((err) => this.#client.onWarn(`[feishu-stream] 全量定稿失败：${err instanceof Error ? err.message : String(err)}`));
    } else if (mode === 'patch' && this.#messageId) {
      try {
        await this.#client.patchCardMessage(this.#messageId, finalCard);
      } catch (err) {
        this.#client.onWarn(`[feishu-stream] PATCH 定稿失败，回退重发终稿卡：${err instanceof Error ? err.message : String(err)}`);
        await this.#client.sendCard(this.#target, finalCard, { replyInThread: this.#replyInThread });
      }
    }

    for (let i = 1; i < chunks.length; i += 1) {
      const partCard = buildCardJson({
        title: `${this.#title} · 续 (${i + 1}/${chunks.length})`,
        status,
        markdown: chunks[i]!,
        buttons: i === chunks.length - 1 ? options.buttons : undefined,
        footer: i === chunks.length - 1 ? footer : '',
        streamingMode: false,
      });
      await this.#client.sendCard(this.#target, partCard, { replyInThread: this.#replyInThread }).catch((err) => {
        this.#client.onWarn(`[feishu-stream] 续卡发送失败：${err instanceof Error ? err.message : String(err)}`);
      });
    }
  }
}
