/**
 * 飞书开放平台 HTTP 客户端。
 *
 * 覆盖能力：
 * 1. Tenant Access Token 缓存（提前 60s 刷新，严禁打印 appSecret 或 token）；
 * 2. 发消息 / 回复消息 / 话题回复（`reply_in_thread`，遇 `230071` 自动降级到个人专属话题群 `topicGroupChatId` 或普通回复）；
 * 3. CardKit v1 流式卡片实体创建、流式增量更新、关闭流式与全量定稿，以及 Card 2.0 PATCH 降级；
 * 4. `im:resource` 文件/图片上传与核验投递，及入站资源下载。
 *
 * 严格遵守 `delivery-contract.mjs` 投递边界语义：
 * - 拿不到 token、缺 chatId/replyToMessageId、本地文件校验失败或上传失败：抛 `DeliveryNotSentError`（`pending`，可安全重试）；
 * - 出站消息 HTTP 已发出但网络异常/超时/非 200/`code !== 0`/缺非空 `data.message_id`（除 `230071` 外）：抛 `DeliveryOutcomeUnknownError`（`unknown`，严禁重发）；
 * - 仅 HTTP 200 且 `code === 0` 且存在非空字符串 `data.message_id` 才视为已送达并返回真实 `messageId`。
 */
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename } from 'node:path';
import { DeliveryNotSentError, DeliveryOutcomeUnknownError } from '../delivery-contract.mjs';
import type { ArtifactEvidence } from '../delivery-protocol.ts';
import type { FeishuCardMode, FeishuThreadMode } from './feishu-config.ts';
import {
  detectMimeType,
  feishuFileType,
  isBlockedSensitivePath,
  isImageExtension,
  MAX_OUTBOUND_FILE_BYTES,
  MAX_OUTBOUND_IMAGE_BYTES,
  sanitizeFileName,
} from './feishu-media.ts';
import {
  buildCardJson,
  buildPostPayload,
  POST_CHUNK_MAX,
  POST_CONTENT_INVALID_RE,
  splitLongText,
  stripMarkdown,
  type FeishuCardDocument,
} from './feishu-render.ts';

const PERMISSION_DENIED_CODES = new Set([99991672, 99991668, 99991663, 99991403]);
const THREAD_UNSUPPORTED_CODES = new Set([230071]);
const DEFAULT_HTTP_TIMEOUT_MS = 30_000;

export function isThreadReplyUnsupportedError(body: unknown): boolean {
  if (!body || typeof body !== 'object') return false;
  const rec = body as Record<string, unknown>;
  const code = Number(rec.code);
  if (THREAD_UNSUPPORTED_CODES.has(code)) return true;
  const msg = String(rec.msg ?? '').toLowerCase();
  return msg.includes('not support reply in thread') || msg.includes('reply_in_thread');
}

export function isFeishuPermissionError(status: number, body: unknown): boolean {
  if (status === 403) return true;
  if (!body || typeof body !== 'object') return false;
  const rec = body as Record<string, unknown>;
  const code = Number(rec.code);
  if (PERMISSION_DENIED_CODES.has(code)) return true;
  const msg = String(rec.msg ?? '').toLowerCase();
  return msg.includes('permission') || msg.includes('scope') || msg.includes('cardkit:card:write');
}

export interface FeishuClientOptions {
  readonly appId: string;
  readonly appSecret: string;
  readonly openBaseUrl?: string;
  readonly cardMode?: FeishuCardMode;
  readonly threadMode?: FeishuThreadMode;
  readonly topicGroupChatId?: string;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
  readonly timeoutMs?: number;
  readonly onWarn?: (message: string) => void;
}

export interface FeishuDeliveryTarget {
  readonly chatId?: string;
  readonly rootMessageId?: string;
  readonly threadId?: string;
}

export interface FeishuMessageReceipt {
  readonly messageId: string;
  readonly chatId?: string;
  readonly threadId?: string;
  readonly rootId?: string;
  readonly fallbackUsed?: 'topic-group' | 'reply';
}

export interface CardKitCreateResult {
  readonly ok: boolean;
  readonly cardId?: string;
  readonly permissionDenied?: boolean;
  readonly status?: number;
  readonly error?: string;
}

export class FeishuClient {
  readonly openBaseUrl: string;
  readonly cardMode: FeishuCardMode;
  readonly threadMode: FeishuThreadMode;
  readonly topicGroupChatId: string;
  readonly #appId: string;
  readonly #appSecret: string;
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  readonly #timeoutMs: number;
  readonly onWarn: (message: string) => void;

  #tokenCache: { value: string; expiresAt: number } = { value: '', expiresAt: 0 };
  #cardkitDisabledReason: string | null = null;
  readonly threadUnsupportedChats = new Set<string>();

  constructor(options: FeishuClientOptions) {
    this.#appId = options.appId.trim();
    this.#appSecret = options.appSecret.trim();
    this.openBaseUrl = String(options.openBaseUrl || 'https://open.feishu.cn').replace(/\/+$/u, '');
    this.cardMode = options.cardMode ?? 'auto';
    this.threadMode = options.threadMode ?? 'auto';
    this.topicGroupChatId = (options.topicGroupChatId ?? '').trim();
    this.#fetch = options.fetchImpl ?? globalThis.fetch;
    this.#now = options.now ?? (() => Date.now());
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
    this.onWarn = options.onWarn ?? (() => {});
  }

  get configured(): boolean {
    return Boolean(this.#appId && this.#appSecret);
  }

  get cardkitDisabledReason(): string | null {
    return this.#cardkitDisabledReason;
  }

  set cardkitDisabledReason(reason: string | null) {
    this.#cardkitDisabledReason = reason;
  }

  effectiveCardMode(): 'cardkit' | 'patch' | 'post' {
    if (this.cardMode === 'post') return 'post';
    if (this.cardMode === 'patch') return 'patch';
    if (this.cardMode === 'cardkit') return 'cardkit';
    return this.#cardkitDisabledReason ? 'patch' : 'cardkit';
  }

  shouldReplyInThread(chatId?: string, override?: boolean): boolean {
    if (override === false || this.threadMode === 'reply') return false;
    if (chatId && this.threadUnsupportedChats.has(chatId)) return false;
    return true;
  }

  markThreadUnsupported(chatId?: string): void {
    if (chatId && !this.threadUnsupportedChats.has(chatId)) {
      this.threadUnsupportedChats.add(chatId);
      this.onWarn(
        this.topicGroupChatId && this.topicGroupChatId !== chatId
          ? `[feishu] 会话不支持话题回复 (230071)，已降级到个人专属话题群`
          : `[feishu] 会话不支持话题回复 (230071)，已降级为普通引用回复`,
      );
    }
  }

  /** 清空缓存 token（用于测试或凭据轮换）。 */
  invalidateToken(): void {
    this.#tokenCache = { value: '', expiresAt: 0 };
  }

  /**
   * 获取飞书自建应用 tenant_access_token（缓存提前 60s 刷新）。
   * 拿不到 token 均证明尚未触发出站投递，统一抛 `DeliveryNotSentError`。
   */
  async getTenantAccessToken(fetchOverride?: typeof fetch): Promise<string> {
    if (this.#tokenCache.value && this.#now() < this.#tokenCache.expiresAt - 60_000) {
      return this.#tokenCache.value;
    }
    if (!this.configured) {
      throw new DeliveryNotSentError('飞书 appId 或 appSecret 未配置，无法获取 tenant_access_token', 'feishu_config');
    }
    const fetchFn = fetchOverride ?? this.#fetch;
    let res: Response;
    try {
      res = await fetchFn(`${this.openBaseUrl}/open-apis/auth/v3/tenant_access_token/internal`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ app_id: this.#appId, app_secret: this.#appSecret }),
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
    } catch (error) {
      throw new DeliveryNotSentError(
        `获取飞书 tenant_access_token 网络失败：${error instanceof Error ? error.message : String(error)}`,
        'feishu_token_network',
      );
    }
    let body: Record<string, unknown> = {};
    try {
      body = (await res.json()) as Record<string, unknown>;
    } catch {
      throw new DeliveryNotSentError(`获取飞书 tenant_access_token 响应不可解析（HTTP ${res.status}）`, 'feishu_token_parse');
    }
    const token = typeof body.tenant_access_token === 'string' && body.tenant_access_token.trim()
      ? body.tenant_access_token.trim()
      : (typeof body.app_access_token === 'string' ? body.app_access_token.trim() : '');
    if (!res.ok || Number(body.code ?? 0) !== 0 || !token) {
      throw new DeliveryNotSentError(
        `获取飞书 tenant_access_token 失败（HTTP ${res.status}，code=${String(body.code ?? 'unknown')}）`,
        'feishu_token_rejected',
      );
    }
    const ttlSeconds = Number(body.expire ?? body.expires_in ?? 7200);
    const safeTtl = Number.isFinite(ttlSeconds) && ttlSeconds > 120 ? ttlSeconds : 7200;
    this.#tokenCache = { value: token, expiresAt: this.#now() + safeTtl * 1000 };
    return token;
  }

  /**
   * 底层 JSON 请求（适用于 CardKit 实体管理等非“最终投递回执”接口）。
   */
  async #rawJsonRequest(
    path: string,
    options: { method?: string; body?: unknown; fetchOverride?: typeof fetch } = {},
  ): Promise<{ ok: boolean; status: number; data: Record<string, any> }> {
    const token = await this.getTenantAccessToken(options.fetchOverride);
    const fetchFn = options.fetchOverride ?? this.#fetch;
    const res = await fetchFn(`${this.openBaseUrl}${path}`, {
      method: options.method ?? 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json; charset=utf-8',
      },
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
      signal: AbortSignal.timeout(this.#timeoutMs),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, any>;
    return { ok: res.ok && Number(data.code ?? 0) === 0, status: res.status, data };
  }

  /**
   * 解析出站消息接口响应并严格套用 `delivery-contract.mjs` 语义：
   * 仅 HTTP 2xx 且 `code === 0` 且存在非空 `data.message_id` 返回成功，否则抛 `DeliveryOutcomeUnknownError`。
   */
  #parseVerifiedMessageResponse(
    res: Response,
    body: Record<string, any>,
    actionLabel: string,
    fallbackChatId?: string,
    fallbackUsed?: 'topic-group' | 'reply',
  ): FeishuMessageReceipt {
    const messageId = typeof body?.data?.message_id === 'string' ? body.data.message_id.trim() : '';
    if (res.ok && body?.code === 0 && messageId) {
      return {
        messageId,
        chatId: typeof body.data?.chat_id === 'string' ? body.data.chat_id : fallbackChatId,
        threadId: typeof body.data?.thread_id === 'string' && body.data.thread_id ? body.data.thread_id : undefined,
        rootId: typeof body.data?.root_id === 'string' && body.data.root_id ? body.data.root_id : undefined,
        ...(fallbackUsed ? { fallbackUsed } : {}),
      };
    }
    throw new DeliveryOutcomeUnknownError(
      `飞书${actionLabel}回执未知（HTTP ${res.status}，code=${String(body?.code ?? 'missing')}，缺少有效 message_id）；严禁自动重发`,
    );
  }

  /**
   * 主动向指定 `chat_id` 发送一条飞书消息。
   * 严格执行：缺 `chatId`/缺 token -> `DeliveryNotSentError`；HTTP 已发出但结果不可证实 -> `DeliveryOutcomeUnknownError`。
   */
  async sendMessage(
    chatId: string,
    msgType: 'text' | 'post' | 'interactive' | 'image' | 'file',
    content: string,
    fetchOverride?: typeof fetch,
  ): Promise<FeishuMessageReceipt> {
    const cleanChatId = String(chatId ?? '').trim();
    if (!cleanChatId) {
      throw new DeliveryNotSentError('飞书发消息缺少目标 chatId', 'target');
    }
    const token = await this.getTenantAccessToken(fetchOverride);
    const fetchFn = fetchOverride ?? this.#fetch;
    let res: Response;
    try {
      res = await fetchFn(`${this.openBaseUrl}/open-apis/im/v1/messages?receive_id_type=chat_id`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json; charset=utf-8',
        },
        body: JSON.stringify({
          receive_id: cleanChatId,
          msg_type: msgType,
          content,
        }),
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
    } catch (error) {
      throw new DeliveryOutcomeUnknownError(
        `飞书发消息请求异常/超时，结果未知（严禁自动重发）：${error instanceof Error ? error.message : String(error)}`,
      );
    }
    let body: Record<string, any>;
    try {
      body = (await res.json()) as Record<string, any>;
    } catch {
      throw new DeliveryOutcomeUnknownError(`飞书发消息响应不可解析（HTTP ${res.status}），结果未知（严禁自动重发）`);
    }
    return this.#parseVerifiedMessageResponse(res, body, '发消息', cleanChatId);
  }

  /**
   * 回复指定飞书消息；默认尝试 `reply_in_thread: true`。
   * 若飞书明确返回错误码 `230071`（当前会话不支持话题回复），则记录不支持并自动降级：
   * - 若已配置个人专属话题群 `topicGroupChatId`（且不同于原会话、且 `threadMode !== 'reply'`），改发到 `topicGroupChatId`；
   * - 否则退回对原消息的普通引用回复（不带 `reply_in_thread`）。
   */
  async replyMessage(
    replyToMessageId: string,
    msgType: 'text' | 'post' | 'interactive' | 'image' | 'file',
    content: string,
    options: {
      readonly chatId?: string;
      readonly replyInThread?: boolean;
      readonly fetchOverride?: typeof fetch;
    } = {},
  ): Promise<FeishuMessageReceipt> {
    const cleanReplyId = String(replyToMessageId ?? '').trim();
    if (!cleanReplyId) {
      throw new DeliveryNotSentError('飞书回复缺少目标 replyToMessageId', 'target');
    }
    const token = await this.getTenantAccessToken(options.fetchOverride);
    const fetchFn = options.fetchOverride ?? this.#fetch;
    const useThread = this.shouldReplyInThread(options.chatId, options.replyInThread);

    const fireReply = async (inThread: boolean): Promise<{ res: Response; body: Record<string, any> }> => {
      let res: Response;
      try {
        res = await fetchFn(`${this.openBaseUrl}/open-apis/im/v1/messages/${encodeURIComponent(cleanReplyId)}/reply`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json; charset=utf-8',
          },
          body: JSON.stringify({
            msg_type: msgType,
            content,
            ...(inThread ? { reply_in_thread: true } : {}),
          }),
          signal: AbortSignal.timeout(this.#timeoutMs),
        });
      } catch (error) {
        throw new DeliveryOutcomeUnknownError(
          `飞书回复请求异常/超时，结果未知（严禁自动重发）：${error instanceof Error ? error.message : String(error)}`,
        );
      }
      let body: Record<string, any>;
      try {
        body = (await res.json()) as Record<string, any>;
      } catch {
        throw new DeliveryOutcomeUnknownError(`飞书回复响应不可解析（HTTP ${res.status}），结果未知（严禁自动重发）`);
      }
      return { res, body };
    };

    const first = await fireReply(useThread);
    if (useThread && (!first.res.ok || first.body?.code !== 0) && isThreadReplyUnsupportedError(first.body)) {
      this.markThreadUnsupported(options.chatId);
      if (this.topicGroupChatId && this.topicGroupChatId !== options.chatId && this.threadMode !== 'reply') {
        const receipt = await this.sendMessage(this.topicGroupChatId, msgType, content, options.fetchOverride);
        return { ...receipt, fallbackUsed: 'topic-group' };
      }
      const second = await fireReply(false);
      return this.#parseVerifiedMessageResponse(second.res, second.body, '普通引用回复', options.chatId, 'reply');
    }

    return this.#parseVerifiedMessageResponse(first.res, first.body, '回复消息', options.chatId);
  }

  /** 按给定目标自动选择话题回复或会话直发。 */
  async deliverMessageToTarget(
    target: FeishuDeliveryTarget,
    msgType: 'text' | 'post' | 'interactive' | 'image' | 'file',
    content: string,
    options: { readonly replyInThread?: boolean; readonly fetchOverride?: typeof fetch } = {},
  ): Promise<FeishuMessageReceipt> {
    const rootId = target.rootMessageId?.trim();
    const chatId = target.chatId?.trim() || this.topicGroupChatId;
    if (rootId) {
      if (chatId && this.threadUnsupportedChats.has(chatId) && this.topicGroupChatId && this.topicGroupChatId !== chatId && this.threadMode !== 'reply') {
        const receipt = await this.sendMessage(this.topicGroupChatId, msgType, content, options.fetchOverride);
        return { ...receipt, fallbackUsed: 'topic-group' };
      }
      return this.replyMessage(rootId, msgType, content, {
        chatId,
        replyInThread: options.replyInThread,
        fetchOverride: options.fetchOverride,
      });
    }
    if (chatId) {
      return this.sendMessage(chatId, msgType, content, options.fetchOverride);
    }
    throw new DeliveryNotSentError('飞书投递缺少目标 chatId 或 rootMessageId', 'target');
  }

  /** 发送 Card JSON 2.0 静态卡片（严格返回真实 message_id）。 */
  async sendCard(
    target: FeishuDeliveryTarget,
    cardJson: FeishuCardDocument,
    options: { readonly replyInThread?: boolean; readonly fetchOverride?: typeof fetch } = {},
  ): Promise<FeishuMessageReceipt> {
    return this.deliverMessageToTarget(target, 'interactive', JSON.stringify(cardJson), options);
  }

  /** 发送长文本（优先 post Markdown，不适用时纯文本），返回首条消息的真实回执。 */
  async sendTextOrPost(
    target: FeishuDeliveryTarget,
    text: string,
    options: { readonly replyInThread?: boolean; readonly fetchOverride?: typeof fetch } = {},
  ): Promise<FeishuMessageReceipt> {
    const chunks = splitLongText(String(text || '').trim() || ' ', POST_CHUNK_MAX);
    let firstReceipt: FeishuMessageReceipt | undefined;
    for (const chunk of chunks) {
      const postPayload = buildPostPayload(chunk);
      let receipt: FeishuMessageReceipt;
      if (postPayload) {
        try {
          receipt = await this.deliverMessageToTarget(target, 'post', postPayload, options);
        } catch (error) {
          // 仅在 post 格式被明确拒绝时降级纯文本，其余 unknown 错误直接上抛绝不盲重发
          if (error instanceof Error && POST_CONTENT_INVALID_RE.test(error.message)) {
            receipt = await this.deliverMessageToTarget(
              target,
              'text',
              JSON.stringify({ text: stripMarkdown(chunk) }),
              options,
            );
          } else {
            throw error;
          }
        }
      } else {
        receipt = await this.deliverMessageToTarget(
          target,
          'text',
          JSON.stringify({ text: stripMarkdown(chunk) }),
          options,
        );
      }
      if (!firstReceipt) firstReceipt = receipt;
    }
    return firstReceipt!;
  }

  /** 原地更新已发出的互动卡片（Card 2.0 PATCH 模式）。 */
  async patchCardMessage(messageId: string, cardJson: FeishuCardDocument, fetchOverride?: typeof fetch): Promise<void> {
    const resp = await this.#rawJsonRequest(`/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`, {
      method: 'PATCH',
      body: { content: JSON.stringify(cardJson) },
      fetchOverride,
    });
    if (!resp.ok) {
      throw new Error(`Patch card failed: ${resp.status} ${JSON.stringify(resp.data)}`);
    }
  }

  /** 创建 CardKit v1 卡片实体；缺权限时标记 `permissionDenied: true` 便于降级 PATCH。 */
  async createCardKitEntity(cardJson: FeishuCardDocument, fetchOverride?: typeof fetch): Promise<CardKitCreateResult> {
    try {
      const resp = await this.#rawJsonRequest('/open-apis/cardkit/v1/cards', {
        method: 'POST',
        body: { type: 'card_json', data: JSON.stringify(cardJson) },
        fetchOverride,
      });
      if (resp.ok && typeof resp.data?.data?.card_id === 'string' && resp.data.data.card_id) {
        return { ok: true, cardId: resp.data.data.card_id };
      }
      return {
        ok: false,
        permissionDenied: isFeishuPermissionError(resp.status, resp.data),
        status: resp.status,
        error: `CardKit create failed: ${resp.status} code=${String(resp.data?.code ?? 'unknown')}`,
      };
    } catch (error) {
      return {
        ok: false,
        permissionDenied: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /** 将 CardKit 卡片实体作为回复/直发消息投递到目标会话或话题。 */
  async deliverCardKit(
    target: FeishuDeliveryTarget,
    cardId: string,
    options: { readonly replyInThread?: boolean; readonly fetchOverride?: typeof fetch } = {},
  ): Promise<FeishuMessageReceipt> {
    const content = JSON.stringify({ type: 'card', data: { card_id: cardId } });
    return this.deliverMessageToTarget(target, 'interactive', content, options);
  }

  /** CardKit v1 流式更新指定 Markdown 组件内容（需严格单调递增 sequence）。 */
  async streamCardKitContent(
    cardId: string,
    elementId: string,
    content: string,
    sequence: number,
    fetchOverride?: typeof fetch,
  ): Promise<void> {
    const resp = await this.#rawJsonRequest(
      `/open-apis/cardkit/v1/cards/${encodeURIComponent(cardId)}/elements/${encodeURIComponent(elementId)}/content`,
      {
        method: 'PUT',
        body: { content: String(content || ' '), sequence, uuid: randomUUID() },
        fetchOverride,
      },
    );
    if (!resp.ok) {
      throw new Error(`CardKit stream content failed: ${resp.status} code=${String(resp.data?.code ?? 'unknown')}`);
    }
  }

  /** CardKit v1 更新卡片设置（用于显式关闭 `streaming_mode` 避免全量替换 300309 冲突）。 */
  async patchCardKitSettings(
    cardId: string,
    settingsObj: Record<string, unknown>,
    sequence: number,
    fetchOverride?: typeof fetch,
  ): Promise<void> {
    const resp = await this.#rawJsonRequest(`/open-apis/cardkit/v1/cards/${encodeURIComponent(cardId)}/settings`, {
      method: 'PATCH',
      body: { settings: JSON.stringify(settingsObj), sequence, uuid: randomUUID() },
      fetchOverride,
    });
    if (!resp.ok) {
      throw new Error(`CardKit patch settings failed: ${resp.status} code=${String(resp.data?.code ?? 'unknown')}`);
    }
  }

  /** CardKit v1 全量更新最终卡片（标题色、折叠工具摘要、注脚）。 */
  async updateCardKitFull(
    cardId: string,
    cardJson: FeishuCardDocument,
    sequence: number,
    fetchOverride?: typeof fetch,
  ): Promise<void> {
    const resp = await this.#rawJsonRequest(`/open-apis/cardkit/v1/cards/${encodeURIComponent(cardId)}`, {
      method: 'PUT',
      body: {
        card: { type: 'card_json', data: JSON.stringify(cardJson) },
        sequence,
        uuid: randomUUID(),
      },
      fetchOverride,
    });
    if (!resp.ok) {
      throw new Error(`CardKit full update failed: ${resp.status} code=${String(resp.data?.code ?? 'unknown')}`);
    }
  }

  /** 探测当前飞书应用是否开通 `cardkit:card:write`（不向任何会话发消息）。 */
  async probeCardKitCapability(fetchOverride?: typeof fetch): Promise<{ supported: boolean; permissionDenied?: boolean; detail?: string }> {
    const probeCard = buildCardJson({ title: 'CardKit 探测', status: 'info', markdown: 'probe', streamingMode: true });
    const created = await this.createCardKitEntity(probeCard, fetchOverride);
    if (created.ok && created.cardId) {
      await this.patchCardKitSettings(created.cardId, { config: { streaming_mode: false } }, 1, fetchOverride).catch(() => {});
      return { supported: true };
    }
    return {
      supported: false,
      permissionDenied: created.permissionDenied,
      detail: created.permissionDenied ? '缺少 cardkit:card:write 权限，将自动降级为 Card 2.0 PATCH 模式' : created.error,
    };
  }

  /** 上传图片至飞书 `im/v1/images`（未触达聊天，任何失败抛 `DeliveryNotSentError`）。 */
  async uploadImage(buffer: Buffer, fileName: string, mimeType: string, fetchOverride?: typeof fetch): Promise<string> {
    const token = await this.getTenantAccessToken(fetchOverride);
    const fetchFn = fetchOverride ?? this.#fetch;
    const form = new FormData();
    form.append('image_type', 'message');
    form.append('image', new Blob([new Uint8Array(buffer)], { type: mimeType || 'image/png' }), sanitizeFileName(fileName, 'image.png'));
    let res: Response;
    try {
      res = await fetchFn(`${this.openBaseUrl}/open-apis/im/v1/images`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: form,
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
    } catch (error) {
      throw new DeliveryNotSentError(`飞书上传图片网络失败：${error instanceof Error ? error.message : String(error)}`, 'feishu_upload');
    }
    const body = (await res.json().catch(() => ({}))) as Record<string, any>;
    const imageKey = typeof body?.data?.image_key === 'string' ? body.data.image_key.trim() : '';
    if (!res.ok || body?.code !== 0 || !imageKey) {
      const perm = isFeishuPermissionError(res.status, body);
      throw new DeliveryNotSentError(
        perm
          ? `飞书上传图片被拒（需开通 im:resource 权限，HTTP ${res.status}）`
          : `飞书上传图片失败（HTTP ${res.status}，code=${String(body?.code ?? 'unknown')}）`,
        perm ? 'feishu_permission' : 'feishu_upload',
      );
    }
    return imageKey;
  }

  /** 上传文件至飞书 `im/v1/files`（未触达聊天，任何失败抛 `DeliveryNotSentError`）。 */
  async uploadFile(buffer: Buffer, fileName: string, mimeType: string, fetchOverride?: typeof fetch): Promise<string> {
    const token = await this.getTenantAccessToken(fetchOverride);
    const fetchFn = fetchOverride ?? this.#fetch;
    const safeName = sanitizeFileName(fileName, 'file.bin');
    const form = new FormData();
    form.append('file_type', feishuFileType(safeName));
    form.append('file_name', safeName);
    form.append('file', new Blob([new Uint8Array(buffer)], { type: mimeType || 'application/octet-stream' }), safeName);
    let res: Response;
    try {
      res = await fetchFn(`${this.openBaseUrl}/open-apis/im/v1/files`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: form,
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
    } catch (error) {
      throw new DeliveryNotSentError(`飞书上传文件网络失败：${error instanceof Error ? error.message : String(error)}`, 'feishu_upload');
    }
    const body = (await res.json().catch(() => ({}))) as Record<string, any>;
    const fileKey = typeof body?.data?.file_key === 'string' ? body.data.file_key.trim() : '';
    if (!res.ok || body?.code !== 0 || !fileKey) {
      const perm = isFeishuPermissionError(res.status, body);
      throw new DeliveryNotSentError(
        perm
          ? `飞书上传文件被拒（需开通 im:resource 权限，HTTP ${res.status}）`
          : `飞书上传文件失败（HTTP ${res.status}，code=${String(body?.code ?? 'unknown')}）`,
        perm ? 'feishu_permission' : 'feishu_upload',
      );
    }
    return fileKey;
  }

  /**
   * 核验已验收产物后上传并投递到飞书目标会话/话题：
   * - 文件校验（敏感黑名单、存在性、非空、SHA-256、大小上限）与资源上传阶段失败抛 `DeliveryNotSentError`；
   * - 发送图片/文件消息阶段遵循严格 `delivery-contract.mjs` 回执边界。
   */
  async deliverVerifiedFile(
    target: FeishuDeliveryTarget,
    artifact: ArtifactEvidence,
    fetchOverride?: typeof fetch,
  ): Promise<FeishuMessageReceipt & { readonly fileName: string; readonly sha256: string; readonly fileSize: number; readonly msgType: 'image' | 'file' }> {
    if (!target.chatId?.trim() && !target.rootMessageId?.trim() && !this.topicGroupChatId) {
      throw new DeliveryNotSentError('飞书文件投递缺少目标 chatId 或 rootMessageId', 'target');
    }
    if (isBlockedSensitivePath(artifact.path)) {
      throw new DeliveryNotSentError(`出于安全边界，禁止通过飞书发送敏感凭据文件：${basename(artifact.path)}`, 'sensitive_path');
    }
    if (!existsSync(artifact.path) || !statSync(artifact.path).isFile()) {
      throw new DeliveryNotSentError(`待投递文件不存在：${artifact.path}`, 'artifact_missing');
    }
    const data = readFileSync(artifact.path);
    const hash = createHash('sha256').update(data).digest('hex');
    if (!data.length || data.length !== artifact.size || hash !== artifact.sha256) {
      throw new DeliveryNotSentError('文件为空或与当前 Run 已验收产物哈希不一致，拒绝发送', 'artifact_mismatch');
    }
    const sendAsImage = isImageExtension(artifact.path);
    const limit = sendAsImage ? MAX_OUTBOUND_IMAGE_BYTES : MAX_OUTBOUND_FILE_BYTES;
    if (data.length > limit) {
      throw new DeliveryNotSentError(`文件体积超过飞书上限（${Math.round(limit / 1024 / 1024)} MB）`, 'file_too_large');
    }
    const fileName = basename(artifact.path);
    const mimeType = detectMimeType(data, '', fileName);

    let msgType: 'image' | 'file';
    let content: string;
    if (sendAsImage) {
      const imageKey = await this.uploadImage(data, fileName, mimeType, fetchOverride);
      msgType = 'image';
      content = JSON.stringify({ image_key: imageKey });
    } else {
      const fileKey = await this.uploadFile(data, fileName, mimeType, fetchOverride);
      msgType = 'file';
      content = JSON.stringify({ file_key: fileKey });
    }

    const receipt = await this.deliverMessageToTarget(target, msgType, content, { fetchOverride });
    return {
      ...receipt,
      fileName,
      sha256: hash,
      fileSize: data.length,
      msgType,
    };
  }

  /** 下载入站消息中的图片或文件资源。 */
  async downloadMessageResource(params: {
    readonly messageId: string;
    readonly fileKey: string;
    readonly type: 'image' | 'file';
    readonly maxBytes: number;
    readonly fetchOverride?: typeof fetch;
  }): Promise<{ buffer: Buffer; contentType: string }> {
    const token = await this.getTenantAccessToken(params.fetchOverride);
    const fetchFn = params.fetchOverride ?? this.#fetch;
    const url = `${this.openBaseUrl}/open-apis/im/v1/messages/${encodeURIComponent(params.messageId)}/resources/${encodeURIComponent(params.fileKey)}?type=${encodeURIComponent(params.type)}`;
    const res = await fetchFn(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(this.#timeoutMs),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      const perm = isFeishuPermissionError(res.status, body);
      throw new Error(
        perm
          ? `下载飞书附件被拒（可能缺少 im:resource 权限，HTTP ${res.status}）`
          : `下载飞书附件失败（HTTP ${res.status}）`,
      );
    }
    const contentLength = Number(res.headers?.get?.('content-length') ?? 0);
    if (contentLength > params.maxBytes) {
      throw new Error(`附件体积超过允许上限（${Math.round(params.maxBytes / 1024 / 1024)} MB）`);
    }
    const buffer = Buffer.from(await res.arrayBuffer());
    if (buffer.length > params.maxBytes) {
      throw new Error(`附件体积超过允许上限（${Math.round(params.maxBytes / 1024 / 1024)} MB）`);
    }
    return { buffer, contentType: res.headers?.get?.('content-type') ?? '' };
  }

  /** 给入站消息挂上 TYPING 表情反馈（非关键路径，失败静默忽略）。 */
  async addTypingReaction(messageId: string): Promise<void> {
    try {
      await this.#rawJsonRequest(`/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reactions`, {
        method: 'POST',
        body: { reaction_type: { emoji_type: 'TYPING' } },
      });
    } catch { /* 表情反馈失败不影响主流程 */ }
  }

  /** 清理入站消息上的 TYPING 表情反馈（非关键路径，失败静默忽略）。 */
  async removeTypingReaction(messageId: string): Promise<void> {
    try {
      const resp = await this.#rawJsonRequest(
        `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reactions?page_size=50`,
        { method: 'GET' },
      );
      const items = Array.isArray(resp.data?.data?.items) ? resp.data.data.items : [];
      for (const item of items) {
        if (item?.reaction_type?.emoji_type === 'TYPING' && item?.reaction_id) {
          await this.#rawJsonRequest(
            `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reactions/${encodeURIComponent(String(item.reaction_id))}`,
            { method: 'DELETE' },
          );
        }
      }
    } catch { /* ignore */ }
  }
}
