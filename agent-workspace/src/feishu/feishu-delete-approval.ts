/**
 * 飞书交互式删除保护确认管理器（替代飞书回合的静态 fail-closed，接入 `delete-approval-bridge.ts`）。
 *
 * 安全不变量：
 * 1. 仅在能明确解析到当前飞书回合目标且卡片真实发成功时才进入等待；发卡失败、缺少目标或已 dispose 一律 fail-closed 返回 `{ handled: true, approved: false }`；
 * 2. 超时、AbortSignal 中断、进程卸载（dispose）或异常一律 fail-closed，并尽最大努力将原卡片 PATCH 为终态禁用按钮；
 * 3. 每个 `requestId` 严格单次消费，防止重复点击或迟到回调二次结算。
 */
import { randomUUID } from 'node:crypto';
import type { DeleteApprovalProviderAsk } from '../delete-approval-bridge.ts';
import { getActiveTurnOrigin, getForeignChannelPort } from '../internal-control.ts';
import type { FeishuClient, FeishuDeliveryTarget } from './feishu-client.ts';
import { buildDeleteApprovalCard } from './feishu-render.ts';
import type { FeishuCardActionContext, FeishuCardActionResponse } from './feishu-bridge.ts';
import type { FeishuCardActionPayload } from './feishu-types.ts';

export interface FeishuDeleteApprovalOptions {
  readonly client: FeishuClient;
  /** 超时毫秒数（超时一律 fail-closed 拒绝）。 */
  readonly timeoutMs?: number;
  /** 可选自定义目标解析器（默认读取 ForeignChannelPort 与 ACTIVE_TURN_ORIGIN_KEY）。 */
  readonly resolveTarget?: (sessionId: string) => FeishuDeliveryTarget | undefined;
  readonly onLog?: (message: string, error?: unknown) => void;
}

interface PendingDeleteApproval {
  readonly requestId: string;
  readonly requester: string;
  readonly command: string;
  readonly paths: readonly string[];
  readonly cwd: string;
  readonly messageId: string;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly cleanupAbort: () => void;
  readonly resolve: (result: { handled: boolean; approved: boolean }) => void;
  settled: boolean;
}

const DEFAULT_TIMEOUT_MS = 120_000;

function defaultResolveFeishuTarget(sessionId: string): FeishuDeliveryTarget | undefined {
  const foreign = getForeignChannelPort()?.active(sessionId);
  if (foreign?.channel === 'feishu' && foreign.target?.chatId) {
    return {
      chatId: foreign.target.chatId,
      ...(foreign.target.rootMessageId ? { rootMessageId: foreign.target.rootMessageId } : {}),
      ...(foreign.target.threadId ? { threadId: foreign.target.threadId } : {}),
    };
  }
  const active = getActiveTurnOrigin(sessionId);
  if (active?.channel === 'feishu' && active.target) {
    const chatId = active.target.chatId !== undefined ? String(active.target.chatId).trim() : '';
    const rootMessageId = active.target.rootMessageId?.trim();
    const threadId = active.target.threadId !== undefined ? String(active.target.threadId).trim() : '';
    if (chatId || rootMessageId) {
      return {
        ...(chatId ? { chatId } : {}),
        ...(rootMessageId ? { rootMessageId } : {}),
        ...(threadId ? { threadId } : {}),
      };
    }
  }
  return undefined;
}

export class FeishuDeleteApprovalManager {
  readonly #client: FeishuClient;
  readonly #timeoutMs: number;
  readonly #resolveTarget: (sessionId: string) => FeishuDeliveryTarget | undefined;
  readonly #onLog?: (message: string, error?: unknown) => void;
  readonly #pending = new Map<string, PendingDeleteApproval>();
  #disposed = false;

  constructor(options: FeishuDeleteApprovalOptions) {
    this.#client = options.client;
    this.#timeoutMs = Math.max(50, Math.floor(options.timeoutMs ?? DEFAULT_TIMEOUT_MS));
    this.#resolveTarget = options.resolveTarget ?? defaultResolveFeishuTarget;
    this.#onLog = options.onLog;
  }

  get pendingCount(): number {
    return this.#pending.size;
  }

  #log(message: string, error?: unknown): void {
    try { this.#onLog?.(message, error); } catch { /* ignore */ }
  }

  /** 向当前飞书话题发送删除确认卡片并限时等待用户点击按钮，所有异常路径均 fail-closed。 */
  async request(
    ask: DeleteApprovalProviderAsk & { readonly requester: string },
  ): Promise<{ handled: boolean; approved: boolean }> {
    if (this.#disposed || !this.#client.configured) {
      return { handled: true, approved: false };
    }
    if (ask.signal?.aborted) {
      return { handled: true, approved: false };
    }

    const target = this.#resolveTarget(ask.sessionId);
    if (!target || (!target.chatId && !target.rootMessageId)) {
      this.#log(`feishu-delete-approval: missing feishu target for session=${ask.sessionId}; defaulting fail-closed`);
      return { handled: true, approved: false };
    }

    const requestId = `del-${randomUUID().slice(0, 8)}`;
    const card = buildDeleteApprovalCard({
      requestId,
      requester: ask.requester,
      command: ask.command,
      paths: ask.paths,
      cwd: ask.cwd,
    });

    let receiptMessageId: string;
    try {
      const receipt = await this.#client.sendCard(target, card);
      receiptMessageId = receipt.messageId;
    } catch (error) {
      this.#log(`feishu-delete-approval: failed to send card for ${requestId}; defaulting fail-closed`, error);
      return { handled: true, approved: false };
    }

    return await new Promise<{ handled: boolean; approved: boolean }>((resolve) => {
      const finalizePassive = (status: 'timeout' | 'cancelled', note?: string): void => {
        const entry = this.#pending.get(requestId);
        if (!entry || entry.settled) return;
        entry.settled = true;
        this.#pending.delete(requestId);
        clearTimeout(entry.timer);
        entry.cleanupAbort();
        resolve({ handled: true, approved: false });

        const resolvedCard = buildDeleteApprovalCard({
          requestId: entry.requestId,
          requester: entry.requester,
          command: entry.command,
          paths: entry.paths,
          cwd: entry.cwd,
          resolvedStatus: status,
          resolvedNote: note,
        });
        void this.#client.patchCardMessage(entry.messageId, resolvedCard).catch((err) => {
          this.#log(`feishu-delete-approval: patchCardMessage(${status}) failed for ${requestId}`, err);
        });
      };

      const onAbort = () => finalizePassive('cancelled', '当前回合或工具调用已中止，已按拒绝处理。');
      if (ask.signal) {
        ask.signal.addEventListener('abort', onAbort, { once: true });
      }
      const cleanupAbort = () => {
        if (ask.signal) ask.signal.removeEventListener('abort', onAbort);
      };

      const timer = setTimeout(() => {
        finalizePassive('timeout');
      }, this.#timeoutMs);
      timer.unref?.();

      const entry: PendingDeleteApproval = {
        requestId,
        requester: ask.requester,
        command: ask.command,
        paths: ask.paths,
        cwd: ask.cwd,
        messageId: receiptMessageId,
        timer,
        cleanupAbort,
        resolve,
        settled: false,
      };
      this.#pending.set(requestId, entry);

      // 发卡期间若已被中止或卸载，立即 fail-closed 回收，不遗留挂起 Promise
      if (this.#disposed || ask.signal?.aborted) {
        finalizePassive('cancelled', '工作台正在停止或回合已中止，已按拒绝处理。');
      }
    });
  }

  /** 处理来自飞书卡片回调的 `del:approve` / `del:reject` 动作，并返回原卡终态更新。 */
  handleCardAction(
    payload: FeishuCardActionPayload,
    _ctx?: FeishuCardActionContext,
  ): FeishuCardActionResponse | undefined {
    if (payload.ns !== 'del') return undefined;
    if (payload.action !== 'approve' && payload.action !== 'reject') {
      return { toast: { type: 'warning', content: '不支持的删除确认动作。' } };
    }

    const entry = this.#pending.get(payload.id);
    if (!entry || entry.settled) {
      return { toast: { type: 'warning', content: '该删除确认已过期或已处理（默认拒绝）。' } };
    }

    entry.settled = true;
    this.#pending.delete(payload.id);
    clearTimeout(entry.timer);
    entry.cleanupAbort();

    const approved = payload.action === 'approve';
    entry.resolve({ handled: true, approved });

    const resolvedCard = buildDeleteApprovalCard({
      requestId: entry.requestId,
      requester: entry.requester,
      command: entry.command,
      paths: entry.paths,
      cwd: entry.cwd,
      resolvedStatus: approved ? 'approved' : 'rejected',
    });

    return {
      toast: {
        type: approved ? 'success' : 'info',
        content: approved ? '已同意本次删除操作。' : '已拒绝本次删除操作。',
      },
      card: { type: 'raw', data: resolvedCard },
    };
  }

  /** 卸载时立即将全部未决删除请求按 fail-closed 拒绝并尝试刷新卡片状态。 */
  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    for (const entry of Array.from(this.#pending.values())) {
      if (entry.settled) continue;
      entry.settled = true;
      this.#pending.delete(entry.requestId);
      clearTimeout(entry.timer);
      entry.cleanupAbort();
      entry.resolve({ handled: true, approved: false });
      const resolvedCard = buildDeleteApprovalCard({
        requestId: entry.requestId,
        requester: entry.requester,
        command: entry.command,
        paths: entry.paths,
        cwd: entry.cwd,
        resolvedStatus: 'cancelled',
        resolvedNote: '工作台已停止或重载，未决删除请求已按拒绝处理。',
      });
      void this.#client.patchCardMessage(entry.messageId, resolvedCard).catch(() => { /* ignore */ });
    }
  }
}
