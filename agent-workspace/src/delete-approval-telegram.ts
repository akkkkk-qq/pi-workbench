/**
 * Telegram delivery for delete approvals.
 *
 * The card is a question with two answers and nothing else: the callback data
 * carries only the request reference and the option, never the command. Origin
 * is read from the bridge's own activity feed for the *current* turn, so a
 * request is only routed when the bridge observed a Telegram turn that owns it
 * — never from "the bot is connected", a recent chat, or a selected agent.
 *
 * This module deliberately imports nothing from the Telegram package: the
 * transport is injected, which keeps the routing logic testable with a fake and
 * keeps this file free of private bridge internals.
 */
import type {
  DeleteApprovalDraft,
  DeleteApprovalOrigin,
  DeleteApprovalRequest,
  DeleteApprovalState,
  DeleteApprovalStore,
} from "./delete-approval.ts";

/** Telegram's hard cap on callback_data, and the headroom we keep for markup. */
export const CALLBACK_DATA_MAX_BYTES = 64;
export const CALLBACK_DATA_SAFETY_BYTES = 60;
/** Telegram's message limit is 4096; below this we route to the terminal instead. */
export const DEFAULT_CARD_CHAR_LIMIT = 3500;

export interface DeleteApprovalCardView {
  readonly text: string;
  readonly parseMode: "html";
  /** Mutable arrays on purpose: the bridge's markup type is not readonly. */
  readonly replyMarkup: {
    inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
  };
}

export interface DeleteApprovalCardHandle {
  readonly chatId: number;
  readonly threadId?: number;
  readonly messageIds: readonly number[];
  readonly generation: string;
}

/**
 * Where an approval card belongs: the origin for verification, plus the
 * bridge's own scope object (opaque here) used to actually deliver it. Taking
 * the bridge's scope avoids re-deriving a target the bridge already authorized.
 */
export interface DeleteApprovalDestination {
  readonly origin: DeleteApprovalOrigin;
  readonly scope: unknown;
}

export type DeleteApprovalSendResult =
  | { readonly ok: true; readonly handle: DeleteApprovalCardHandle }
  | { readonly ok: false; readonly reason: string; readonly message: string };

export type DeleteApprovalEditResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string; readonly message: string };

/** Injected Telegram side effects: real bridge in production, fake in tests. */
export interface DeleteApprovalTransport {
  send(
    view: DeleteApprovalCardView,
    destination: DeleteApprovalDestination,
  ): Promise<DeleteApprovalSendResult>;
  edit(handle: DeleteApprovalCardHandle, view: DeleteApprovalCardView): Promise<DeleteApprovalEditResult>;
}

/** What the delete guard asks for; origin is resolved by this adapter. */
export interface DeleteApprovalAsk {
  readonly command: string;
  readonly paths: readonly string[];
  readonly cwd: string;
  readonly toolCallId: string;
  readonly sessionId: string;
  readonly requester: string;
  readonly signal?: AbortSignal;
}

export interface DeleteApprovalDecision {
  /** True when Telegram owned this request (approved or not). */
  readonly handled: boolean;
  /** True only for an explicit approval of this exact request. */
  readonly approved: boolean;
  readonly state?: DeleteApprovalState;
}

/** Minimal activity shape this adapter reads; the bridge supplies the rest. */
export interface DeleteApprovalActivityEvent {
  readonly type: string;
  readonly activityId: string;
  readonly source?: string;
  readonly target?: { readonly chatId: number; readonly threadId?: number } | undefined;
}

export interface DeleteApprovalTelegramOptions {
  readonly store: DeleteApprovalStore;
  readonly transport: DeleteApprovalTransport;
  /** Builds `section:<token>:<action>:<payload>` from the registered section. */
  readonly callbackData: (action: string, payload: string) => string;
  readonly onLog?: (message: string, error?: unknown) => void;
  readonly cardCharLimit?: number;
}

export interface DeleteApprovalTelegram {
  /** Tracks the turn that owns the next tool call, and where its cards go. */
  observeActivity(event: DeleteApprovalActivityEvent, scope?: unknown): void;
  /** Records the topic of a card message so a callback's topic can be checked. */
  observeUpdate(update: unknown): void;
  /** Origin of the currently observed Telegram turn, if any. */
  currentOrigin(): DeleteApprovalOrigin | undefined;
  /** Asks for approval. Resolves `handled:false` whenever Telegram cannot own it. */
  request(ask: DeleteApprovalAsk): Promise<DeleteApprovalDecision>;
  /** Section callback entry point. Returns "pass" for foreign actions. */
  handleCallback(context: DeleteApprovalCallbackContext): Promise<"handled" | "pass">;
}

/** The subset of the section callback context this adapter uses. */
export interface DeleteApprovalCallbackContext {
  readonly action: string;
  readonly payload: string;
  readonly chatId: number;
  readonly messageId?: number;
  answerCallback(text?: string): Promise<void>;
}

const APPROVE_ACTION = "a";
const REJECT_ACTION = "r";

export function escapeApprovalHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

const STATE_LABEL: Record<DeleteApprovalState, string> = {
  pending: "等待确认",
  approved: "✅ 已批准",
  rejected: "🚫 已拒绝",
  cancelled: "⚠️ 已取消",
  expired: "⌛️ 已超时",
};

/**
 * Renders the card. Returns undefined when the content cannot be shown in full:
 * a truncated card must never hide a path the operator is being asked to
 * approve, so the caller routes that request to the terminal instead.
 */
export function renderDeleteApprovalCard(
  request: DeleteApprovalRequest,
  states: { state: DeleteApprovalState; callbackData?: (action: string, payload: string) => string },
  limit: number,
): DeleteApprovalCardView | undefined {
  const lines = [
    `<b>🗑 删除确认请求</b>`,
    ``,
    `<b>来源</b>  ${escapeApprovalHtml(request.requester)}`,
    `<b>工作区</b>  <code>${escapeApprovalHtml(request.cwd)}</code>`,
    `<b>会话</b>  <code>${escapeApprovalHtml(request.sessionId)}</code>`,
    ``,
    `<b>命令</b>`,
    `<code>${escapeApprovalHtml(request.command)}</code>`,
    ``,
    `<b>将被删除的既有文件（${request.paths.length}）</b>`,
    ...request.paths.map((path) => `<code>${escapeApprovalHtml(path)}</code>`),
    ``,
  ];
  if (states.state === "pending") {
    const seconds = Math.max(0, Math.round((request.expiresAt - request.createdAt) / 1000));
    lines.push(
      `这些文件在本会话改动之前就已存在。批准只对上面的这一次操作有效，${seconds} 秒内未回答将自动失效。`,
    );
  } else {
    lines.push(`${STATE_LABEL[states.state]}（${escapeApprovalHtml(request.requestId)}）`);
  }
  const text = lines.join("\n");
  if (text.length > limit) return undefined;

  const keyboard =
    states.state === "pending" && states.callbackData
      ? [
          [
            { text: "拒绝", callback_data: states.callbackData(REJECT_ACTION, request.requestId) },
            { text: "批准本次删除", callback_data: states.callbackData(APPROVE_ACTION, request.requestId) },
          ],
        ]
      : [];
  return { text, parseMode: "html", replyMarkup: { inline_keyboard: keyboard } };
}

function callbackDataFits(data: string): boolean {
  return new TextEncoder().encode(data).byteLength <= CALLBACK_DATA_SAFETY_BYTES;
}

function parseCallbackTopic(
  update: unknown,
): { chatId: number; messageId: number; threadId: number } | undefined {
  if (typeof update !== "object" || update === null) return undefined;
  const query = (update as { callback_query?: unknown }).callback_query;
  if (typeof query !== "object" || query === null) return undefined;
  const message = (query as { message?: unknown }).message;
  if (typeof message !== "object" || message === null) return undefined;
  const messageId = (message as { message_id?: unknown }).message_id;
  const threadId = (message as { message_thread_id?: unknown }).message_thread_id;
  const chat = (message as { chat?: unknown }).chat;
  const chatId =
    typeof chat === "object" && chat !== null
      ? (chat as { id?: unknown }).id
      : undefined;
  if (typeof messageId !== "number" || typeof threadId !== "number" || typeof chatId !== "number") {
    return undefined;
  }
  return { chatId, messageId, threadId };
}

export function createDeleteApprovalTelegram(
  options: DeleteApprovalTelegramOptions,
): DeleteApprovalTelegram {
  const { store, transport } = options;
  const limit = options.cardCharLimit ?? DEFAULT_CARD_CHAR_LIMIT;
  const log = (message: string, error?: unknown): void => {
    try {
      options.onLog?.(message, error);
    } catch {
      // Logging must never break routing or hide the original cause.
    }
  };

  /** Turn currently owning tool calls, cleared as soon as the turn ends. */
  let turn: { destination: DeleteApprovalDestination; activityId: string } | undefined;
  /** Topic of card messages, learned from callback updates. */
  const topics = new Map<string, number>();
  /** Card handles for requests still waiting, keyed by requestId. */
  const handles = new Map<string, DeleteApprovalCardHandle>();

  const topicKey = (chatId: number, messageId: number): string => `${chatId}:${messageId}`;

  const finalizeCard = async (
    requestId: string,
    request: DeleteApprovalRequest,
    state: DeleteApprovalState,
  ): Promise<void> => {
    const handle = handles.get(requestId);
    handles.delete(requestId);
    if (!handle) return;
    const view = renderDeleteApprovalCard(request, { state }, limit);
    if (!view) return;
    try {
      const result = await transport.edit(handle, view);
      if (!result.ok) {
        log(`delete-approval: card update failed for ${requestId}: ${result.reason}`);
      }
    } catch (error) {
      log(`delete-approval: card update threw for ${requestId}`, error);
    }
  };

  return {
    observeActivity(event, scope) {
      if (event.type === "agent-start") {
        // A new turn always replaces the previous one: a local turn must clear
        // a Telegram turn, otherwise the next tool call would be misrouted.
        turn =
          event.source === "telegram" && event.target
            ? {
                destination: {
                  origin: {
                    chatId: event.target.chatId,
                    ...(event.target.threadId === undefined ? {} : { threadId: event.target.threadId }),
                  },
                  scope,
                },
                activityId: event.activityId,
              }
            : undefined;
        return;
      }
      if (event.type === "agent-end" || event.type === "agent-settled") {
        if (turn?.activityId === event.activityId) turn = undefined;
      }
    },

    observeUpdate(update) {
      const topic = parseCallbackTopic(update);
      if (!topic) return;
      // Bounded: only recent card messages are ever looked up.
      if (topics.size > 256) topics.clear();
      topics.set(topicKey(topic.chatId, topic.messageId), topic.threadId);
    },

    currentOrigin: () => turn?.destination.origin,

    async request(ask) {
      const destination = turn?.destination;
      // No observed Telegram turn: stay out of the way and let the guard ask
      // locally. This is the whole "unknown origin" policy.
      if (!destination) return { handled: false, approved: false };
      const origin = destination.origin;

      const draft: DeleteApprovalDraft = {
        command: ask.command,
        paths: ask.paths,
        cwd: ask.cwd,
        toolCallId: ask.toolCallId,
        sessionId: ask.sessionId,
        requester: ask.requester,
        origin,
      };
      const ticket = store.create(draft);
      if (!ticket) return { handled: false, approved: false };

      const pending = renderDeleteApprovalCard(ticket.request, {
        state: "pending",
        callbackData: options.callbackData,
      }, limit);
      if (!pending) {
        // Content does not fit: never show a partial path list. Invalidate the
        // request first so no button can outlive this decision, then hand the
        // operator to the terminal.
        store.cancel(ticket.request.requestId);
        log("delete-approval: card content too long; routed to the terminal");
        return { handled: false, approved: false };
      }
      for (const row of pending.replyMarkup.inline_keyboard) {
        for (const button of row) {
          if (!callbackDataFits(button.callback_data)) {
            store.cancel(ticket.request.requestId);
            log("delete-approval: callback data over budget; routed to the terminal");
            return { handled: false, approved: false };
          }
        }
      }

      let sent: DeleteApprovalSendResult;
      try {
        sent = await transport.send(pending, destination);
      } catch (error) {
        store.cancel(ticket.request.requestId);
        log("delete-approval: card send threw; routed to the terminal", error);
        return { handled: false, approved: false };
      }
      if (!sent.ok) {
        // Failed or unknown: the request is invalidated before we fall back, so
        // a card that did land cannot be answered later.
        store.cancel(ticket.request.requestId);
        log(`delete-approval: card send failed (${sent.reason}); routed to the terminal`);
        return { handled: false, approved: false };
      }
      handles.set(ticket.request.requestId, sent.handle);

      const onAbort = (): void => {
        store.cancel(ticket.request.requestId);
      };
      const signal = ask.signal;
      if (signal) {
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      }
      let outcome;
      try {
        outcome = await ticket.settled;
      } finally {
        signal?.removeEventListener("abort", onAbort);
      }
      await finalizeCard(ticket.request.requestId, ticket.request, outcome.state);
      return {
        handled: true,
        approved: outcome.state === "approved",
        state: outcome.state,
      };
    },

    async handleCallback(context) {
      const action =
        context.action === APPROVE_ACTION
          ? "approve"
          : context.action === REJECT_ACTION
            ? "reject"
            : undefined;
      if (!action) return "pass";

      const known = store.get(context.payload);
      const threadId =
        context.messageId === undefined
          ? undefined
          : topics.get(topicKey(context.chatId, context.messageId));
      const result = store.answer({
        requestId: context.payload,
        answer: action,
        chatId: context.chatId,
        ...(threadId === undefined ? {} : { threadId }),
        // Present so a future multi-instance bridge cannot answer another
        // instance's request; equal by construction in this process.
        instanceId: store.instanceId,
        generation: store.generation,
      });

      const toast = result.settled
        ? action === "approve"
          ? "✅ 已批准本次删除"
          : "🚫 已拒绝，本次不会执行"
        : result.reason === "already-settled"
          ? "该请求已经处理过了"
          : result.reason === "expired" || result.reason === "unknown-request"
            ? "该请求已失效，请重新发起"
            : "无法确认请求归属，已拒绝";
      try {
        await context.answerCallback(toast);
      } catch (error) {
        log("delete-approval: answering the callback failed", error);
      }

      if (known) {
        // Best effort only: the state was already decided by `answer`.
        await finalizeCard(context.payload, known, result.settled ? result.state : known.state);
      }
      return "handled";
    },
  };
}
