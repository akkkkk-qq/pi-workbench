/**
 * 多渠道投递与交互路由器：将任务回源通知、验收卡片、文件/页面投递与用户交互请求
 * 按任务/回合的 `ChannelOrigin` 精准路由到对应通道适配器，避免渠道故障连坐与跨端串台。
 */
import { sendTelegramView } from '@llblab/pi-telegram/delivery';
import { DeliveryNotSentError } from './delivery-contract.mjs';
import type { ArtifactEvidence } from './delivery-protocol.ts';
import type { PagePublication } from './page-publication.ts';
import {
  currentRelayAuthority,
  getActiveTurnOrigin,
  type ChannelOrigin,
  type RelayChannelId,
} from './internal-control.ts';
import { sendVerifiedTelegramDocument, sendVerifiedTelegramPage } from './telegram-document-delivery.ts';

/** 物理投递成功后的最小回执；缺少真实平台 messageId 不得视为已送达。 */
export interface ChannelDeliveryReceipt {
  readonly channel: RelayChannelId;
  readonly messageId: string;
  readonly targetKey?: string;
  readonly target?: unknown;
  readonly pageUrl?: string;
  readonly publicationId?: string;
  readonly verificationId?: string;
  readonly fileName?: string;
  readonly sha256?: string;
  readonly fileSize?: number;
}

/** 验收通过后的结构化交付卡片载荷（不支持卡片的渠道回退到 fallbackText）。 */
export interface AcceptCardPayload {
  readonly taskId: string;
  readonly title: string;
  readonly summary: string;
  readonly checks: readonly string[];
  readonly worker?: string;
  readonly linkUrl?: string;
  readonly artifactName?: string;
  readonly threadHint?: string;
}

export interface UserInteractionDeliveryOptions {
  readonly kind?: 'information' | 'approval' | 'takeover' | 'message';
  readonly requestId?: string;
  readonly taskId?: string;
  readonly action?: string;
  readonly replyMarkup?: unknown;
  readonly buttons?: ReadonlyArray<{ readonly label: string; readonly action: string; readonly payload?: unknown }>;
  readonly metadata?: Record<string, unknown>;
  readonly [key: string]: unknown;
}

/** 单一渠道适配器契约；文件与页面投递必须严格区分 DeliveryNotSentError 与 DeliveryOutcomeUnknownError。 */
export interface ChannelAdapter {
  readonly channel: RelayChannelId;
  isReady(sessionId?: string): boolean;
  notifyText(origin: ChannelOrigin, text: string): Promise<ChannelDeliveryReceipt | undefined>;
  deliverAcceptCard?(
    origin: ChannelOrigin,
    payload: AcceptCardPayload,
    fallbackText: string,
  ): Promise<ChannelDeliveryReceipt | undefined>;
  deliverFile(
    origin: ChannelOrigin,
    artifact: ArtifactEvidence,
    caption: string,
    fetchFn?: typeof fetch,
  ): Promise<ChannelDeliveryReceipt>;
  deliverPage(
    origin: ChannelOrigin,
    publication: PagePublication,
    artifact: ArtifactEvidence,
    title: string,
    fetchFn?: typeof fetch,
  ): Promise<ChannelDeliveryReceipt>;
  formatBlockedHint(origin: ChannelOrigin, taskId: string): string;
  sendUserInteraction?(
    origin: ChannelOrigin,
    promptText: string,
    options?: UserInteractionDeliveryOptions,
  ): Promise<ChannelDeliveryReceipt | undefined>;
}

export interface ChannelRouterOptions {
  readonly defaultChannel?: RelayChannelId;
}

export class ChannelRouter {
  readonly #adapters = new Map<RelayChannelId, ChannelAdapter>();
  readonly #defaultChannel: RelayChannelId;

  constructor(options: ChannelRouterOptions = {}) {
    this.#defaultChannel = options.defaultChannel ?? 'telegram';
  }

  /** 注册渠道适配器；返回按引用比对的注销函数，防止旧会话清理误删新注册项。 */
  register(adapter: ChannelAdapter): () => void {
    this.#adapters.set(adapter.channel, adapter);
    return () => {
      if (this.#adapters.get(adapter.channel) === adapter) {
        this.#adapters.delete(adapter.channel);
      }
    };
  }

  get(channel: RelayChannelId): ChannelAdapter | undefined {
    return this.#adapters.get(channel);
  }

  has(channel: RelayChannelId): boolean {
    return this.#adapters.has(channel);
  }

  /**
   * 解析目标来源：显式传入 > 当前活跃回合来源（ACTIVE_TURN_ORIGIN_KEY / 外来回合票据） > 默认渠道。
   */
  resolveOrigin(explicitOrigin?: ChannelOrigin, sessionId?: string): ChannelOrigin {
    if (explicitOrigin?.channel) return explicitOrigin;
    const active = getActiveTurnOrigin(sessionId);
    if (active?.channel) return active;
    return { channel: this.#defaultChannel };
  }

  async notifyText(
    origin: ChannelOrigin | undefined,
    text: string,
    sessionId?: string,
  ): Promise<ChannelDeliveryReceipt | undefined> {
    const resolved = this.resolveOrigin(origin, sessionId);
    return this.#requireAdapter(resolved.channel).notifyText(resolved, text);
  }

  async deliverAcceptCard(
    origin: ChannelOrigin | undefined,
    payload: AcceptCardPayload,
    fallbackText: string,
    sessionId?: string,
  ): Promise<ChannelDeliveryReceipt | undefined> {
    const resolved = this.resolveOrigin(origin, sessionId);
    const adapter = this.#requireAdapter(resolved.channel);
    if (adapter.deliverAcceptCard) {
      return adapter.deliverAcceptCard(resolved, payload, fallbackText);
    }
    return adapter.notifyText(resolved, fallbackText);
  }

  async deliverFile(
    origin: ChannelOrigin | undefined,
    artifact: ArtifactEvidence,
    caption: string,
    fetchFn?: typeof fetch,
    sessionId?: string,
  ): Promise<ChannelDeliveryReceipt> {
    const resolved = this.resolveOrigin(origin, sessionId);
    return this.#requireAdapter(resolved.channel).deliverFile(resolved, artifact, caption, fetchFn);
  }

  async deliverPage(
    origin: ChannelOrigin | undefined,
    publication: PagePublication,
    artifact: ArtifactEvidence,
    title: string,
    fetchFn?: typeof fetch,
    sessionId?: string,
  ): Promise<ChannelDeliveryReceipt> {
    const resolved = this.resolveOrigin(origin, sessionId);
    return this.#requireAdapter(resolved.channel).deliverPage(resolved, publication, artifact, title, fetchFn);
  }

  formatBlockedHint(origin: ChannelOrigin | undefined, taskId: string, sessionId?: string): string {
    const resolved = this.resolveOrigin(origin, sessionId);
    const adapter = this.#adapters.get(resolved.channel);
    if (adapter) return adapter.formatBlockedHint(resolved, taskId);
    return resolved.channel === 'telegram'
      ? `可直接用 /reply ${taskId} <回复> 或 /keys ${taskId} enter`
      : `请直接回复本消息继续推进任务 ${taskId}`;
  }

  async sendUserInteraction(
    origin: ChannelOrigin | undefined,
    promptText: string,
    options?: UserInteractionDeliveryOptions,
    sessionId?: string,
  ): Promise<ChannelDeliveryReceipt | undefined> {
    const resolved = this.resolveOrigin(origin, sessionId);
    const adapter = this.#requireAdapter(resolved.channel);
    if (adapter.sendUserInteraction) {
      return adapter.sendUserInteraction(resolved, promptText, options);
    }
    return adapter.notifyText(resolved, promptText);
  }

  #requireAdapter(channel: RelayChannelId): ChannelAdapter {
    const adapter = this.#adapters.get(channel);
    if (!adapter) {
      throw new DeliveryNotSentError(`渠道 ${channel} 未注册可用适配器`, 'channel_unavailable');
    }
    return adapter;
  }
}

export interface TelegramChannelAdapterOptions {
  readonly agentDir: string;
  readonly sendView?: typeof sendTelegramView;
  readonly sendDocument?: typeof sendVerifiedTelegramDocument;
  readonly sendPage?: typeof sendVerifiedTelegramPage;
}

function telegramScope(origin: ChannelOrigin): Parameters<typeof sendTelegramView>[1] {
  const rawChat = origin.target?.chatId;
  const chatId = typeof rawChat === 'number' ? rawChat : typeof rawChat === 'string' && /^-?\d+$/.test(rawChat) ? Number(rawChat) : undefined;
  if (chatId !== undefined && Number.isSafeInteger(chatId)) {
    const rawThread = origin.target?.threadId;
    const threadId = typeof rawThread === 'number' ? rawThread : typeof rawThread === 'string' && /^\d+$/.test(rawThread) ? Number(rawThread) : undefined;
    return {
      scope: {
        kind: 'target',
        target: {
          chatId,
          ...(threadId !== undefined && Number.isSafeInteger(threadId) ? { threadId } : {}),
        },
      },
    };
  }
  return { scope: { kind: 'aggregate' } };
}

function telegramTargetKey(target: { chatId?: number; threadId?: number } | undefined): string | undefined {
  if (!target || !Number.isSafeInteger(target.chatId)) return undefined;
  return target.threadId !== undefined && Number.isSafeInteger(target.threadId)
    ? `${target.chatId}:${target.threadId}`
    : String(target.chatId);
}

/** 默认 Telegram 兼容适配器：复用既有 delivery-contract / telegram-document-delivery 语义。 */
export function createTelegramChannelAdapter(options: TelegramChannelAdapterOptions): ChannelAdapter {
  const sendView = options.sendView ?? sendTelegramView;
  const sendDocument = options.sendDocument ?? sendVerifiedTelegramDocument;
  const sendPage = options.sendPage ?? sendVerifiedTelegramPage;

  return {
    channel: 'telegram',
    isReady(sessionId?: string): boolean {
      const auth = currentRelayAuthority('telegram');
      return Boolean(auth && auth.pid === process.pid && (!sessionId || auth.sessionId === sessionId) && auth.idle);
    },
    async notifyText(origin, text): Promise<ChannelDeliveryReceipt | undefined> {
      const result = await sendView({ text, parseMode: 'plain' }, telegramScope(origin));
      if (!result.ok || !result.value.messageIds.length) return undefined;
      return {
        channel: 'telegram',
        messageId: String(result.value.messageIds[0]),
        targetKey: telegramTargetKey(result.value.target),
        target: result.value.target,
      };
    },
    async deliverFile(_origin, artifact, caption, fetchFn): Promise<ChannelDeliveryReceipt> {
      const receipt = await sendDocument(options.agentDir, artifact, caption, fetchFn);
      return {
        ...receipt,
        targetKey: receipt.target,
      };
    },
    async deliverPage(_origin, publication, artifact, title, fetchFn): Promise<ChannelDeliveryReceipt> {
      const receipt = await sendPage(options.agentDir, publication, artifact, title, fetchFn);
      return {
        ...receipt,
        channel: 'telegram',
        targetKey: receipt.target,
      };
    },
    formatBlockedHint(_origin, taskId): string {
      return `可直接用 /reply ${taskId} <回复> 或 /keys ${taskId} enter`;
    },
    async sendUserInteraction(origin, promptText, opts): Promise<ChannelDeliveryReceipt | undefined> {
      const view: Parameters<typeof sendTelegramView>[0] = {
        text: promptText,
        parseMode: 'plain',
        ...(opts?.replyMarkup !== undefined ? { replyMarkup: opts.replyMarkup as any } : {}),
      };
      const result = await sendView(view, telegramScope(origin));
      if (!result.ok || !result.value.messageIds.length) return undefined;
      return {
        channel: 'telegram',
        messageId: String(result.value.messageIds[0]),
        targetKey: telegramTargetKey(result.value.target),
        target: result.value.target,
      };
    },
  };
}
