/**
 * 多渠道删除保护审批桥接（发布 `DELETE_APPROVAL_PROVIDER_KEY` 供 `openpi` 删除守卫调用）。
 *
 * 设计要点：
 * - 不再因 Telegram 桥接未初始化而跳过注册，彻底消灭无键盘守护场景下回退无超时 `ctx.ui.confirm` 导致的 TUI 死锁；
 * - Relay 后台内部回合一律 fail-closed 返回 `{ handled: true, approved: false }`；
 * - 飞书回合优先走可插拔 `feishuApproval` 钩子，未配置交互审批回调前默认 fail-closed 返回 `{ handled: true, approved: false }`；
 * - Telegram 回合走原有 Telegram 按钮卡片审批；
 * - 仅本地交互式 TUI 回合返回 `{ handled: false, approved: false }`，交回本地终端确认。
 */
import { registerTelegramActivityHandler, type TelegramActivityEvent, type TelegramActivityContext } from "@llblab/pi-telegram/activity";
import { sendTelegramView, editTelegramView, type TelegramDeliveryHandle, type TelegramDeliveryScope } from "@llblab/pi-telegram/delivery";
import { getTelegramSectionDiagnostics, registerTelegramSection, type TelegramSectionCallbackContext, type TelegramSectionView } from "@llblab/pi-telegram/sections";
import { registerTelegramUpdateHandler } from "@llblab/pi-telegram/updates";
import { DELETE_APPROVAL_PROVIDER_KEY, DELETE_APPROVAL_PROVIDER_VERSION, DeleteApprovalStore } from "./delete-approval.ts";
import { createDeleteApprovalTelegram, escapeApprovalHtml, type DeleteApprovalCardHandle, type DeleteApprovalCardView, type DeleteApprovalTelegram, type DeleteApprovalTransport } from "./delete-approval-telegram.ts";
import {
  getActiveTurnOrigin,
  getForeignChannelPort,
  internalTurnActive,
  type RelayChannelId,
} from "./internal-control.ts";
export const DELETE_APPROVAL_SECTION_ID = "work-pi.delete-approval";
const DEFAULT_TIMEOUT_MS = 120_000;
const MIN_TIMEOUT_MS = 5_000;

/** 探测指定会话当前所属外来/活跃回合渠道（优先 ForeignChannelPort，其次 ACTIVE_TURN_ORIGIN_KEY）。 */
function detectActiveTurnChannel(sessionId: string): RelayChannelId | undefined {
  return getForeignChannelPort()?.active(sessionId)?.channel ?? getActiveTurnOrigin(sessionId)?.channel;
}

/** What the openpi delete guard sends. It never sees our identity scheme. */
export interface DeleteApprovalProviderAsk {
  readonly command: string;
  readonly paths: readonly string[];
  readonly cwd: string;
  readonly toolCallId: string;
  readonly sessionId: string;
  readonly signal?: AbortSignal;
}

/** The handshake shape stored under {@link DELETE_APPROVAL_PROVIDER_KEY}. */
export interface DeleteApprovalProvider {
  readonly version: typeof DELETE_APPROVAL_PROVIDER_VERSION;
  request(ask: DeleteApprovalProviderAsk): Promise<{ handled: boolean; approved: boolean }>;
}

/** Wait budget for one approval. Never defaults to approval. */
export function deleteApprovalTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.PI_AGENT_DELETE_APPROVAL_TIMEOUT_MS);
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_TIMEOUT_MS;
  return Math.max(MIN_TIMEOUT_MS, Math.floor(raw));
}

/** How this Pi identifies itself on the card: Herdr pane when it runs in one. */
export function deleteApprovalRequester(env: NodeJS.ProcessEnv = process.env): string {
  const pane = env.HERDR_ENV === "1" ? env.HERDR_PANE_ID : undefined;
  return pane ? `Pi @ Herdr ${pane}` : `Pi (pid ${process.pid})`;
}

export type FeishuDeleteApprovalHandler = (
  ask: DeleteApprovalProviderAsk & { readonly requester: string },
) => Promise<{ handled: boolean; approved: boolean }>;

/**
 * 构造发布在 `DELETE_APPROVAL_PROVIDER_KEY` 上的多渠道删除审批提供者。
 * 按回合来源严格分流，保证非本地 TUI 回合（Relay 内部 / 飞书）绝不跌落到阻塞式 `ctx.ui.confirm`。
 */
export function createDeleteApprovalProvider(options: {
  readonly approval?: DeleteApprovalTelegram;
  readonly requester: () => string;
  readonly isInternalTurn?: (sessionId: string) => boolean;
  readonly getTurnChannel?: (sessionId: string) => RelayChannelId | undefined;
  readonly feishuApproval?: FeishuDeleteApprovalHandler;
  readonly onLog?: (message: string, error?: unknown) => void;
}): DeleteApprovalProvider {
  const isInternal = options.isInternalTurn ?? internalTurnActive;
  const getChannel = options.getTurnChannel ?? detectActiveTurnChannel;
  const log = (msg: string, err?: unknown) => {
    try { options.onLog?.(msg, err); } catch { /* ignore */ }
  };

  return {
    version: DELETE_APPROVAL_PROVIDER_VERSION,
    async request(ask) {
      // 1. 后台 Relay 内部回合一律 fail-closed，严禁在无人值守上下文弹本地终端确认
      if (isInternal(ask.sessionId)) {
        log(`delete-approval: refused in internal relay turn (session=${ask.sessionId}, fail-closed)`);
        return { handled: true, approved: false };
      }

      // 2. 飞书回合：有卡片审批钩子时走飞书审批，否则默认 fail-closed 拦截
      const activeChannel = getChannel(ask.sessionId);
      if (activeChannel === "feishu") {
        if (options.feishuApproval) {
          try {
            const res = await options.feishuApproval({ ...ask, requester: options.requester() });
            return { handled: true, approved: Boolean(res.handled && res.approved) };
          } catch (error) {
            log("delete-approval: feishu approval handler failed; defaulting fail-closed", error);
            return { handled: true, approved: false };
          }
        }
        log(`delete-approval: refused in feishu turn before interactive approval hook is configured (fail-closed)`);
        return { handled: true, approved: false };
      }

      // 3. Telegram 回合走原有按钮审批；若显式归属 Telegram 但桥接不可用同样 fail-closed
      if (options.approval) {
        const decision = await options.approval.request({
          command: ask.command,
          paths: ask.paths,
          cwd: ask.cwd,
          toolCallId: ask.toolCallId,
          sessionId: ask.sessionId,
          requester: options.requester(),
          ...(ask.signal ? { signal: ask.signal } : {}),
        });
        if (!decision.handled && activeChannel === "telegram") {
          log("delete-approval: telegram turn without resolvable telegram origin; defaulting fail-closed");
          return { handled: true, approved: false };
        }
        return { handled: decision.handled, approved: decision.approved };
      }

      if (activeChannel === "telegram") {
        log("delete-approval: telegram bridge unavailable for telegram turn; defaulting fail-closed");
        return { handled: true, approved: false };
      }

      // 4. 仅本地 TUI 交互回合交还 openpi 本地确认框
      return { handled: false, approved: false };
    },
  };
}

/** Informational section view. Deliberately offers no approve/reject button. */
export function renderDeleteApprovalSection(
  pending: ReadonlyArray<{ requester: string; requestId: string; command: string }>,
): TelegramSectionView {
  if (pending.length === 0) {
    return {
      parseMode: "html",
      text: [
        "<b>🗑 删除确认</b>",
        "",
        "当前没有等待确认的删除。",
        "",
        "当从 Telegram 发起的操作要删除改动前就已存在的文件时，确认卡片会直接发到该聊天或话题。",
      ].join("\n"),
    };
  }
  const lines = [
    "<b>🗑 删除确认</b>",
    "",
    `当前有 ${pending.length} 个等待确认的删除：`,
  ];
  for (const request of pending.slice(0, 5)) {
    lines.push(
      "",
      `<b>${escapeApprovalHtml(request.requester)}</b> · <code>${escapeApprovalHtml(request.requestId)}</code>`,
      `<code>${escapeApprovalHtml(request.command)}</code>`,
    );
  }
  lines.push(
    "",
    "请在收到卡片的那条聊天或话题里直接回答。这里不提供按钮：一个请求只保留一个回答入口。",
  );
  return { parseMode: "html", text: lines.join("\n") };
}

export interface RegisterDeleteApprovalOptions {
  /** Reports degraded operation; the guard's local dialog remains the fallback. */
  readonly onError: (message: string) => void;
  readonly onLog?: (message: string, error?: unknown) => void;
  readonly timeoutMs?: number;
  readonly env?: NodeJS.ProcessEnv;
  /** 预留给 Phase 3 飞书交互式删除确认卡片回调的处理器钩子。 */
  readonly feishuApproval?: FeishuDeleteApprovalHandler;
  readonly isInternalTurn?: (sessionId: string) => boolean;
  readonly getTurnChannel?: (sessionId: string) => RelayChannelId | undefined;
}

/**
 * Registers the approval surface and publishes the provider. Returns the
 * disposer that unregisters everything and invalidates every pending request.
 * A registration failure is not fatal: it degrades to the local dialog.
 */
export async function registerDeleteApproval(
  options: RegisterDeleteApprovalOptions,
): Promise<() => Promise<void>> {
  const log = (message: string, error?: unknown): void => {
    try {
      options.onLog?.(message, error);
    } catch {
      // Logging never breaks registration or hides the original cause.
    }
  };
  const store = new DeleteApprovalStore({
    timeoutMs: options.timeoutMs ?? deleteApprovalTimeoutMs(options.env),
    onLog: log,
  });

  const transport: DeleteApprovalTransport = {
    async send(view: DeleteApprovalCardView, destination) {
      const result = await sendTelegramView(
        { text: view.text, parseMode: view.parseMode, replyMarkup: view.replyMarkup },
        { scope: destination.scope as TelegramDeliveryScope },
      );
      if (!result.ok) return { ok: false, reason: result.reason, message: result.message };
      return {
        ok: true,
        handle: {
          chatId: result.value.target.chatId,
          ...(result.value.target.threadId === undefined ? {} : { threadId: result.value.target.threadId }),
          messageIds: result.value.messageIds,
          generation: result.value.generation,
        },
      };
    },
    async edit(handle: DeleteApprovalCardHandle, view: DeleteApprovalCardView) {
      // The handle's generation is checked by the bridge: a card from an earlier
      // runtime generation cannot be edited, and that failure is reported here
      // without touching the already-decided request state.
      const deliveryHandle: TelegramDeliveryHandle = {
        target: {
          chatId: handle.chatId,
          ...(handle.threadId === undefined ? {} : { threadId: handle.threadId }),
        },
        messageIds: handle.messageIds,
        generation: handle.generation,
      };
      const result = await editTelegramView(deliveryHandle, {
        text: view.text,
        parseMode: view.parseMode,
        replyMarkup: view.replyMarkup,
      });
      return result.ok ? { ok: true } : { ok: false, reason: result.reason, message: result.message };
    },
  };

  const disposers: Array<() => void> = [];
  let approval: DeleteApprovalTelegram | undefined;
  let telegramToken: string | undefined;
  try {
    disposers.push(
      registerTelegramSection({
        id: DELETE_APPROVAL_SECTION_ID,
        label: "🗑 删除确认",
        order: 40,
        render: () => renderDeleteApprovalSection(store.pending()),
        handleCallback: (ctx: TelegramSectionCallbackContext) => {
          if (!approval) return "pass";
          return approval.handleCallback({
            action: ctx.action,
            payload: ctx.payload,
            chatId: ctx.chatId,
            ...(ctx.messageId === undefined ? {} : { messageId: ctx.messageId }),
            answerCallback: (text) => ctx.answerCallback(text),
          });
        },
      }),
    );
    telegramToken = getTelegramSectionDiagnostics().find((entry) => entry.id === DELETE_APPROVAL_SECTION_ID)?.token;
    if (telegramToken === undefined) {
      for (const dispose of disposers.splice(0)) dispose();
      log("delete-approval: telegram section token unavailable; keeping multi-channel fail-closed provider active");
      options.onError("Telegram 删除审批分区未就绪（已保留多渠道 fail-closed 删除保护，防止无键盘死锁）。");
    }
  } catch (error) {
    for (const dispose of disposers.splice(0)) dispose();
    log("delete-approval: telegram section registration failed; keeping multi-channel fail-closed provider active", error);
    options.onError("Telegram 删除审批未启用（桥接未初始化）；已独立注册多渠道 fail-closed 删除保护。");
  }

  if (telegramToken !== undefined) {
    const callbackData = (action: string, payload: string): string =>
      `section:${telegramToken}:${action}:${payload}`;

    const approvalImpl = createDeleteApprovalTelegram({ store, transport, callbackData, onLog: log });
    approval = approvalImpl;

    disposers.push(
      registerTelegramActivityHandler({
        id: DELETE_APPROVAL_SECTION_ID,
        order: 45,
        handle: (event: TelegramActivityEvent, ctx: TelegramActivityContext) => {
          approvalImpl.observeActivity(
            {
              type: event.type,
              activityId: event.activityId,
              ...(event.source === undefined ? {} : { source: event.source }),
              ...(event.target === undefined ? {} : { target: event.target }),
            },
            ctx.defaultScope,
          );
        },
      }),
    );
    disposers.push(
      registerTelegramUpdateHandler((update) => {
        // Observation only: the bridge keeps handling the update itself.
        approvalImpl.observeUpdate(update);
        return "pass";
      }),
    );
  }

  // 无论 Telegram 是否就绪，一律独立发布多渠道 DELETE_APPROVAL_PROVIDER_KEY，杜绝无超时 TUI 死锁
  const provider = createDeleteApprovalProvider({
    ...(approval ? { approval } : {}),
    requester: () => deleteApprovalRequester(options.env),
    ...(options.feishuApproval ? { feishuApproval: options.feishuApproval } : {}),
    ...(options.isInternalTurn ? { isInternalTurn: options.isInternalTurn } : {}),
    ...(options.getTurnChannel ? { getTurnChannel: options.getTurnChannel } : {}),
    onLog: log,
  });
  (globalThis as Record<string, unknown>)[DELETE_APPROVAL_PROVIDER_KEY] = provider;
  log(
    telegramToken !== undefined
      ? `delete-approval: ready (telegram section token ${telegramToken}, multi-channel guard active, timeout ${options.timeoutMs ?? deleteApprovalTimeoutMs(options.env)}ms)`
      : `delete-approval: ready (multi-channel fail-closed guard active without telegram bridge)`,
  );

  return async () => {
    // Invalidate every pending request first: an answered waiter must never be
    // left holding an approval while the surface that produced it goes away.
    store.close();
    for (const dispose of disposers.reverse()) {
      try {
        await dispose();
      } catch (error) {
        log("delete-approval: disposer failed", error);
      }
    }
    const current = (globalThis as Record<string, unknown>)[DELETE_APPROVAL_PROVIDER_KEY];
    if (current === provider) delete (globalThis as Record<string, unknown>)[DELETE_APPROVAL_PROVIDER_KEY];
  };
}
