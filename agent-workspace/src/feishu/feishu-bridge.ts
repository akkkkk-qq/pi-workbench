/**
 * 主 Pi 进程内嵌飞书桥接控制器（Feishu In-Process Bridge）。
 *
 * 严格约束与不变量：
 * 1. 仅在 `role === 'main'` 且 `feishu.mode === 'embedded'` 时启动；
 * 2. 启动时立即登记 `BRIDGE_SILENCE_KEY`（`feishu: { loaded: true, silent: true }`）与 `RelayChannelAuthority('feishu', ...)`，
 *    确保在 `index.ts` `session_start` 调用 `registerRelay()` 之前完成注册，且内部 Relay 回合 0 泄入飞书；
 * 3. 单用户鉴权：配置 `ownerOpenId` 后只放行该用户；未配置时仅允许匹配配对码的首次绑定，其余一律显式拒收；
 * 4. 话题追问按 `root_id`/`parent_id` 反查 `simple_dispatch_tasks` 自动注入绑定 `task_id` 上下文；
 * 5. 支持 5 个高频斜杠命令：`/work`、`/abort`、`/new`、`/restart`、`/model`；
 * 6. 通过 `ForeignTurnTicket` Object-Capability 经 `pi.sendUserMessage(content)` 派发飞书回合，
 *    并在 `foreignPort.isActive(sid)` 期间经 `pi.on('tool_call')` 拦截 4 个 Telegram 外发工具；
 * 7. 入站分发前显式调用 `preemptForUserInput()`，且在活跃 Telegram/会话回合运行期间排队退避不重叠；
 * 8. 支持注入 WS/EventClient 工厂 100% 离线单测；生产按需动态加载 `@larksuiteoapi/node-sdk` 并保护 CONNECTING 态关闭。
 */
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { setTimeout as sleep } from 'node:timers/promises';
import { workspaceRoot } from '../evidence-runner.ts';
import {
  getForeignChannelPort,
  internalTurnActive,
  listHeldRelayAuthorities,
  registerBridgeSilence as registerCanonicalBridgeSilence,
  registerRelayAuthority as registerCanonicalRelayAuthority,
  setActiveTurnOrigin as setCanonicalActiveTurnOrigin,
} from '../internal-control.ts';
import type { SimpleDispatchTask } from '../simple-dispatch-store.ts';
import type { ResolvedFeishuConfig } from './feishu-config.ts';
import type { FeishuClient } from './feishu-client.ts';
import {
  buildPromptWithAttachments,
  downloadInboundAttachments,
  parseInboundMessage,
  type ParsedFeishuInbound,
} from './feishu-media.ts';
import {
  buildStatusCard,
  cardActionIdempotencyKey,
  parseCardAction,
  summarizeToolArgs,
  type FeishuCardDocument,
} from './feishu-render.ts';
import { FeishuCardStream } from './feishu-stream.ts';
import type {
  BridgeSilenceState,
  ChannelOrigin,
  FeishuCardActionPayload,
  FeishuHealthSnapshot,
  ForeignTurnTicket,
  RelayAuthorityProvider,
  RelayChannelAuthority,
} from './feishu-types.ts';

/** 飞书回合激活时严禁模型调用的 4 个 Telegram 外发工具，杜绝跨渠道泄漏。 */
export const BLOCKED_TELEGRAM_TOOLS = new Set([
  'telegram_attach',
  'telegram_message',
  'telegram_bind',
  'telegram_channel_post',
]);

export interface FeishuInboundEvent {
  readonly event_type?: string;
  readonly sender?: {
    readonly sender_id?: {
      readonly open_id?: string;
      readonly union_id?: string;
      readonly user_id?: string;
    };
  };
  readonly message?: {
    readonly message_id?: string;
    readonly root_id?: string;
    readonly parent_id?: string;
    readonly thread_id?: string;
    readonly chat_id?: string;
    readonly chat_type?: string;
    readonly message_type?: string;
    readonly msg_type?: string;
    readonly content?: string | Record<string, unknown>;
  };
}

export interface FeishuCardTriggerEvent {
  readonly operator?: {
    readonly open_id?: string;
    readonly union_id?: string;
    readonly user_id?: string;
  };
  readonly context?: {
    readonly open_message_id?: string;
    readonly open_chat_id?: string;
  };
  readonly action?: {
    readonly value?: unknown;
    readonly tag?: string;
    readonly form_value?: Record<string, unknown>;
  };
  readonly token?: string;
}

export interface FeishuCardActionResponse {
  readonly toast?: { readonly type: 'info' | 'success' | 'warning' | 'error'; readonly content: string };
  readonly card?: { readonly type: 'raw'; readonly data: FeishuCardDocument };
  /** 仅内部控制使用（例如空表单校验失败不计入幂等去重）；返回给飞书 SDK 前会被自动剥离。 */
  readonly skipIdempotency?: boolean;
}

export interface FeishuCardActionContext {
  readonly openId: string;
  readonly chatId?: string;
  readonly messageId?: string;
  readonly formValue?: Record<string, unknown>;
}

export interface FeishuWsHandlers {
  readonly onMessage: (event: FeishuInboundEvent) => Promise<void> | void;
  readonly onCardAction: (event: FeishuCardTriggerEvent) => Promise<FeishuCardActionResponse | void> | FeishuCardActionResponse | void;
  readonly onConnectionChange: (connected: boolean) => void;
  readonly onError: (error: unknown) => void;
}

export interface FeishuWsClientHandle {
  start(handlers: FeishuWsHandlers): Promise<void>;
  close(): Promise<void> | void;
  isConnected(): boolean;
}

export type FeishuWsFactory = (config: ResolvedFeishuConfig) => FeishuWsClientHandle;

export interface FeishuBridgeDeps {
  readonly pi: ExtensionAPI;
  readonly config: ResolvedFeishuConfig;
  readonly client: FeishuClient;
  readonly inboxDir: string;
  readonly wsFactory?: FeishuWsFactory;
  readonly findTaskByOriginRoot?: (channel: 'feishu', rootMessageId: string) => SimpleDispatchTask | undefined;
  readonly formatWorkOverview?: () => string;
  readonly submitPiControl?: (
    kind: 'new' | 'restart',
    origin: ChannelOrigin,
    sendReply: (text: string) => Promise<void>,
  ) => Promise<{ ok: boolean; text?: string } | void>;
  readonly handleCardAction?: (
    payload: FeishuCardActionPayload,
    ctx: FeishuCardActionContext,
  ) => Promise<FeishuCardActionResponse | undefined>;
  readonly getPreemptForUserInput?: () => (() => void) | undefined;
  readonly isOtherChannelBusy?: () => boolean;
  readonly registerBridgeSilence?: (id: string, state: BridgeSilenceState) => () => void;
  readonly registerRelayAuthority?: (channel: 'feishu', provider: RelayAuthorityProvider) => () => void;
  readonly setActiveTurnOrigin?: (sessionId: string, origin: ChannelOrigin | undefined) => void;
  readonly onLog?: (message: string, error?: unknown) => void;
  readonly now?: () => number;
  readonly queuePollMs?: number;
  readonly maxBusyWaitMs?: number;
}

interface QueuedFeishuJob {
  readonly messageId: string;
  readonly chatId: string;
  readonly chatType: string;
  readonly rootId: string;
  readonly parentId: string;
  readonly threadId: string;
  readonly openId: string;
  readonly text: string;
  readonly parsed: ParsedFeishuInbound;
  readonly receivedAt: number;
}

interface ActiveFeishuTurn {
  readonly job: QueuedFeishuJob;
  readonly sessionId: string;
  readonly stream: FeishuCardStream;
  readonly origin: ChannelOrigin;
  ticket?: ForeignTurnTicket;
  delta: string;
  finalText: string;
  aborted: boolean;
  settled: boolean;
  resolveTurn: () => void;
}

/** 检查指定会话当前是否处于后台 Relay 内部控制回合。 */
function isInternalTurnForSession(sessionId?: string): boolean {
  return Boolean(sessionId && internalTurnActive(sessionId));
}

/** 探测其他已持有在线通道（如 Telegram）当前是否正占用活跃前台回合（离线通道不阻拦飞书）。 */
function defaultIsOtherChannelBusy(): boolean {
  try {
    return listHeldRelayAuthorities().some((auth) => auth.channel !== 'feishu' && auth.idle === false);
  } catch {
    return false;
  }
}

/** 从 Pi assistant message 中提取纯文本内容。 */
function extractAssistantText(message: unknown): string {
  if (!message || typeof message !== 'object') return '';
  const msg = message as { role?: unknown; content?: unknown };
  if (msg.role !== 'assistant') return '';
  if (typeof msg.content === 'string') return msg.content;
  if (!Array.isArray(msg.content)) return '';
  const parts: string[] = [];
  for (const block of msg.content) {
    if (block && typeof block === 'object' && (block as { type?: unknown }).type === 'text' && typeof (block as { text?: unknown }).text === 'string') {
      parts.push((block as { text: string }).text);
    }
  }
  return parts.join('');
}

/**
 * 动态加载 `@larksuiteoapi/node-sdk`：
 * 先尝试正常包解析，再回退工作区 `vendor/pi-feishu-agent/node_modules`，离线未安装时返回明确错误而不硬崩。
 */
async function loadLarkSdk(): Promise<any> {
  const pkgName = '@larksuiteoapi/node-sdk';
  try {
    return await import(pkgName);
  } catch {
    const req = createRequire(import.meta.url);
    const vendorSdk = join(workspaceRoot(), 'vendor', 'pi-feishu-agent', 'node_modules', '@larksuiteoapi', 'node-sdk');
    if (existsSync(vendorSdk)) {
      return req(vendorSdk);
    }
    throw new Error('未找到 @larksuiteoapi/node-sdk 依赖，无法启动飞书长连接（可在离线测试中通过 wsFactory 注入模拟客户端）');
  }
}

/**
 * 将 `@larksuiteoapi/node-sdk` 内部 `LoggerProxy` 传入的参数格式化为单行文本。
 * SDK 的 `LoggerProxy` 会把原始参数包成单元素数组再传给自定义 logger，且默认实现会直接
 * `console.log('[error]:', ...)` 写裸 stdout 破坏 Pi TUI，因此必须接管并收口到桥接日志回调。
 */
function formatLarkSdkLogArgs(args: unknown[]): string {
  const flat = args.length === 1 && Array.isArray(args[0]) ? args[0] : args;
  return flat
    .map((item) => {
      if (item instanceof Error) return item.message;
      if (typeof item === 'string') return item;
      try {
        return JSON.stringify(item);
      } catch {
        return String(item);
      }
    })
    .join(' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

/** 构造接管飞书 SDK 输出的自定义 logger：仅将 error/warn 转给桥接日志，禁止裸写 console。 */
function createLarkSdkLogger(log: (message: string, error?: unknown) => void) {
  return {
    error: (...args: unknown[]) => {
      const text = formatLarkSdkLogArgs(args);
      if (text) log(`[feishu-ws] error: ${text}`);
    },
    warn: (...args: unknown[]) => {
      const text = formatLarkSdkLogArgs(args);
      if (text) log(`[feishu-ws] warn: ${text}`);
    },
    info: () => {},
    debug: () => {},
    trace: () => {},
  };
}

/**
 * 生产默认飞书 WebSocket 长连接客户端工厂。
 * 附带 CONNECTING 态 `terminate()` 防崩溃保护，防止重连或关闭时 ws 抛出未捕获异常杀掉主 Pi。
 */
export function createLarkWsFactory(
  log: (message: string, error?: unknown) => void = () => {},
  loadSdk = loadLarkSdk,
): FeishuWsFactory {
  return (config) => {
    let wsClient: any;
    let connected = false;
    let closed = false;
    let onConnectionChange: FeishuWsHandlers['onConnectionChange'] | undefined;
    const sdkLogger = createLarkSdkLogger(log);

    const setConnected = (online: boolean): void => {
      if ((closed && online) || connected === online) return;
      connected = online;
      onConnectionChange?.(online);
    };

    return {
      isConnected: () => !closed && connected && (
        typeof wsClient?.getConnectionStatus !== 'function' || wsClient.getConnectionStatus()?.state === 'connected'
      ),
      async start(handlers) {
        const lark = await loadSdk();
        if (closed) return;
        onConnectionChange = handlers.onConnectionChange;
        const isLark = config.policy.platform === 'lark';
        const domain = config.openBaseUrl !== 'https://open.feishu.cn' && config.openBaseUrl !== 'https://open.larksuite.com'
          ? config.openBaseUrl
          : (isLark ? lark.Domain.Lark : lark.Domain.Feishu);

        const dispatcher = new lark.EventDispatcher({
          verificationToken: config.credentials.verificationToken || undefined,
          encryptKey: config.credentials.encryptKey || undefined,
          loggerLevel: lark.LoggerLevel?.warn ?? lark.LoggerLevel?.info,
          logger: sdkLogger,
        }).register({
          'im.message.receive_v1': async (data: FeishuInboundEvent) => {
            await handlers.onMessage(data);
          },
          'card.action.trigger': async (data: FeishuCardTriggerEvent) => {
            return await handlers.onCardAction(data);
          },
        });

        wsClient = new lark.WSClient({
          appId: config.credentials.appId,
          appSecret: config.credentials.appSecret,
          domain,
          loggerLevel: lark.LoggerLevel?.warn ?? lark.LoggerLevel?.info,
          logger: sdkLogger,
          autoReconnect: true,
          handshakeTimeoutMs: 15_000,
          // SDK 在重连成功回调返回后才清除内部连接中标志，查询连接状态时再核对 SDK。
          onReady: () => setConnected(true),
          onReconnecting: () => setConnected(false),
          onReconnected: () => setConnected(true),
          onError: (err: unknown) => {
            setConnected(false);
            handlers.onError(err);
          },
        });

        await wsClient.start({ eventDispatcher: dispatcher });
      },
      close() {
        if (closed) return;
        closed = true;
        if (!wsClient) return;
        try {
          try {
            setConnected(false);
            // SDK 强制关闭 CONNECTING(0) 套接字时会触发 error，先安装监听器以免主 Pi 崩溃。
            const rawWs = wsClient.wsConfig?.getWSInstance?.() ?? wsClient.wsInstance ?? wsClient._ws ?? wsClient.ws;
            if (rawWs?.readyState === 0) rawWs.on?.('error', () => {});
          } finally {
            // 由 SDK 停止重连定时器并关闭底层套接字。
            wsClient.close?.({ force: true });
          }
        } catch (error) {
          log('[feishu-ws] 关闭长连接时忽略非致命异常', error);
        }
      },
    };
  };
}

/** 判定当前进程是否应启动内嵌飞书桥接（仅主实例 + mode=embedded + 凭据齐全）。 */
export function shouldStartFeishuBridge(background: boolean, config: ResolvedFeishuConfig): boolean {
  return background && config.policy.mode === 'embedded' && config.configured;
}

export class FeishuBridge {
  readonly #deps: FeishuBridgeDeps;
  readonly #now: () => number;
  readonly #queuePollMs: number;
  readonly #maxBusyWaitMs: number;
  readonly #generation = randomUUID();
  readonly #seenMessages = new Set<string>();
  readonly #processedActions = new Set<string>();
  readonly #queue: QueuedFeishuJob[] = [];
  readonly #piDisposers: Array<() => void> = [];

  #wsHandle: FeishuWsClientHandle | undefined;
  #silenceDispose: (() => void) | undefined;
  #authorityDispose: (() => void) | undefined;
  #sessionCtx: ExtensionContext | undefined;
  #activeTurn: ActiveFeishuTurn | undefined;
  #started = false;
  #disposed = false;
  #connected = false;
  #draining = false;
  #dispatching = false;
  #epoch = 0;
  #boundOwnerOpenId: string;
  #lastChatId: string;

  constructor(deps: FeishuBridgeDeps) {
    this.#deps = deps;
    this.#now = deps.now ?? (() => Date.now());
    this.#queuePollMs = deps.queuePollMs ?? 150;
    this.#maxBusyWaitMs = deps.maxBusyWaitMs ?? 120_000;
    this.#boundOwnerOpenId = deps.config.ownerOpenId;
    this.#lastChatId = deps.config.topicGroupChatId || deps.config.allowedChatIds[0] || '';
  }

  #log(message: string, error?: unknown): void {
    try { this.#deps.onLog?.(message, error); } catch { /* 日志不能中断桥接 */ }
  }

  get isStarted(): boolean {
    return this.#started && !this.#disposed;
  }

  get isConnected(): boolean {
    return this.#started && !this.#disposed && this.#connected && this.#wsHandle?.isConnected() === true;
  }

  get lastChatId(): string | undefined {
    return this.#lastChatId || undefined;
  }

  /** 输出符合 workbench-health 白名单的飞书健康快照（绝不含 chatId/openId/secret/token）。 */
  healthSnapshot(): FeishuHealthSnapshot {
    const mode = this.#deps.config.policy.mode;
    const configured = this.#deps.config.configured;
    if (mode !== 'embedded') {
      return { configured, mode: 'off', ownership: 'absent', transport: 'unverified' };
    }
    const connected = this.isConnected;
    const held = connected && Boolean(this.#sessionCtx?.sessionManager.getSessionId());
    return {
      configured,
      mode: 'embedded',
      ownership: held ? 'held' : 'absent',
      transport: this.#started ? (connected ? 'connected' : 'disconnected') : 'unverified',
    };
  }

  /** 生成当前飞书通道的 RelayChannelAuthority（断线或未附着会话时返回 undefined）。 */
  relayAuthority(): RelayChannelAuthority | undefined {
    if (!this.isConnected || !this.#sessionCtx) return undefined;
    const sessionId = this.#sessionCtx.sessionManager.getSessionId();
    if (!sessionId) return undefined;
    const idle =
      !this.#activeTurn &&
      !this.#dispatching &&
      this.#queue.length === 0 &&
      this.#sessionCtx.isIdle() &&
      !this.#sessionCtx.hasPendingMessages();
    const leafId = (this.#sessionCtx.sessionManager as { getLeafId?: () => string | undefined }).getLeafId?.();
    return {
      channel: 'feishu',
      pid: process.pid,
      profile: 'default',
      sessionId,
      generation: this.#generation,
      epoch: this.#epoch,
      ...(leafId ? { leafId } : {}),
      targetKey: 'feishu:default',
      idle,
    };
  }

  /**
   * 在 `session_start`（且在 `registerRelay()` 之前）绑定当前会话上下文并确保静默与 Relay 权威已就位。
   */
  attachSession(ctx: ExtensionContext): void {
    this.#sessionCtx = ctx;
    this.#epoch += 1;
    this.#ensureAuthorityRegistered();
    if (this.#started) this.#syncStatusBar(this.#connected);
  }

  #ensureAuthorityRegistered(): void {
    if (!this.#silenceDispose) {
      const regSilence = this.#deps.registerBridgeSilence ?? registerCanonicalBridgeSilence;
      this.#silenceDispose = regSilence('feishu', { loaded: true, silent: true });
    }
    if (!this.#authorityDispose) {
      const regAuth = this.#deps.registerRelayAuthority ?? registerCanonicalRelayAuthority;
      this.#authorityDispose = regAuth('feishu', () => this.relayAuthority());
    }
  }

  /** 将飞书连接态同步到 Pi TUI 底部状态栏，避免用裸终端日志提示断连/恢复。 */
  #syncStatusBar(online: boolean | undefined): void {
    const ctx = this.#sessionCtx;
    if (!ctx?.hasUI) return;
    try {
      ctx.ui.setStatus(
        'feishu-bridge',
        online === undefined ? undefined : (online ? 'feishu connected' : 'feishu reconnecting'),
      );
    } catch { /* 状态栏更新失败不影响桥接权威与重连 */ }
  }

  #setConnected(online: boolean): void {
    if (this.#disposed || this.#connected === online) return;
    this.#connected = online;
    this.#epoch += 1;
    this.#log(`[feishu-bridge] connection=${online ? 'connected' : 'disconnected'}`);
    this.#syncStatusBar(online);
  }

  /** 注册 Pi 生命周期监听与 Telegram 工具拦截护栏，并启动飞书长连接。 */
  async start(): Promise<void> {
    if (this.#started || this.#disposed) return;
    if (this.#deps.config.policy.mode !== 'embedded') return;
    if (!this.#deps.config.configured) {
      this.#log('[feishu-bridge] feishu.mode=embedded 但缺少 appId/appSecret，跳过启动');
      return;
    }

    this.#started = true;
    // 必须在启动 WS 与 registerRelay 之前先登记静默态与 Relay 权威
    this.#ensureAuthorityRegistered();
    this.#installPiHooks();

    const factory = this.#deps.wsFactory ?? createLarkWsFactory((m, e) => this.#log(m, e));
    const wsHandle = factory(this.#deps.config);
    this.#wsHandle = wsHandle;
    try {
      await wsHandle.start({
        onMessage: (event) => this.handleInboundEvent(event),
        onCardAction: (event) => this.handleCardActionEvent(event),
        onConnectionChange: (online) => this.#setConnected(online),
        onError: (err) => {
          this.#log('[feishu-bridge] ws error', err);
        },
      });
      if (!this.#disposed) this.#setConnected(wsHandle.isConnected());
    } catch (error) {
      if (this.#disposed) return;
      this.#setConnected(false);
      this.#log('[feishu-bridge] 启动飞书长连接失败（保留配置待排查，不阻断主 Pi）', error);
    }
  }

  /** 优雅关闭飞书桥接，解绑全部 Pi 监听器、静默标志与 Relay 权威。 */
  async dispose(): Promise<void> {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#started = false;
    this.#connected = false;
    this.#queue.length = 0;

    if (this.#activeTurn && !this.#activeTurn.settled) {
      const turn = this.#activeTurn;
      turn.settled = true;
      this.#activeTurn = undefined;
      const setOrigin = this.#deps.setActiveTurnOrigin ?? setCanonicalActiveTurnOrigin;
      setOrigin(turn.sessionId, undefined);
      if (turn.ticket) {
        // 同步回收未结算的外来回合票据，防止 getActiveTurnOrigin 回退或阻塞其他通道队列
        const foreignPort = getForeignChannelPort();
        try {
          foreignPort?.finish(turn.sessionId, turn.ticket, new Error('feishu bridge disposed'));
        } catch { /* ignore */ }
      }
      turn.resolveTurn();
    }
    this.#dispatching = false;

    for (const stop of this.#piDisposers.splice(0).reverse()) {
      try { stop(); } catch { /* ignore */ }
    }
    try { this.#authorityDispose?.(); } catch { /* ignore */ }
    this.#authorityDispose = undefined;
    try { this.#silenceDispose?.(); } catch { /* ignore */ }
    this.#silenceDispose = undefined;

    if (this.#wsHandle) {
      try { await this.#wsHandle.close(); } catch (error) { this.#log('[feishu-bridge] close ws failed', error); }
      this.#wsHandle = undefined;
    }
    this.#syncStatusBar(undefined);
  }

  #installPiHooks(): void {
    const pi = this.#deps.pi;
    const register = (dispose: unknown): void => {
      if (typeof dispose === 'function') this.#piDisposers.push(dispose as () => void);
    };

    // 1. 飞书回合激活时严禁调用 4 个 Telegram 外发工具，杜绝模型跨渠道串台
    register(pi.on('tool_call', (event, ctx) => {
      if (!BLOCKED_TELEGRAM_TOOLS.has(event.toolName)) return;
      const sid = ctx?.sessionManager?.getSessionId?.() ?? this.#sessionCtx?.sessionManager.getSessionId();
      const foreignPort = getForeignChannelPort();
      if (foreignPort?.isActive(sid) || (this.#activeTurn && (!sid || this.#activeTurn.sessionId === sid))) {
        return {
          block: true,
          reason: '当前为飞书发起的前台回合，禁止调用 Telegram 外发工具，请直接回复或使用通用交付工具。',
        };
      }
      return;
    }));

    // 2. 仅在当前存在飞书活跃回合且非内部 Relay 回合时驱动飞书流式卡片
    const currentOwnedTurn = (ctx?: ExtensionContext): ActiveFeishuTurn | undefined => {
      const turn = this.#activeTurn;
      if (!turn || turn.settled) return undefined;
      const sid = ctx?.sessionManager?.getSessionId?.() ?? turn.sessionId;
      if (isInternalTurnForSession(sid)) return undefined;
      const foreignPort = getForeignChannelPort();
      if (foreignPort && !foreignPort.isActive(sid)) return undefined;
      return turn.sessionId === sid ? turn : undefined;
    };

    register(pi.on('message_start', (event, ctx) => {
      const turn = currentOwnedTurn(ctx);
      if (!turn) return;
      if ((event.message as { role?: string } | undefined)?.role === 'assistant') {
        turn.delta = '';
        turn.stream.resetAssistantText();
      }
    }));

    register(pi.on('message_update', (event, ctx) => {
      const turn = currentOwnedTurn(ctx);
      if (!turn) return;
      const delta = event.assistantMessageEvent as { type?: string; delta?: string } | undefined;
      if (delta?.type === 'thinking_delta') {
        turn.stream.onThinking();
      } else if (delta?.type === 'text_delta') {
        turn.delta += delta.delta ?? '';
        turn.stream.onTextDelta(turn.delta);
      }
    }));

    register(pi.on('message_end', (event, ctx) => {
      const turn = currentOwnedTurn(ctx);
      if (!turn) return;
      const text = extractAssistantText(event.message);
      if (text.trim()) {
        turn.finalText = text;
      }
    }));

    register(pi.on('tool_execution_start', (event, ctx) => {
      const turn = currentOwnedTurn(ctx);
      if (!turn) return;
      turn.stream.onToolStart({
        toolCallId: event.toolCallId,
        name: event.toolName,
        detail: summarizeToolArgs(event.toolName, event.args),
      });
    }));

    register(pi.on('tool_execution_end', (event, ctx) => {
      const turn = currentOwnedTurn(ctx);
      if (!turn) return;
      turn.stream.onToolEnd({
        toolCallId: event.toolCallId,
        name: event.toolName,
        isError: Boolean(event.isError),
      });
    }));

    register(pi.on('agent_settled', (event, ctx) => {
      const turn = currentOwnedTurn(ctx);
      if (!turn) return;
      if (event.aborted) turn.aborted = true;
    }));
  }

  /** 单用户鉴权：已配置 ownerOpenId 时严格仅放行该用户；否则允许配置白名单。 */
  #isAuthorized(senderOpenId: string, chatId: string): boolean {
    if (this.#boundOwnerOpenId) {
      return Boolean(senderOpenId) && senderOpenId === this.#boundOwnerOpenId;
    }
    const { allowedOpenIds, allowedChatIds } = this.#deps.config;
    if (allowedOpenIds.length > 0 || allowedChatIds.length > 0) {
      return (Boolean(senderOpenId) && allowedOpenIds.includes(senderOpenId))
        || (Boolean(chatId) && allowedChatIds.includes(chatId));
    }
    return false;
  }

  /** 处理一条飞书入站消息事件（`im.message.receive_v1`）。 */
  async handleInboundEvent(event: FeishuInboundEvent): Promise<void> {
    if (this.#disposed) return;
    const msg = event?.message;
    const messageId = String(msg?.message_id ?? '').trim();
    const chatId = String(msg?.chat_id ?? '').trim();
    if (!messageId || !chatId) return;

    if (this.#seenMessages.has(messageId)) return;
    this.#seenMessages.add(messageId);
    if (this.#seenMessages.size > 500) {
      const first = this.#seenMessages.values().next().value;
      if (first) this.#seenMessages.delete(first);
    }

    const senderOpenId = String(event?.sender?.sender_id?.open_id ?? '').trim();
    const rootId = String(msg?.root_id ?? '').trim();
    const parentId = String(msg?.parent_id ?? '').trim();
    const threadId = String(msg?.thread_id ?? '').trim();
    const chatType = String(msg?.chat_type ?? '').trim();
    const parsed = parseInboundMessage(event as Record<string, any>);
    const text = parsed.text;
    const hasMedia = Boolean(parsed.images.length || parsed.files.length);

    // 首次绑定：仅当尚未锁定 ownerOpenId 且携带有效配对码时允许绑定
    const pairMatch = !hasMedia ? text.match(/^\/pair\s+([a-z0-9_-]+)$/iu) : null;
    if (pairMatch && !this.#boundOwnerOpenId && this.#deps.config.credentials.pairingCode && pairMatch[1] === this.#deps.config.credentials.pairingCode) {
      if (!senderOpenId) {
        await this.#safeReplyCard(messageId, chatId, '配对失败', 'warning', '未能识别发送者 open_id，无法完成个人绑定。');
        return;
      }
      this.#boundOwnerOpenId = senderOpenId;
      this.#lastChatId = chatId;
      await this.#safeReplyCard(
        messageId,
        chatId,
        '配对成功',
        'done',
        '当前飞书账号已绑定为本工作台唯一授权使用者（仅限当前运行期；如需持久化请将 `ownerOpenId` 写入 `config/workbench.json`）。',
      );
      return;
    }

    if (!this.#isAuthorized(senderOpenId, chatId)) {
      this.#log(`[feishu-bridge] rejected unauthorized sender (hasOpenId=${Boolean(senderOpenId)})`);
      await this.#safeReplyCard(
        messageId,
        chatId,
        '未授权访问',
        'warning',
        '当前飞书账号未在个人白名单中。请在 `config/workbench.json` 配置 `feishu.ownerOpenId`，或在首次部署时发送 `/pair <配对码>` 完成绑定。',
      );
      return;
    }

    this.#lastChatId = chatId;

    if (parsed.unsupported || (!text && !hasMedia)) {
      await this.#safeReplyCard(
        messageId,
        chatId,
        '暂不支持的消息类型',
        'warning',
        `收到类型为 \`${parsed.messageType || 'unknown'}\` 的消息，目前支持文本、图片、文件及图文富文本。`,
      );
      return;
    }

    const job: QueuedFeishuJob = {
      messageId,
      chatId,
      chatType,
      rootId,
      parentId,
      threadId,
      openId: senderOpenId,
      text,
      parsed,
      receivedAt: this.#now(),
    };

    // 5 个高频斜杠命令直接路由，避免被普通对话队列阻塞
    if (!hasMedia && text.startsWith('/')) {
      const handled = await this.#tryHandleSlashCommand(job);
      if (handled) return;
    }

    this.#queue.push(job);
    void this.#drainQueue();
  }

  /** 处理 5 个高频斜杠命令：`/work`、`/abort`、`/new`、`/restart`、`/model`。 */
  async #tryHandleSlashCommand(job: QueuedFeishuJob): Promise<boolean> {
    const trimmed = job.text.trim();
    const match = trimmed.match(/^\/(work|abort|new|restart|model)(?:\s+([\s\S]+))?$/iu);
    if (!match) return false;
    const cmd = match[1]!.toLowerCase();
    const arg = (match[2] ?? '').trim();
    const origin: ChannelOrigin = {
      channel: 'feishu',
      target: {
        chatId: job.chatId,
        rootMessageId: job.rootId || job.messageId,
        ...(job.threadId ? { threadId: job.threadId } : {}),
        ...(job.openId ? { openId: job.openId } : {}),
      },
    };

    if (cmd === 'work') {
      const overview = this.#deps.formatWorkOverview?.() ?? '暂无进行中的派活任务。';
      await this.#safeReplyCard(job.messageId, job.chatId, '工作台任务面板', 'info', overview);
      return true;
    }

    if (cmd === 'abort') {
      // 必须先抢占挂起/活跃 Relay，再中止当前回合
      this.#deps.getPreemptForUserInput?.()?.();
      if (this.#activeTurn) {
        this.#activeTurn.aborted = true;
      }
      try {
        this.#sessionCtx?.abort();
      } catch (error) {
        this.#log('[feishu-bridge] /abort failed', error);
      }
      await this.#safeReplyCard(
        job.messageId,
        job.chatId,
        '已发送中止信号',
        'aborted',
        '已抢占后台唤醒并向主 Pi 当前回合发送中止请求。',
      );
      return true;
    }

    if (cmd === 'new' || cmd === 'restart') {
      this.#deps.getPreemptForUserInput?.()?.();
      if (!this.#deps.submitPiControl) {
        await this.#safeReplyCard(
          job.messageId,
          job.chatId,
          cmd === 'new' ? '新建会话不可用' : '重启主 Pi 不可用',
          'warning',
          '当前主 Pi 未接入监督器会话控制接口（pi-control），无法从飞书执行该命令。',
        );
        return true;
      }
      const cardTitle = cmd === 'new' ? '新建空白会话' : '重启主 Pi';
      let replyAttempted = false;
      try {
        await this.#deps.submitPiControl(cmd, origin, async (text) => {
          replyAttempted = true;
          // 必须把真实飞书卡片发送 Promise 透传给 piControl.submitFromChannel，失败时上抛，
          // 确保 replyPending 护栏在受理卡送达前挡住 ctx.shutdown()，发卡失败时触发 admission_reply_failed 中止。
          const card = buildStatusCard({ title: cardTitle, status: 'info', markdown: text });
          await this.#deps.client.sendCard({ chatId: job.chatId, rootMessageId: job.messageId }, card);
        });
      } catch (error) {
        this.#log(`[feishu-bridge] /${cmd} submitPiControl failed`, error);
        if (!replyAttempted) {
          await this.#safeReplyCard(
            job.messageId,
            job.chatId,
            cmd === 'new' ? '新建会话被拒绝' : '重启被拒绝',
            'error',
            error instanceof Error ? error.message : String(error),
          );
        }
      }
      return true;
    }

    if (cmd === 'model') {
      await this.#handleModelCommand(job, arg);
      return true;
    }

    return false;
  }

  async #handleModelCommand(job: QueuedFeishuJob, arg: string): Promise<void> {
    const ctx = this.#sessionCtx;
    const currentModel = ctx?.model ? `${ctx.model.provider}/${ctx.model.id}` : '未知（未附着会话）';
    const thinking = ctx?.thinkingLevel ?? this.#deps.pi.getThinkingLevel?.() ?? 'default';
    const scoped = ctx?.scopedModels ?? [];

    if (!arg) {
      const lines = [
        `- **当前模型**：\`${currentModel}\``,
        `- **思考档位**：\`${thinking}\``,
      ];
      if (scoped.length > 0) {
        lines.push('', '**可用模型（enabledModels）**：');
        for (const entry of scoped.slice(0, 12)) {
          const id = `${entry.model.provider}/${entry.model.id}`;
          lines.push(`- \`${id}\`${entry.thinkingLevel ? ` (${entry.thinkingLevel})` : ''}`);
        }
        lines.push('', '发送 `/model <模型名>` 即可切换。');
      }
      await this.#safeReplyCard(job.messageId, job.chatId, '当前模型配置', 'info', lines.join('\n'));
      return;
    }

    if (!ctx) {
      await this.#safeReplyCard(job.messageId, job.chatId, '切换模型失败', 'error', '主会话尚未就绪，暂不能切换模型。');
      return;
    }

    const candidates = scoped.length > 0
      ? scoped.map((item) => item.model)
      : (ctx.modelRegistry?.getAvailable?.() ?? []);
    const needle = arg.toLowerCase();
    const exact = candidates.find((m) => `${m.provider}/${m.id}`.toLowerCase() === needle || m.id.toLowerCase() === needle);
    const fuzzy = exact
      ? [exact]
      : candidates.filter((m) => `${m.provider}/${m.id}`.toLowerCase().includes(needle));

    if (fuzzy.length === 0) {
      await this.#safeReplyCard(
        job.messageId,
        job.chatId,
        '未找到目标模型',
        'warning',
        `在可用模型列表中未匹配到 \`${arg}\`。请发送 \`/model\` 查看当前可用模型。`,
      );
      return;
    }
    if (fuzzy.length > 1) {
      await this.#safeReplyCard(
        job.messageId,
        job.chatId,
        '模型名称存在歧义',
        'warning',
        `\`${arg}\` 匹配到多个模型：${fuzzy.slice(0, 6).map((m) => `\`${m.provider}/${m.id}\``).join('、')}，请写更完整名称。`,
      );
      return;
    }

    const targetModel = fuzzy[0]!;
    const ok = await this.#deps.pi.setModel(targetModel);
    if (!ok) {
      await this.#safeReplyCard(
        job.messageId,
        job.chatId,
        '切换模型失败',
        'error',
        `模型 \`${targetModel.provider}/${targetModel.id}\` 切换未生效（可能缺少对应 API 凭据）。`,
      );
      return;
    }
    await this.#safeReplyCard(
      job.messageId,
      job.chatId,
      '模型已切换',
      'done',
      `当前会话模型已切换为 \`${targetModel.provider}/${targetModel.id}\`。`,
    );
  }

  /** 处理飞书卡片按钮回调（`card.action.trigger`）：先验单用户鉴权，再按载荷幂等分发。 */
  async handleCardActionEvent(event: FeishuCardTriggerEvent): Promise<FeishuCardActionResponse> {
    if (this.#disposed) {
      return { toast: { type: 'warning', content: '工作台已停止，按钮已失效。' } };
    }
    const openId = String(event?.operator?.open_id ?? '').trim();
    const chatId = String(event?.context?.open_chat_id ?? '').trim();
    const messageId = String(event?.context?.open_message_id ?? '').trim();

    if (!this.#isAuthorized(openId, chatId)) {
      return { toast: { type: 'error', content: '无权操作该工作台卡片。' } };
    }

    const payload = parseCardAction(event?.action?.value);
    if (!payload) {
      return { toast: { type: 'warning', content: '无效或已过期的卡片动作。' } };
    }

    // 幂等保护：状态变更类动作只允许消费一次；只读 view_progress 允许重复查看；返工/确认按卡片 messageId 隔离
    const isReadOnly = payload.ns === 'sd' && payload.action === 'view_progress';
    const idemKey = cardActionIdempotencyKey(payload, messageId);
    if (!isReadOnly && this.#processedActions.has(idemKey)) {
      return { toast: { type: 'info', content: '该操作已处理，无需重复点击。' } };
    }

    if (!this.#deps.handleCardAction) {
      return { toast: { type: 'info', content: '当前版本暂未启用该卡片按钮回调，请在话题内直接回复文字。' } };
    }

    const rawForm = event?.action?.form_value;
    const formValue = rawForm && typeof rawForm === 'object' && !Array.isArray(rawForm)
      ? rawForm
      : undefined;

    try {
      const response = await this.#deps.handleCardAction(payload, {
        openId,
        ...(chatId ? { chatId } : {}),
        ...(messageId ? { messageId } : {}),
        ...(formValue ? { formValue } : {}),
      });
      if (!isReadOnly && !response?.skipIdempotency) {
        this.#processedActions.add(idemKey);
        if (this.#processedActions.size > 1000) {
          const oldest = this.#processedActions.values().next().value;
          if (oldest) this.#processedActions.delete(oldest);
        }
      }
      if (!response) return { toast: { type: 'success', content: '已收到操作。' } };
      // 返回给飞书回调协议前剥离内部 skipIdempotency 字段，仅保留标准 toast / card
      return {
        ...(response.toast ? { toast: response.toast } : {}),
        ...(response.card ? { card: response.card } : {}),
      };
    } catch (error) {
      this.#log('[feishu-bridge] card action failed', error);
      return {
        toast: {
          type: 'error',
          content: error instanceof Error ? error.message.slice(0, 80) : '卡片操作失败，请稍后重试。',
        },
      };
    }
  }

  async #drainQueue(): Promise<void> {
    if (this.#draining) return;
    this.#draining = true;
    try {
      while (!this.#disposed && this.#queue.length > 0) {
        const job = this.#queue.shift()!;
        try {
          await this.#runFeishuTurn(job);
        } catch (error) {
          this.#log('[feishu-bridge] turn execution error', error);
        }
      }
    } finally {
      this.#draining = false;
    }
  }

  /**
   * 派发单个飞书用户回合到主 Pi：
   * 1. 先显式抢占 Relay（`preemptForUserInput`）；
   * 2. 若 Telegram 或当前会话正忙则排队退避，严禁 steer/followUp 混入 Telegram 回合；
   * 3. 绑定 `ForeignTurnTicket` Object-Capability + `ACTIVE_TURN_ORIGIN_KEY`，调用 `pi.sendUserMessage(content)`；
   * 4. 流式渲染主 Pi 正文并在 `onSettled` / `onFail` 确定性定稿卡片。
   */
  async #runFeishuTurn(job: QueuedFeishuJob): Promise<void> {
    const ctx = this.#sessionCtx;
    if (!ctx) {
      await this.#safeReplyCard(job.messageId, job.chatId, '主会话未就绪', 'warning', '主 Pi 正在初始化，请稍后再试。');
      return;
    }

    const foreignPort = getForeignChannelPort();
    if (!foreignPort) {
      await this.#safeReplyCard(
        job.messageId,
        job.chatId,
        '通道隔离未就绪',
        'error',
        '进程内 ForeignChannelPort 未安装，为防止跨渠道串台已拒绝派发本轮消息。',
      );
      return;
    }

    // 1. 飞书用户输入优先：立即抢占挂起的后台 Relay 唤醒
    this.#deps.getPreemptForUserInput?.()?.();

    const waitStart = this.#now();
    const otherBusy = this.#deps.isOtherChannelBusy ?? defaultIsOtherChannelBusy;
    const waitUntilIdle = async (): Promise<boolean> => {
      while (!this.#disposed) {
        const sid = ctx.sessionManager.getSessionId();
        const busy = !ctx.isIdle() || ctx.hasPendingMessages() || otherBusy() || isInternalTurnForSession(sid);
        if (!busy) return true;
        if (this.#now() - waitStart >= this.#maxBusyWaitMs) return false;
        await sleep(this.#queuePollMs);
      }
      return false;
    };

    // 2. 等待会话与 Telegram 回合完全空闲（绝不与活跃 Telegram 回合重叠）
    if (!(await waitUntilIdle())) {
      if (!this.#disposed) {
        await this.#safeReplyCard(
          job.messageId,
          job.chatId,
          '等待主会话空闲超时',
          'warning',
          '主 Pi 当前持续忙碌，为避免跨渠道回合重叠已取消本条派发，请稍后重试或发送 `/abort`。',
        );
      }
      return;
    }

    // 立即置位 #dispatching = true，确保建卡与下载附件 I/O 期间 relayAuthority('feishu').idle === false，
    // 防止后台 Relay 在漫长网络 I/O 窗口插队。
    this.#dispatching = true;
    let handedOffToTurn = false;
    let stream: FeishuCardStream | undefined;

    try {
      // 再次抢占，防止等待间隙 Relay 刚准备注入
      this.#deps.getPreemptForUserInput?.()?.();

      const sessionId = ctx.sessionManager.getSessionId();
      const rootMessageId = job.rootId || job.parentId || job.messageId;
      const origin: ChannelOrigin = {
        channel: 'feishu',
        target: {
          chatId: job.chatId,
          rootMessageId,
          ...(job.threadId ? { threadId: job.threadId } : {}),
          ...(job.openId ? { openId: job.openId } : {}),
        },
      };

      // 3. 反查话题绑定任务上下文
      let boundTask: SimpleDispatchTask | undefined;
      if (this.#deps.findTaskByOriginRoot) {
        if (job.rootId) boundTask = this.#deps.findTaskByOriginRoot('feishu', job.rootId);
        if (!boundTask && job.parentId && job.parentId !== job.rootId) {
          boundTask = this.#deps.findTaskByOriginRoot('feishu', job.parentId);
        }
      }

      // 4. 启动流式卡片并拉取入站图片/文件附件
      stream = new FeishuCardStream({
        client: this.#deps.client,
        target: { chatId: job.chatId, rootMessageId: job.messageId, ...(job.threadId ? { threadId: job.threadId } : {}) },
        title: 'Pi 工作台',
        modelLabel: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : '',
        now: this.#now,
      });
      void this.#deps.client.addTypingReaction(job.messageId);
      await stream.ensureStarted();

      const downloaded = await downloadInboundAttachments({
        downloadResource: (params) => this.#deps.client.downloadMessageResource(params),
        messageId: job.messageId,
        parsed: job.parsed,
        inboxDir: this.#deps.inboxDir,
      });

      if (!job.text && !downloaded.savedImages.length && !downloaded.savedFiles.length && downloaded.errors.length) {
        await stream.finalize({
          status: 'error',
          text: `无法读取你发送的附件：\n${downloaded.errors.map((e) => `- ${e}`).join('\n')}`,
        });
        void this.#deps.client.removeTypingReaction(job.messageId);
        return;
      }

      // 5. I/O 结束后在真正 sendUserMessage 前复检一次会话与其他通道忙碌态，防止并发入站撞上 Agent is already processing
      this.#deps.getPreemptForUserInput?.()?.();
      if (!(await waitUntilIdle())) {
        if (!this.#disposed) {
          await stream.finalize({
            status: 'error',
            text: '等待主会话空闲超时，为避免与并发回合冲突已取消本次派发，请稍后重试。',
          });
          void this.#deps.client.removeTypingReaction(job.messageId);
        }
        return;
      }

      const activeSessionId = ctx.sessionManager.getSessionId();
      const basePrompt = buildPromptWithAttachments(job.text, downloaded);
      const taskPrefix = boundTask
        ? `[飞书话题关联任务: task_id=${boundTask.id}, title=${boundTask.title}, status=${boundTask.status}, worker=${boundTask.workerName}(${boundTask.paneId})]\n\n`
        : '';
      const promptText = `${taskPrefix}${basePrompt}`;

      // 必须使用全新对象数组作为 content，供 WeakMap Object-Capability 精准一次性绑定
      const content: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }> = [
        { type: 'text', text: promptText },
        ...downloaded.promptImages,
      ];

      const setOrigin = this.#deps.setActiveTurnOrigin ?? setCanonicalActiveTurnOrigin;
      let resolveTurn!: () => void;
      const turnDone = new Promise<void>((resolve) => { resolveTurn = resolve; });
      const activeStream = stream;

      const turn: ActiveFeishuTurn = {
        job,
        sessionId: activeSessionId,
        stream: activeStream,
        origin,
        delta: '',
        finalText: '',
        aborted: false,
        settled: false,
        resolveTurn,
      };

      const finishTurn = async (outcome: 'settled' | 'failed', error?: unknown): Promise<void> => {
        if (turn.settled) return;
        turn.settled = true;
        if (this.#activeTurn === turn) this.#activeTurn = undefined;
        this.#dispatching = false;
        setOrigin(activeSessionId, undefined);
        try {
          if (outcome === 'failed') {
            await activeStream.finalize({
              status: 'error',
              text: `本轮派发失败：${error instanceof Error ? error.message : String(error ?? '未知错误')}`,
            });
          } else {
            const finalBody = turn.finalText || turn.delta || (turn.aborted ? '已按指令中止当前回合。' : '（已完成，无文本输出）');
            await activeStream.finalize({
              status: turn.aborted ? 'aborted' : 'done',
              text: finalBody,
            });
          }
        } catch (finalizeErr) {
          this.#log('[feishu-bridge] stream finalize failed', finalizeErr);
        } finally {
          void this.#deps.client.removeTypingReaction(job.messageId);
          resolveTurn();
        }
      };

      const ticket: ForeignTurnTicket = {
        channel: 'feishu',
        sessionId: activeSessionId,
        target: {
          chatId: job.chatId,
          rootMessageId,
          ...(job.threadId ? { threadId: job.threadId } : {}),
          ...(job.openId ? { openId: job.openId } : {}),
        },
        onStart: () => {
          setOrigin(activeSessionId, origin);
        },
        onFail: (err) => {
          void finishTurn('failed', err);
        },
        onSettled: () => {
          void finishTurn('settled');
        },
      };

      turn.ticket = ticket;
      this.#activeTurn = turn;
      handedOffToTurn = true;
      setOrigin(activeSessionId, origin);
      foreignPort.issue(content, ticket);

      try {
        this.#deps.pi.sendUserMessage(content);
      } catch (syncError) {
        foreignPort.finish(activeSessionId, ticket, syncError);
        await finishTurn('failed', syncError);
      }

      await turnDone;
    } finally {
      if (!handedOffToTurn) {
        this.#dispatching = false;
      }
    }
  }

  async #safeReplyCard(
    replyToMessageId: string,
    chatId: string,
    title: string,
    status: 'info' | 'done' | 'warning' | 'error' | 'aborted',
    markdown: string,
  ): Promise<void> {
    try {
      const card = buildStatusCard({ title, status, markdown });
      await this.#deps.client.sendCard({ chatId, rootMessageId: replyToMessageId }, card);
    } catch (error) {
      this.#log(`[feishu-bridge] reply card failed (${title})`, error);
    }
  }
}
