/**
 * 飞书通道适配器（实现 `ChannelAdapter` 契约，供 `ChannelRouter` 路由调用）。
 *
 * 严格保持投递边界语义：
 * - 所有通知、验收卡、文件、页面链接投递均原路回到 `origin.target`（原任务话题 `rootMessageId` 或会话 `chatId`）；
 * - 严格遵守 `delivery-contract.mjs`：配置/目标/校验/上传失败抛 `DeliveryNotSentError`，出站结果不可证实抛 `DeliveryOutcomeUnknownError`，仅真实 `code === 0` + 非空 `data.message_id` 返回成功回执。
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { DeliveryNotSentError } from '../delivery-contract.mjs';
import type { ArtifactEvidence } from '../delivery-protocol.ts';
import type { PagePublication } from '../page-publication.ts';
import type { FeishuClient, FeishuDeliveryTarget } from './feishu-client.ts';
import { buildAcceptCard, buildInteractionCard, buildStatusCard, type FeishuCardStatus } from './feishu-render.ts';
import type {
  AcceptCardPayload,
  ChannelAdapter,
  ChannelDeliveryReceipt,
  ChannelOrigin,
  UserInteractionDeliveryOptions,
} from './feishu-types.ts';

export interface FeishuChannelAdapterOptions {
  readonly client: FeishuClient;
  /** 可选：读取最近活跃或默认飞书 chatId（用于无显式 target 的回退通知）。 */
  readonly defaultChatId?: () => string | undefined;
  /** 可选：检查飞书长连接是否在线（供 Relay 就绪判断）。 */
  readonly isConnected?: () => boolean;
}

function normalizeStringId(value: string | number | undefined): string | undefined {
  if (value === undefined || value === null) return undefined;
  const s = String(value).trim();
  return s || undefined;
}

export class FeishuChannelAdapter implements ChannelAdapter {
  readonly channel = 'feishu' as const;
  readonly #client: FeishuClient;
  readonly #defaultChatId: () => string | undefined;
  readonly #isConnected: () => boolean;

  constructor(options: FeishuChannelAdapterOptions) {
    this.#client = options.client;
    this.#defaultChatId = options.defaultChatId ?? (() => undefined);
    this.#isConnected = options.isConnected ?? (() => true);
  }

  isReady(): boolean {
    return this.#client.configured && this.#isConnected();
  }

  #resolveTarget(origin: ChannelOrigin): FeishuDeliveryTarget {
    const chatId = normalizeStringId(origin.target?.chatId)
      ?? normalizeStringId(this.#defaultChatId())
      ?? normalizeStringId(this.#client.topicGroupChatId);
    const rootMessageId = normalizeStringId(origin.target?.rootMessageId);
    const threadId = normalizeStringId(origin.target?.threadId);
    if (!chatId && !rootMessageId) {
      throw new DeliveryNotSentError('飞书投递缺少目标 chatId 或 rootMessageId', 'target');
    }
    return {
      ...(chatId ? { chatId } : {}),
      ...(rootMessageId ? { rootMessageId } : {}),
      ...(threadId ? { threadId } : {}),
    };
  }

  #formatTargetKey(target: FeishuDeliveryTarget, fallbackChatId?: string): string {
    const chat = target.chatId ?? fallbackChatId ?? 'unknown';
    return target.rootMessageId ? `feishu:${chat}#${target.rootMessageId}` : `feishu:${chat}`;
  }

  async notifyText(origin: ChannelOrigin, text: string): Promise<ChannelDeliveryReceipt> {
    const target = this.#resolveTarget(origin);
    const clean = String(text || '').trim();
    if (!clean) {
      throw new DeliveryNotSentError('飞书通知内容不能为空', 'empty_text');
    }

    if (this.#client.effectiveCardMode() === 'post') {
      const receipt = await this.#client.sendTextOrPost(target, clean);
      return {
        channel: 'feishu',
        messageId: receipt.messageId,
        targetKey: this.#formatTargetKey(target, receipt.chatId),
        target: JSON.stringify({ chatId: receipt.chatId ?? target.chatId, rootMessageId: target.rootMessageId }),
      };
    }

    let status: FeishuCardStatus = 'info';
    let title = '工作台通知';
    if (clean.startsWith('✅')) {
      status = 'done';
      title = '任务完成通知';
    } else if (clean.startsWith('⚠️') || clean.startsWith('⏸️') || clean.startsWith('🔔')) {
      status = 'warning';
      title = clean.startsWith('⏸️') ? 'Worker 等待确认' : '工作台提醒';
    } else if (clean.startsWith('❌')) {
      status = 'error';
      title = '异常通知';
    }

    const card = buildStatusCard({ title, status, markdown: clean });
    const receipt = await this.#client.sendCard(target, card);
    return {
      channel: 'feishu',
      messageId: receipt.messageId,
      targetKey: this.#formatTargetKey(target, receipt.chatId),
      target: JSON.stringify({ chatId: receipt.chatId ?? target.chatId, rootMessageId: target.rootMessageId }),
    };
  }

  async deliverAcceptCard(
    origin: ChannelOrigin,
    payload: AcceptCardPayload,
    fallbackText: string,
  ): Promise<ChannelDeliveryReceipt> {
    const target = this.#resolveTarget(origin);
    if (this.#client.effectiveCardMode() === 'post') {
      const receipt = await this.#client.sendTextOrPost(target, fallbackText);
      return {
        channel: 'feishu',
        messageId: receipt.messageId,
        targetKey: this.#formatTargetKey(target, receipt.chatId),
        target: JSON.stringify({ chatId: receipt.chatId ?? target.chatId, rootMessageId: target.rootMessageId }),
      };
    }

    const card = buildAcceptCard(payload);
    const receipt = await this.#client.sendCard(target, card);
    return {
      channel: 'feishu',
      messageId: receipt.messageId,
      targetKey: this.#formatTargetKey(target, receipt.chatId),
      target: JSON.stringify({ chatId: receipt.chatId ?? target.chatId, rootMessageId: target.rootMessageId }),
    };
  }

  async deliverFile(
    origin: ChannelOrigin,
    artifact: ArtifactEvidence,
    _caption: string,
    fetchFn?: typeof fetch,
  ): Promise<ChannelDeliveryReceipt & { readonly fileName: string; readonly sha256: string; readonly fileSize: number }> {
    const target = this.#resolveTarget(origin);
    const receipt = await this.#client.deliverVerifiedFile(target, artifact, fetchFn);
    return {
      channel: 'feishu',
      messageId: receipt.messageId,
      targetKey: this.#formatTargetKey(target, receipt.chatId),
      target: JSON.stringify({ chatId: receipt.chatId ?? target.chatId, rootMessageId: target.rootMessageId }),
      fileName: receipt.fileName,
      sha256: receipt.sha256,
      fileSize: receipt.fileSize,
    };
  }

  async deliverPage(
    origin: ChannelOrigin,
    publication: PagePublication,
    artifact: ArtifactEvidence,
    title: string,
    fetchFn?: typeof fetch,
  ): Promise<ChannelDeliveryReceipt & {
    readonly pageUrl: string;
    readonly publicationId: string;
    readonly verificationId: string;
    readonly fileName: string;
    readonly sha256: string;
    readonly fileSize: number;
  }> {
    const target = this.#resolveTarget(origin);
    let data: Buffer;
    try {
      data = readFileSync(artifact.path);
    } catch {
      throw new DeliveryNotSentError(`页面对应的本地产物不可读：${artifact.path}`, 'page_artifact');
    }
    const diskHash = createHash('sha256').update(data).digest('hex');
    if (
      publication.state !== 'verified' ||
      !publication.verification_id ||
      publication.sha256 !== artifact.sha256 ||
      publication.size !== data.length ||
      diskHash !== artifact.sha256
    ) {
      throw new DeliveryNotSentError('页面不对应当前已验收产物', 'page_artifact');
    }

    const fileName = basename(artifact.path);
    const card = buildAcceptCard({
      taskId: publication.goal_id,
      title,
      summary: '页面已发布并完成回读哈希核验。',
      checks: [`内容 SHA-256 核验一致（${artifact.sha256.slice(0, 12)}）`],
      linkUrl: publication.url,
      artifactName: fileName,
    });
    const receipt = await this.#client.sendCard(target, card, { fetchOverride: fetchFn });
    return {
      channel: 'feishu',
      messageId: receipt.messageId,
      targetKey: this.#formatTargetKey(target, receipt.chatId),
      target: JSON.stringify({ chatId: receipt.chatId ?? target.chatId, rootMessageId: target.rootMessageId }),
      pageUrl: publication.url,
      publicationId: publication.id,
      verificationId: publication.verification_id,
      fileName,
      sha256: artifact.sha256,
      fileSize: artifact.size,
    };
  }

  formatBlockedHint(_origin: ChannelOrigin, taskId: string): string {
    return `直接在本话题回复处理意见即可继续推进，或发送 /work 查看任务 ${taskId} 状态。`;
  }

  async sendUserInteraction(
    origin: ChannelOrigin,
    promptText: string,
    options?: UserInteractionDeliveryOptions,
  ): Promise<ChannelDeliveryReceipt> {
    const target = this.#resolveTarget(origin);
    const card = buildInteractionCard({
      kind: options?.kind ?? 'information',
      requestId: options?.requestId,
      promptText,
    });
    const receipt = await this.#client.sendCard(target, card);
    return {
      channel: 'feishu',
      messageId: receipt.messageId,
      targetKey: this.#formatTargetKey(target, receipt.chatId),
      target: JSON.stringify({ chatId: receipt.chatId ?? target.chatId, rootMessageId: target.rootMessageId }),
    };
  }
}
