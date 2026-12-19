/**
 * Bridge wiring for the workbench goal buttons.
 *
 * Buttons ride on the bridge's own sections surface — the same contract the density menu and
 * delete approvals use. Callbacks therefore arrive already past the bridge's user/chat
 * authorization (group clicks must come from the configured user; private chats are owner-only),
 * and the section framework answers, edits and re-renders the message.
 *
 * The section token is required before any button is sent: an unroutable button must never be
 * delivered, so without a token the surface degrades to plain text replies.
 *
 * Lifecycle: registered per session (like the other surfaces) so a reload cannot leave two
 * sections behind. Executions started from buttons are awaited by `stop()`, which runs before
 * the delivery database closes — reload/restart should still avoid active tasks.
 */
import { getTelegramSectionDiagnostics, registerTelegramSection, type TelegramSectionCallbackContext } from '@llblab/pi-telegram/sections';
import { sendTelegramView } from '@llblab/pi-telegram/delivery';
import type { DeliveryGoal, DeliveryProtocol } from './delivery-protocol.ts';
import { collectStatus, formatStatus, type GoalDelivery, type GoalVerification, type GoalView, type StatusSources, type StatusView } from './status.ts';
import {
  createGoalActionTelegram, goalActionKeyboard, goalDetailButtons, goalOverviewView,
  type GoalActionTelegram, type GoalActionView, type GoalOverviewSnapshot,
} from './goal-actions.ts';

export const GOAL_ACTIONS_SECTION_ID = 'work-pi.goal-actions';

/** The one protocol→view mapping, shared by the workbench command and the section. */
export function goalView(delivery: DeliveryProtocol, goal: DeliveryGoal): GoalView {
  let hasEvidence = false;
  if (goal.activeRunId) {
    try { hasEvidence = delivery.getActiveRun(goal.id).hasEvidence; }
    catch { hasEvidence = false; }
  }
  let scheduleState: string | null = null;
  try { scheduleState = delivery.scheduleForGoal(goal.id)?.state ?? null; }
  catch { scheduleState = null; }
  return {
    id: goal.id, title: goal.title, status: goal.status, activeRunId: goal.activeRunId,
    reworkCount: goal.reworkCount, maxReworks: goal.maxReworks, deliveryFileName: goal.deliveryFileName,
    verification: goal.verification && typeof goal.verification === 'object' ? goal.verification as GoalVerification : null,
    delivery: goal.delivery && typeof goal.delivery === 'object' ? goal.delivery as GoalDelivery : null,
    createdAt: goal.createdAt, updatedAt: goal.updatedAt, hasEvidence, scheduleState,
  };
}

export interface GoalActionsOptions {
  sources: () => StatusSources;
  delivery: DeliveryProtocol;
  /** `orchestrator.execute`-backed: reuses the durable lease and run receipts. */
  startExecution: (goalId: string, workspace: string) => Promise<unknown>;
  defaultWorkspace: (goalId: string) => string;
  resolveGoalId: (raw: string) => string;
  onError: (message: string) => void;
  onLog?: (message: string, error?: unknown) => void;
  maxButtons?: number;
  settleMs?: number;
}

export interface GoalActionsSurface {
  /** True when the overview was delivered with buttons; false → caller sends plain text. */
  replyOverview(ctx: { reply(text: string): Promise<unknown> }, text: string, view: StatusView): Promise<boolean>;
  /** True when the detail was delivered with buttons; false → caller sends plain text. */
  replyDetail(ctx: { reply(text: string): Promise<unknown> }, text: string, goal: GoalView): Promise<boolean>;
  stop(): Promise<void>;
}

export async function registerGoalActions(options: GoalActionsOptions): Promise<GoalActionsSurface | undefined> {
  const log = (message: string, error?: unknown): void => {
    try { options.onLog?.(message, error); } catch { /* diagnostics never break a surface */ }
  };
  const overview = async (): Promise<GoalOverviewSnapshot> => {
    const view = await collectStatus(options.sources());
    return { text: formatStatus(view), view };
  };
  let adapter: GoalActionTelegram | undefined;
  const disposers: Array<() => void> = [];
  let callbackData: (action: string, payload: string) => string = () => '';
  try {
    disposers.push(registerTelegramSection({
      id: GOAL_ACTIONS_SECTION_ID,
      label: '📋 任务操作',
      order: 30,
      render: async () => {
        const snapshot = await overview();
        const built = goalOverviewView(snapshot.text, snapshot.view, callbackData, options.maxButtons);
        return { text: built?.text ?? snapshot.text, parseMode: 'plain' as const,
          ...(built?.replyMarkup ? { replyMarkup: built.replyMarkup } : {}) };
      },
      handleCallback: (ctx: TelegramSectionCallbackContext) => {
        if (!adapter) return 'pass';
        return adapter.handleCallback({
          action: ctx.action, payload: ctx.payload, chatId: ctx.chatId,
          ...(ctx.messageId === undefined ? {} : { messageId: ctx.messageId }),
          answerCallback: text => ctx.answerCallback(text),
          edit: view => ctx.edit(view),
          open: view => ctx.open(view),
        });
      },
    }));
  } catch (error) {
    log('goal-actions: section registration failed', error);
    options.onError('任务操作按钮未启用：Telegram 桥接尚未初始化，请连接后重载。');
    return undefined;
  }
  const token = getTelegramSectionDiagnostics().find(entry => entry.id === GOAL_ACTIONS_SECTION_ID)?.token;
  if (token === undefined) {
    for (const dispose of disposers) dispose();
    log('goal-actions: section token unavailable; refusing to send unroutable buttons');
    options.onError('任务操作按钮未启用：无法解析 Telegram 分区的回调标识，/workbench 保持纯文本。');
    return undefined;
  }
  callbackData = (action, payload) => `section:${token}:${action}:${payload}`;
  adapter = createGoalActionTelegram({
    // Reads go through the same view mapping as the command path, so a click sees exactly the
    // state the buttons were built from (status, run, evidence flag, schedule state).
    protocol: {
      getGoal: goalId => goalView(options.delivery, options.delivery.getGoal(goalId)),
      getActiveRun: goalId => options.delivery.getActiveRun(goalId),
      getActiveRunEvidence: goalId => options.delivery.getActiveRunEvidence(goalId),
      scheduleForGoal: goalId => options.delivery.scheduleForGoal(goalId),
    },
    resolveGoalId: options.resolveGoalId,
    startExecution: options.startExecution,
    defaultWorkspace: options.defaultWorkspace,
    overview,
    callbackData,
    ...(options.maxButtons === undefined ? {} : { maxButtons: options.maxButtons }),
    ...(options.settleMs === undefined ? {} : { settleMs: options.settleMs }),
    onLog: log,
  });

  const sendInteractive = async (view: GoalActionView): Promise<boolean> => {
    try {
      const result = await sendTelegramView(
        { text: view.text, parseMode: view.parseMode ?? 'plain', ...(view.replyMarkup ? { replyMarkup: view.replyMarkup } : {}) },
        { scope: { kind: 'instance' } },
      );
      if (!result.ok) {
        log(`goal-actions: interactive send failed (${result.reason}): ${result.message}`);
        return false;
      }
      return true;
    } catch (error) {
      log('goal-actions: interactive send threw', error);
      return false;
    }
  };

  return {
    async replyOverview(_ctx, text, view) {
      const built = goalOverviewView(text, view, callbackData, options.maxButtons);
      if (!built) return false;
      return sendInteractive(built);
    },
    async replyDetail(_ctx, text, goal) {
      const keyboard = goalActionKeyboard(goalDetailButtons(goal), callbackData);
      if (!keyboard) return false;
      return sendInteractive({ text, parseMode: 'plain', replyMarkup: keyboard });
    },
    async stop() {
      for (const dispose of disposers.reverse()) {
        try { dispose(); }
        catch (error) { log('goal-actions: disposer failed', error); }
      }
      await adapter?.stop();
    },
  };
}
