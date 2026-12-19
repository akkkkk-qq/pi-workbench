/**
 * 飞书 4 组交互卡片按钮统一回调路由器（Phase 3）：
 * 1. `sd:view_progress` / `sd:cancel`：进度摘要回话题 + 一键中止并原地更新终态卡；
 * 2. `del:approve` / `del:reject`：交互式删除保护确认卡（限时审批 + 超时 fail-closed）；
 * 3. `ui:approve` / `ui:reject` / `ui:done`：`send_to_user` 审批/人工接管回执 + 原地锁卡；
 * 4. `sd:rework`（内嵌 `form` 表单提交） / `sd:confirm_done`：验收后一步返工或确认收口。
 */
import type { SimpleDispatchTask } from '../simple-dispatch-store.ts';
import type { FeishuClient, FeishuDeliveryTarget } from './feishu-client.ts';
import type { FeishuDeleteApprovalManager } from './feishu-delete-approval.ts';
import {
  buildAcceptCard,
  buildDispatchTaskCard,
  buildInteractionCard,
  buildStatusCard,
} from './feishu-render.ts';
import type { FeishuCardActionContext, FeishuCardActionResponse } from './feishu-bridge.ts';
import type { AcceptCardPayload, FeishuCardActionPayload } from './feishu-types.ts';

export interface FeishuCardActionDispatcherLike {
  inspect(taskId: string, readScreen?: boolean, lines?: number): Promise<{
    task?: SimpleDispatchTask;
    liveAgent?: { readonly state?: string } | { readonly error?: string };
    screen?: string;
  }>;
  finish(input: {
    readonly taskId: string;
    readonly action: 'accept' | 'rework' | 'cancel' | 'resume';
    readonly feedback?: string;
    readonly summary?: string;
    readonly force?: boolean;
  }): Promise<{
    task: SimpleDispatchTask;
    run?: { readonly id: string };
    message: string;
  }>;
  getTask?(taskId: string): SimpleDispatchTask | undefined;
}

export interface FeishuCardActionInteractionSurfaceLike {
  answerFromChannel(requestId: string, text: string, answerId?: string): boolean;
  getInteraction?(requestId: string): {
    readonly id: string;
    readonly kind: 'information' | 'approval' | 'takeover' | 'message';
    readonly prompt: string;
    readonly status: string;
  } | undefined;
}

export interface CreateFeishuCardActionHandlerDeps {
  readonly client: FeishuClient;
  readonly getDispatcher?: () => FeishuCardActionDispatcherLike | undefined;
  readonly getTask?: (taskId: string) => SimpleDispatchTask | undefined;
  readonly formatStageLabel?: (task: SimpleDispatchTask) => string;
  readonly getDeleteApproval?: () => FeishuDeleteApprovalManager | undefined;
  readonly getInteractionSurface?: () => FeishuCardActionInteractionSurfaceLike | undefined;
  readonly onLog?: (message: string, error?: unknown) => void;
}

function resolveTaskDeliveryTarget(
  task: SimpleDispatchTask | undefined,
  ctx: FeishuCardActionContext,
): FeishuDeliveryTarget | undefined {
  const originTarget = task?.originTarget;
  const chatId = (originTarget?.chatId !== undefined ? String(originTarget.chatId).trim() : '') || ctx.chatId?.trim() || '';
  const rootMessageId = originTarget?.rootMessageId?.trim() || ctx.messageId?.trim() || '';
  const threadId = originTarget?.threadId !== undefined ? String(originTarget.threadId).trim() : '';
  if (!chatId && !rootMessageId) return undefined;
  return {
    ...(chatId ? { chatId } : {}),
    ...(rootMessageId ? { rootMessageId } : {}),
    ...(threadId ? { threadId } : {}),
  };
}

function acceptPayloadFromTask(task: SimpleDispatchTask): AcceptCardPayload {
  const checks = task.acceptanceChecks
    ? task.acceptanceChecks.split(/\r?\n/u).map((s) => s.trim()).filter(Boolean)
    : [];
  let linkUrl: string | undefined;
  let artifactName: string | undefined;
  if (task.deliveryReceiptJson) {
    try {
      const receipt = JSON.parse(task.deliveryReceiptJson) as Record<string, unknown>;
      if (typeof receipt.url === 'string' && receipt.url.trim()) linkUrl = receipt.url.trim();
      if (typeof receipt.fileName === 'string' && receipt.fileName.trim()) artifactName = receipt.fileName.trim();
    } catch { /* ignore */ }
  }
  return {
    taskId: task.id,
    title: task.title,
    summary: task.acceptanceSummary?.trim() || '已完成本轮验收交付。',
    checks,
    worker: task.workerName,
    ...(linkUrl ? { linkUrl } : {}),
    ...(artifactName ? { artifactName } : {}),
  };
}

function readReworkFeedback(formValue?: Record<string, unknown>): string {
  if (!formValue) return '';
  const raw = formValue.rework_feedback ?? formValue.feedback ?? '';
  return typeof raw === 'string' ? raw.trim() : String(raw ?? '').trim();
}

/** 创建统一的飞书 4 组交互卡片按钮回调处理器。 */
export function createFeishuCardActionHandler(
  deps: CreateFeishuCardActionHandlerDeps,
): (payload: FeishuCardActionPayload, ctx: FeishuCardActionContext) => Promise<FeishuCardActionResponse | undefined> {
  const log = (message: string, error?: unknown) => {
    try { deps.onLog?.(message, error); } catch { /* ignore */ }
  };

  return async (payload, ctx) => {
    // 第 2 组：危险删除确认交互卡（del:approve / del:reject）
    if (payload.ns === 'del') {
      const manager = deps.getDeleteApproval?.();
      if (!manager) {
        return { toast: { type: 'warning', content: '删除确认服务未启用（已默认拒绝）。' } };
      }
      return manager.handleCardAction(payload, ctx);
    }

    // 第 3 组：send_to_user 批准 / 人工接管按钮（ui:approve / ui:reject / ui:done）
    if (payload.ns === 'ui') {
      const surface = deps.getInteractionSurface?.();
      if (!surface) {
        return { toast: { type: 'warning', content: '交互回执服务暂不可用，请直接在话题回复文字。' } };
      }
      if (!['approve', 'reject', 'done'].includes(payload.action)) {
        return { toast: { type: 'warning', content: '不支持的交互按钮动作。' } };
      }

      const existing = surface.getInteraction?.(payload.id);
      const changed = surface.answerFromChannel(
        payload.id,
        payload.action,
        `feishu-card:${payload.id}:${payload.action}`,
      );
      const labelMap: Record<string, { label: string; status: 'done' | 'aborted' }> = {
        approve: { label: '已同意操作', status: 'done' },
        done: { label: '已确认处理完成', status: 'done' },
        reject: { label: '已取消', status: 'aborted' },
      };
      const resolved = labelMap[payload.action] ?? { label: '已处理', status: 'done' as const };
      const updatedCard = existing
        ? buildInteractionCard({
            kind: existing.kind,
            requestId: existing.id,
            promptText: existing.prompt,
            resolvedStatus: resolved.status,
            resolvedLabel: resolved.label,
          })
        : undefined;

      return {
        toast: {
          type: changed ? 'success' : 'info',
          content: changed ? '已收到，主 Pi 将核对原任务后继续。' : '该请求已经处理，无需重复点击。',
        },
        ...(updatedCard ? { card: { type: 'raw' as const, data: updatedCard } } : {}),
      };
    }

    // 第 1 组 & 第 4 组：simple-dispatch 任务进度/中止 与 验收后返工/确认结束
    if (payload.ns === 'sd') {
      const dispatcher = deps.getDispatcher?.();
      if (!dispatcher) {
        return { toast: { type: 'warning', content: '派活调度器未就绪。' } };
      }

      if (payload.action === 'view_progress') {
        const inspected = await dispatcher.inspect(payload.id, true, 40);
        if (!inspected.task) {
          return { toast: { type: 'warning', content: `找不到任务 ${payload.id}` } };
        }
        const task = inspected.task;
        const stage = deps.formatStageLabel ? deps.formatStageLabel(task) : task.status;
        const liveState = inspected.liveAgent && 'state' in inspected.liveAgent && inspected.liveAgent.state
          ? inspected.liveAgent.state
          : 'offline';
        const lines: string[] = [
          `**任务**：${task.title}（\`${task.id}\`）`,
          `**状态**：${stage} · Worker \`${task.workerName}\`（${liveState}）· 第 ${task.round} 轮`,
        ];
        if (inspected.screen?.trim()) {
          lines.push('', '**最新窗格输出**：', '```', inspected.screen.trim().slice(-1200), '```');
        }
        const target = resolveTaskDeliveryTarget(task, ctx);
        if (target && deps.client.configured) {
          try {
            await deps.client.sendCard(target, buildStatusCard({
              title: `任务进度 · ${task.title}`,
              status: task.status === 'done' ? 'done' : task.status === 'failed' ? 'error' : 'info',
              markdown: lines.join('\n'),
              footer: `任务 ${task.id} · ${stage}`,
            }));
            return { toast: { type: 'info', content: `已发送 ${task.id} 最新进度到本话题` } };
          } catch (error) {
            log(`[feishu-card-actions] view_progress card send failed for ${task.id}`, error);
          }
        }
        return { toast: { type: 'info', content: `${task.id} [${stage}] (${liveState})` } };
      }

      if (payload.action === 'cancel') {
        const res = await dispatcher.finish({
          taskId: payload.id,
          action: 'cancel',
          summary: '用户在飞书卡片点击中止',
        });
        const cancelledCard = buildDispatchTaskCard({
          taskId: res.task.id,
          title: res.task.title,
          workerName: res.task.workerName,
          workerKind: res.task.workerKind,
          cwd: res.task.cwd,
          branchName: res.task.branchName,
          round: res.task.round,
          resolvedStatus: 'cancelled',
          resolvedNote: res.message,
        });
        return {
          toast: { type: 'success', content: res.message.slice(0, 80) },
          card: { type: 'raw', data: cancelledCard },
        };
      }

      if (payload.action === 'rework') {
        const feedback = readReworkFeedback(ctx.formValue);
        if (!feedback) {
          return {
            toast: { type: 'warning', content: '请先在卡片输入框填写具体返工意见，再点击「提交返工」。' },
            skipIdempotency: true,
          };
        }
        const before = deps.getTask?.(payload.id) ?? dispatcher.getTask?.(payload.id);
        const acceptPayload = before ? acceptPayloadFromTask(before) : {
          taskId: payload.id,
          title: payload.id,
          summary: '用户已提交返工意见。',
          checks: [],
        };
        // 用户在飞书卡片主动点击提交返工视为明确人工授权（允许 force=true 突破默认返工轮次提示）
        const res = await dispatcher.finish({
          taskId: payload.id,
          action: 'rework',
          feedback,
          force: true,
        });
        const updatedAcceptCard = buildAcceptCard(acceptPayload, {
          resolvedState: 'reworking',
          resolvedNote: `已派发第 ${res.task.round} 轮返工（run=${res.run?.id ?? res.task.activeRunId ?? '-'}）：${feedback.slice(0, 200)}`,
        });

        // 顺手在原话题补发一张新一轮的蓝色进度/控制卡，方便查看返工进度或随时中止
        const target = resolveTaskDeliveryTarget(res.task, ctx);
        if (target && deps.client.configured) {
          void deps.client.sendCard(target, buildDispatchTaskCard({
            taskId: res.task.id,
            title: res.task.title,
            workerName: res.task.workerName,
            workerKind: res.task.workerKind,
            cwd: res.task.cwd,
            branchName: res.task.branchName,
            round: res.task.round,
          })).catch((err) => {
            log(`[feishu-card-actions] rework progress card send failed for ${res.task.id}`, err);
          });
        }

        return {
          toast: { type: 'success', content: `已派发第 ${res.task.round} 轮返工` },
          card: { type: 'raw', data: updatedAcceptCard },
        };
      }

      if (payload.action === 'confirm_done') {
        const task = deps.getTask?.(payload.id) ?? dispatcher.getTask?.(payload.id);
        if (!task) {
          return { toast: { type: 'warning', content: `找不到任务 ${payload.id}` } };
        }
        const confirmedCard = buildAcceptCard(acceptPayloadFromTask(task), {
          resolvedState: 'confirmed',
          resolvedNote: '用户已在飞书卡片确认结束。',
        });
        return {
          toast: { type: 'success', content: '已确认结束，任务收口完成。' },
          card: { type: 'raw', data: confirmedCard },
        };
      }
    }

    return undefined;
  };
}
