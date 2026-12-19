/** Local relay primitive. Exact runtime admission proves consumption; agent_start does not.
 * Production activation requires the matched core and Telegram bridge control handshake.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import type { RelayEvent, RelayInbox, RelayOwner } from "./relay-inbox.ts";
import {
  CONTROL_MESSAGE_KEY,
  RelayOwnerUnavailable,
  currentRelayAuthority,
  hasAnyRelayAuthorityProvider,
  installInternalControlPort,
  listHeldRelayAuthorities,
  listReadyRelayChannels,
  relayControlReady,
  sameRelayAuthority,
  setActiveTurnOrigin,
  type ChannelOrigin,
  type InternalCapability,
  type RelayChannelAuthority,
  type RelayChannelId,
} from './internal-control.ts';

/** The slice of a session context the relay needs. Kept small so a fake can stand in for tests. */
export interface RelayHost {
  isIdle(): boolean;
  hasPendingMessages(): boolean;
  sessionId(): string;
}

export interface RelayPollerOptions {
  readonly inbox: RelayInbox;
  readonly generation: string;
  readonly sendMessage: (message: { customType: string; content: string; display: boolean; details?: unknown }, options: { triggerTurn: boolean }) => void;
  readonly sendInternal?: (content: object, capability: InternalCapability, event: RelayEvent) => void;
  readonly appendEntry: (customType: string, data?: unknown) => void;
  /** Whether an event's subject is still live. Checked again after the claim, before injecting. */
  readonly isStillValid: (event: RelayEvent) => boolean;
  /** 后台扫描与领取可等待 OS 快照；unknown 表示证据暂时读不到，不能当作已失效。 */
  readonly isStillValidAsync?: (event: RelayEvent) => Promise<boolean | 'unknown'>;
  /** The instruction the main Pi receives for one event. */
  readonly render: (event: RelayEvent) => string;
  /** 业务事件可收窄内部回合工具权限，用户回合不受此策略影响。 */
  readonly allowTool?: (event: RelayEvent, toolName: string) => boolean;
  readonly intervalMs?: number;
  /** Quiet period after user input during which the relay stays out of the way. */
  readonly quietMs?: number;
  /** Maximum interval for observing the exact injected custom message. */
  readonly confirmWindowMs?: number;
  /** 所有权未就绪（提交前拒绝）后的退避间隔；默认覆盖桥接重载后重新获取锁的窗口。 */
  readonly ownerUnavailableBackoffMs?: number;
  readonly onLog?: (message: string, error?: unknown) => void;
  readonly onStatus?: (message: string) => void;
  readonly now?: () => number;
}

export const RELAY_MESSAGE_TYPE = "workbench-relay-event";
export const RELAY_RECEIPT_TYPE = "workbench-relay-consumed";
const DEFAULT_CONFIRM_WINDOW_MS = 30_000;
/** 热重载后桥接重新获取领导权锁通常需要 2 秒左右；留出余量，又不至于长时间压住事件。 */
const DEFAULT_OWNER_UNAVAILABLE_BACKOFF_MS = 5_000;

export class RelayPoller {
  readonly #options: RelayPollerOptions;
  readonly #now: () => number;
  readonly #log: (message: string, error?: unknown) => void;
  #host: RelayHost | undefined;
  #timer: NodeJS.Timeout | undefined;
  #lastUserInput = 0;
  #inflight: Promise<void> | undefined;
  #stopped = false;
  /** An injection whose turn has not been observed yet. One slot: one attempt at a time. */
  #pending: { eventId: string; token: string; at: number; sessionId: string; details: object; injectionAttempted:boolean } | undefined;
  #active: { eventId: string; owner: RelayOwner } | undefined;
  #controlTurn = false;
  #validateScope: (() => boolean) | undefined;
  #authorityEpoch = 0;

  constructor(options: RelayPollerOptions) {
    this.#options = options;
    this.#now = options.now ?? (() => Date.now());
    const sink = options.onLog ?? (() => {});
    // A sink that throws must not become an unhandled rejection from `tick()`.
    this.#log = (message, error) => { try { sink(message, error); } catch { /* not a failure path */ } };
  }

  /** Binds the relay to the live session. Called on session_start. */
  attach(host: RelayHost): void {
    this.revokeControl();
    this.#host = host;
    this.#stopped = false;
    if (this.#timer) return;
    const interval = Math.max(250, this.#options.intervalMs ?? 2_000);
    const timer = setInterval(() => void this.tick(), interval);
    timer.unref?.();
    this.#timer = timer;
    void this.tick();
  }

  detach(): void {
    this.revokeControl();
    this.#stopped = true;
    this.#host = undefined;
    this.#pending = undefined;
    this.#active = undefined;
    this.#validateScope = undefined;
    this.#controlTurn = false;
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = undefined;
  }

  /** Compatibility hook; turn start alone cannot prove message consumption. */
  onAgentStart(): void {
    // An arbitrary turn can be a user turn. Only the exact injected custom message proves consumption.
  }

  onMessageStart(message: { role: string; customType?: string; details?: unknown }): void {
    if (message.role === 'user') { this.#active = undefined; this.#validateScope = undefined; this.#controlTurn = false; return; }
    const pending = this.#pending;
    if (!pending || message.role !== 'custom' || message.customType !== RELAY_MESSAGE_TYPE || message.details !== pending.details) return;
    this.#controlTurn = true;
    this.#pending = undefined;
    if (this.#now() - pending.at > (this.#options.confirmWindowMs ?? DEFAULT_CONFIRM_WINDOW_MS)) return;
    const event = this.#options.inbox.get(pending.eventId);
    if (!this.#host || pending.sessionId !== this.#host.sessionId() || !event || !this.#options.isStillValid(event)) {
      this.#options.inbox.expire(pending.eventId, '消费时身份或结果已失效'); return;
    }
    const receipt = { eventId: pending.eventId, sessionId: pending.sessionId, at: this.#now() };
    if (!this.#options.inbox.consume(pending.eventId, pending.token, receipt)) return;
    this.#active = { eventId: pending.eventId, owner: { ...this.#owner(this.#host), token: pending.token } };
    this.#options.appendEntry(RELAY_RECEIPT_TYPE, receipt);
    this.#log(`relay: exact message consumed ${pending.eventId}`);
  }

  /** The core port has already admitted and consumed this exact guarded user message. */
  onCoreControlStart(validateScope?: () => boolean): void {
    if (!this.#active) throw Error('内部事件没有有效的消费凭据');
    this.#controlTurn = true;
    this.#validateScope = validateScope;
  }

  /** 回合彻底结算后立即释放本地活跃回合状态，避免残留状态影响下一轮判定。 */
  onAgentSettled(): void {
    this.#active = undefined;
    this.#controlTurn = false;
    this.#validateScope = undefined;
  }

  /** 用户抢占或导航撤销本地权限；持久事件由原有租约恢复，不伪造完成。 */
  revokeControl(): void {
    this.#authorityEpoch++;
    if(this.#pending?.injectionAttempted)this.#options.inbox.injectionUnknown(this.#pending.eventId,this.#pending.token,'授权撤销时消息消费未知');
    this.#active = undefined; this.#pending = undefined; this.#validateScope = undefined; this.#controlTurn = false;
  }

  /** Called by the patched core at every admission boundary, before model execution. */
  acceptPending(eventId: string, token: string, sessionId: string): boolean {
    const active = this.#active;
    if (active?.eventId === eventId && active.owner.token === token && active.owner.sessionId === sessionId) {
      // 已消费控制回合内凭消费凭据维持准入，不因处置工具改变事件状态而拒绝本回合后续消息。
      try { this.#assertConsumedTurn(); return true; } catch { return false; }
    }
    const pending = this.#pending;
    if (!pending || pending.eventId !== eventId || pending.token !== token || pending.sessionId !== sessionId) return false;
    if (this.#now() - pending.at > (this.#options.confirmWindowMs ?? DEFAULT_CONFIRM_WINDOW_MS)) return false;
    const event = this.#options.inbox.get(eventId);
    if (!this.#host || this.#host.sessionId() !== sessionId || !event || !this.#options.isStillValid(event)) return false;
    if (!this.#active) {
      const receipt = {eventId, sessionId, at: this.#now(), boundary: 'core-admission'};
      if (!this.#options.inbox.consume(eventId, token, receipt)) return false;
      this.#active = {eventId, owner: {...this.#owner(this.#host), token}};
      this.#validateScope = undefined;
      this.#pending = undefined;
      this.#options.appendEntry(RELAY_RECEIPT_TYPE, receipt);
      this.#options.onStatus?.('主 Agent 已接回，正在核对后台结果');
    }
    try { this.activeOwner(eventId); return true; } catch { return false; }
  }

  activeOwner(eventId: string): RelayOwner {
    const active = this.#active;
    const event = this.#options.inbox.get(eventId);
    if (!active || (this.#validateScope && !this.#validateScope()) || active.eventId !== eventId || active.owner.sessionId !== this.#host?.sessionId() || !event || !this.#options.isStillValid(event)) {
      throw Error('当前回合没有有效的任务事件授权');
    }
    this.#options.inbox.assertOwner(eventId, active.owner);
    return active.owner;
  }

  /**
   * 已消费控制回合内的授权核对：只依赖入场消费时建立的凭据（会话绑定、核心作用域、
   * 持久行的 token/owner 身份），不重查会随 task_finish 等处置工具改变的事件存活状态。
   * 事件是否仍可被工具推进由 activeOwner 单独严格校验。
   */
  #assertConsumedTurn(): void {
    const active = this.#active;
    if (!active || (this.#validateScope && !this.#validateScope()) || active.owner.sessionId !== this.#host?.sessionId() ||
      !this.#options.inbox.matchesConsumedOwner(active.eventId, active.owner)) {
      throw Error('当前回合没有有效的任务事件授权');
    }
  }

  validateControlTurn(): void {
    if (!this.#controlTurn) return;
    if (!this.#active) throw Error('内部事件未通过消费校验');
    this.#assertConsumedTurn();
  }
  validateTool(toolName:string):void {
    this.validateControlTurn();
    if(!this.#controlTurn||!this.#active)return;
    const event=this.#options.inbox.get(this.#active.eventId)!;
    if(this.#options.allowTool?.(event,toolName)===false)throw Error('当前后台检查未获准使用该工具；正式验收先调用 goal_review_begin 领取凭据，其他执行须走正式委派流程');
  }

  /** User messages take priority: the relay holds off for a quiet window after any input. */
  noteUserInput(at = this.#now()): void {
    this.#lastUserInput = at;
  }

  /** The session this poller is currently attached to, for tools that need an owner identity. */
  currentSessionId(): string | undefined {
    return this.#host?.sessionId();
  }

  /** Never rejects. Concurrent calls share one in-flight pass. */
  tick(): Promise<void> {
    if (this.#stopped || !this.#host) return Promise.resolve();
    return (this.#inflight ??= (async () => {
      try { await this.#run(); }
      catch (error) { this.#log("relay: poll failed", error); }
      finally { this.#inflight = undefined; }
    })());
  }

  async #run(): Promise<void> {
    const host = this.#host;
    if (!host || this.#stopped) return;
    const epoch = this.#authorityEpoch, sessionId = host.sessionId();
    const hasAuthorityProviders = hasAnyRelayAuthorityProvider();
    const authoritySnapshots = new Map<RelayChannelId, RelayChannelAuthority>();
    if (hasAuthorityProviders) {
      for (const authority of listHeldRelayAuthorities()) {
        authoritySnapshots.set(authority.channel, { ...authority });
      }
    }
    // User priority: an active turn, queued user input, or a recent message all defer the relay.
    if (!host.isIdle() || host.hasPendingMessages()) return;
    if (this.#now() - this.#lastUserInput < (this.#options.quietMs ?? 1_500)) return;

    // A settled model turn no longer owns the next event. Keeping its authority here
    // prevented acceptPending from consuming every later internal message.
    this.#active = undefined;
    this.#controlTurn = false;

    const { inbox } = this.#options;
    const recovered = inbox.recoverExpired();
    if (recovered.recovered) this.#options.onLog?.(`relay: 重注入 ${recovered.recovered} 条未处置的正式事件`);
    if(this.#options.isStillValidAsync) await inbox.expireStaleAsync(this.#options.isStillValidAsync);
    else inbox.expireStale(this.#options.isStillValid);
    const eligible = (ownIntentAppended = false, targetChannel?: RelayChannelId) => {
      if (epoch !== this.#authorityEpoch || this.#host !== host || host.sessionId() !== sessionId || this.#stopped) return false;
      if (!host.isIdle() || host.hasPendingMessages()) return false;
      if (this.#now() - this.#lastUserInput < (this.#options.quietMs ?? 1_500)) return false;
      if (!hasAuthorityProviders) return true;
      if (targetChannel) {
        const snapshot = authoritySnapshots.get(targetChannel);
        return Boolean(snapshot && sameRelayAuthority(snapshot, currentRelayAuthority(targetChannel), { ignoreLeaf: ownIntentAppended }));
      }
      for (const [channel, snapshot] of authoritySnapshots) {
        if (!sameRelayAuthority(snapshot, currentRelayAuthority(channel), { ignoreLeaf: ownIntentAppended })) return false;
      }
      return true;
    };
    if(!eligible())return;

    // One injection at a time: while a previous attempt is still unconfirmed, do not stack a
    // second one on the session.
    if (this.#pending) {
      if (this.#now() - this.#pending.at <= (this.#options.confirmWindowMs ?? DEFAULT_CONFIRM_WINDOW_MS)) return;
      // An uncertain injection is parked: the old message may still be queued in the runtime.
      inbox.injectionUnknown(this.#pending.eventId,this.#pending.token, '未确认消息消费，不自动重复注入');
      this.#options.onStatus?.('后台验收未启动，事件待核查');
      this.#pending = undefined;
    }
    let next: RelayEvent | undefined;
    if (hasAuthorityProviders) {
      // 多渠道按 SQL 层过滤仅取在线且空闲渠道的事件，离线渠道事件保持 pending/attempts=0 不造成队头阻塞。
      const readyChannels = listReadyRelayChannels(sessionId);
      if (readyChannels.length === 0) return;
      next = inbox.listPendingForChannels(readyChannels, 1, this.#now())[0];
    } else {
      // 无多渠道权威注册时回退单通道选取，兼容脱离桥接的纯单元测试。
      next = inbox.listPending(1)[0];
    }
    if (!next) return;
    const owner = this.#owner(host);
    const claim = inbox.claim(next.id, owner);
    if (!claim) return;
    const targetChannel: RelayChannelId = claim.event.originChannel ?? 'telegram';

    // Re-check validity after claiming: the subject may have been replaced or cancelled between
    // being raised and being injected (a cancel is exactly the case this guards).
    let valid: boolean | 'unknown';
    try { valid = await (this.#options.isStillValidAsync?.(claim.event) ?? this.#options.isStillValid(claim.event)); }
    catch(error) { inbox.release(claim.event.id,claim.token); throw error; }
    if(!eligible(false, targetChannel)){inbox.release(claim.event.id,claim.token);return;}
    if(!inbox.ownsUnconsumedClaim(claim.event,claim.token,owner)){inbox.release(claim.event.id,claim.token);return;}
    if (valid === 'unknown') {
      // 证据暂时读不到：释放租约，下一轮重新核实；不按主体变更作废事件。
      inbox.release(claim.event.id, claim.token);
      this.#log(`relay: ${claim.event.id} validity unknown; will retry`);
      return;
    }
    if (!valid) {
      inbox.expireClaim(claim.event.id,claim.token, "领取后复核发现主体已变更或已取消");
      this.#log(`relay: ${claim.event.id} expired after claim (subject changed)`);
      return;
    }
    if(!eligible(false, targetChannel)){inbox.release(claim.event.id,claim.token);return;}

    // The marker is set BEFORE the send: `sendMessage({triggerTurn})` starts the turn inline, so
    // `agent_start` can fire before this call returns. Registering it afterwards missed the
    // confirmation entirely and left a successfully injected event stuck in `enqueued`.
    const details = { eventId: claim.event.id, kind: claim.event.kind, subject: claim.event.subject };
    this.#pending = { eventId: claim.event.id, token: claim.token, at: this.#now(), sessionId: host.sessionId(), details, injectionAttempted:false };
    let injectionAttempted=false;
    const readyToSend=()=>{
      if(eligible(true, targetChannel) && this.#pending?.token===claim.token && inbox.ownsUnconsumedClaim(claim.event,claim.token,owner))return true;
      this.#pending=undefined;inbox.release(claim.event.id,claim.token);return false;
    };
    try {
      // The session leaf is part of the channel authority. Record intent before taking that
      // snapshot: appending it after sendUserMessage changes the leaf during async preflight
      // and makes the exact message fail its own admission check.
      this.#options.appendEntry('workbench-relay-injection-intent', { eventId: claim.event.id, at: this.#now() });
      // 意图日志自身可推进 leaf，除此以外仍须保持原会话、稳定权威和撤销代次。
      if(!eligible(true, targetChannel) || !inbox.ownsUnconsumedClaim(claim.event,claim.token,owner)){
        this.#pending=undefined;inbox.release(claim.event.id,claim.token);return;
      }
      if (this.#options.sendInternal) {
        const content = [{type: 'text', text: this.#options.render(claim.event)}];
        const capability: InternalCapability = {
          eventId: claim.event.id, sessionId: host.sessionId(), generation: this.#options.generation,
          token: {}, check: () => this.acceptPending(claim.event.id, claim.token, host.sessionId()),
        };
        if(!readyToSend())return;
        injectionAttempted=true;this.#pending!.injectionAttempted=true;
        this.#options.sendInternal(content, capability, claim.event);
      } else {
        const message = {
          customType: RELAY_MESSAGE_TYPE,
          content: this.#options.render(claim.event),
          display: false,
          details,
        };
        if(!readyToSend())return;
        injectionAttempted=true;this.#pending!.injectionAttempted=true;
        this.#options.sendMessage(message,{ triggerTurn: true });
      }
    } catch (error) {
      this.#pending = undefined;
      // 所有权/准入未就绪的拒绝发生在提交内容之前：正文没有进入会话，退避后重试是安全的。
      // 典型场景是热重载后扩展立即唤醒历史目标，而桥接还在重新获取领导权锁。
      if(injectionAttempted&&error instanceof RelayOwnerUnavailable){
        const outcome=inbox.injectionDeferred(claim.event.id,claim.token,error.message,
          this.#options.ownerUnavailableBackoffMs ?? DEFAULT_OWNER_UNAVAILABLE_BACKOFF_MS);
        if(outcome==='parked')this.#options.onStatus?.('后台事件因通道未就绪停放，需人工核查');
        this.#log(`relay: injecting ${claim.event.id} deferred (owner unavailable, ${outcome}): ${error.message}`);
        return;
      }
      // 进入发送函数后即可能已排队，即使抛错也不能假设“没有发出”。
      if(injectionAttempted)inbox.injectionUnknown(claim.event.id,claim.token,'注入结果未知，不自动重试');
      else inbox.release(claim.event.id, claim.token);
      this.#log(`relay: injecting ${claim.event.id} failed (${injectionAttempted?'unknown':'not sent'}): ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    // The intent is recorded, but the event is NOT consumed here: submission alone is not proof.
    // Only the exact runtime admission confirms consumption;
    // an unconfirmed injection is parked rather than blindly repeated.
    this.#options.onStatus?.(`后台事件已注入，等待主 Agent 接回｜${claim.event.subject.slice(0,32)}`);
    this.#log(`relay: injected ${claim.event.id} (${claim.event.kind} ${claim.event.subject}); awaiting turn`);
  }

  #owner(host: RelayHost): RelayOwner {
    return Object.freeze({ generation: this.#options.generation, sessionId: host.sessionId(), pid: process.pid, revocationEpoch:this.#authorityEpoch });
  }
}

export interface FinishRelayEventParams {
  readonly event_id: string;
  readonly disposition: "action" | "verified" | "question" | "terminal";
  readonly evidence: string;
  readonly summary: string;
  readonly action_id?: string;
}

export interface RelayToolResult {
  readonly content: Array<{ type: "text"; text: string }>;
  /** Required: the runtime's tool result contract always carries a details object. */
  readonly details: unknown;
  readonly isError?: boolean;
}

/**
 * The one way the model ends an event. Extracted from the tool registration so it can be tested
 * without a Pi instance; it refuses every disposition that is not durable and evidenced.
 */
export function finishRelayEvent(inbox: RelayInbox, params: FinishRelayEventParams, owner?: RelayOwner): RelayToolResult {
  const event = inbox.get(params.event_id);
  if (!event) return { content: [{ type: "text", text: `事件 ${params.event_id} 不存在。` }], details: { eventId: params.event_id }, isError: true };
  if (event.state === "handled") return { content: [{ type: "text", text: `事件 ${params.event_id} 已经处理完成。` }], details: { eventId: params.event_id, state: event.state } };
  const ok = inbox.complete(params.event_id, {
    kind: params.disposition,
    evidence: params.evidence,
    summary: params.summary,
    ...(params.action_id ? { actionId: params.action_id } : {}),
  }, owner);
  return {
    content: [{ type: "text", text: ok
      ? `事件 ${params.event_id} 已按 ${params.disposition} 处置。`
      : `事件 ${params.event_id} 当前状态为 ${event.state}，无法处置。` }],
    details: { eventId: params.event_id, state: ok ? "handled" : event.state },
    ...(ok ? {} : { isError: true }),
  };
}

export interface RegisterRelayActionParams {
  readonly event_id: string;
  readonly kind: string;
  readonly payload?: unknown;
}

/** Idempotent follow-up registration: recovery reuses the action instead of duplicating it. */
export function registerRelayAction(
  inbox: RelayInbox,
  owner: RelayOwner,
  currentGeneration: string,
  params: RegisterRelayActionParams,
  cancelled = false,
): RelayToolResult {
  try {
    const action = inbox.registerAction({
      eventId: params.event_id, kind: params.kind, owner, currentGeneration, cancelled,
      ...(params.payload === undefined ? {} : { payload: params.payload }),
    });
    return { content: [{ type: "text", text: `后续动作已登记：${action.actionId}` }], details: { action } };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { content: [{ type: "text", text: `登记后续动作失败：${message}` }], details: { message }, isError: true };
  }
}

/** Advances a registered follow-up to completed. Registration alone must not read as progress. */
export function completeRelayAction(
  inbox: RelayInbox,
  owner: RelayOwner,
  currentGeneration: string,
  params: { readonly action_id: string; readonly evidence: string },
): RelayToolResult {
  try {
    const action = inbox.completeAction({
      actionId: params.action_id, evidence: params.evidence, owner, currentGeneration,
    });
    return { content: [{ type: "text", text: `后续动作 ${action.actionId} 状态：${action.state}` }], details: { action } };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { content: [{ type: "text", text: `完成后续动作失败：${message}` }], details: { message }, isError: true };
  }
}

export interface RegisterRelayOptions extends Omit<RelayPollerOptions, "sendMessage" | "appendEntry"> {
  readonly pi: ExtensionAPI;
  readonly executeAction?: (actionId: string) => unknown;
  /** Formal acceptance has its own code-backed disposition; prose cannot bypass it. */
  readonly allowManualDisposition?: (event: RelayEvent) => boolean;
}

export interface RelayHandle {
  readonly poller: RelayPoller;
  readonly owner: (sessionId: string) => RelayOwner;
  readonly generation: string;
  /** 外部通道入站或 /abort 显式抢占当前 Relay 控制权并进入用户输入静默窗口。 */
  readonly preemptForUserInput: () => void;
  readonly dispose: () => void;
}

/**
 * Wires the poller and the two relay tools into a live Pi. The caller attaches it on
 * `session_start` and detaches on shutdown, so each session gets its own generation.
 */
export function registerRelay(options: RegisterRelayOptions): RelayHandle {
  const { pi, ...rest } = options;
  if (!relayControlReady()) throw Error('可信控制运行时未完整加载（session/agent/loop/bridge）');
  const control = installInternalControlPort();
  let controlEpoch = 0;
  let boundOriginSessionId: string | undefined;
  const clearBoundOrigin = () => {
    if (!boundOriginSessionId) return;
    setActiveTurnOrigin(boundOriginSessionId, undefined);
    boundOriginSessionId = undefined;
  };
  const poller = new RelayPoller({
    ...rest,
    sendMessage: (message, opts) => pi.sendMessage(message, opts),
    sendInternal: (content, capability, event) => {
      const channel: RelayChannelId = event.originChannel ?? 'telegram';
      const owner = currentRelayAuthority(channel);
      // 此处尚未提交任何内容；用专用错误类型让 Relay 区分“未提交可重试”和“已提交消费未知”。
      if (!owner || !owner.idle || owner.pid !== process.pid || owner.sessionId !== capability.sessionId) {
        throw new RelayOwnerUnavailable(channel);
      }
      // 跨通道空闲检查：离线通道为 undefined 不阻拦，其他已持有在线通道忙碌时退避不插队。
      for (const other of listHeldRelayAuthorities()) {
        if (other.channel !== channel && !other.idle) {
          throw new RelayOwnerUnavailable(other.channel);
        }
      }
      let expectedOwner = owner;
      const issuedEpoch = controlEpoch;
      let admitted = false;
      let activated = false;
      const eventOrigin: ChannelOrigin = {
        channel,
        ...(event.originTarget ? { target: { ...event.originTarget } } : {}),
      };
      // 内部 Relay 回合期间将活跃来源严格绑定到当前事件，绝不继承上一轮前台聊天的陈旧来源。
      const bindOrigin = () => {
        boundOriginSessionId = capability.sessionId;
        setActiveTurnOrigin(capability.sessionId, eventOrigin);
      };
      const rejected=(reason:string,changedFields:string[]=[])=>{
        // 不往会话追加诊断条目，避免诊断本身改变正在核对的 leaf；只记录字段名，不记录身份值或消息正文。
        try{options.onLog?.('relay: core admission rejected',{eventId:capability.eventId,channel,reason,changedFields});}catch{}
        return false;
      };
      // 入场检查分支；确切消息开始后，用回合凭据维持身份。
      // Pi 1.4 会先持久化 system 消息，不能把正常追加误认为切换分支。
      const validScope = () => {
        const current = currentRelayAuthority(channel);
        return issuedEpoch === controlEpoch && sameRelayAuthority(expectedOwner, current, { ignoreLeaf: true });
      };
      const guarded = {...capability, activate: () => {
        if (!admitted || activated || !validScope()) return false;
        activated = true;
        bindOrigin();
        return true;
      }, validateActive: () => activated && validScope(), check: () => {
        if (issuedEpoch !== controlEpoch) return rejected('control_revoked');
        const observed=currentRelayAuthority(channel);
        if(!observed)return rejected('owner_unavailable');
        if(!sameRelayAuthority(expectedOwner,observed)){
          const changedFields=(['channel','pid','profile','sessionId','generation','epoch','leafId','targetKey'] as const)
            .filter(key=>expectedOwner[key]!==observed[key]) as string[];
          return rejected('owner_changed',changedFields);
        }
        if(!capability.check())return rejected('capability_invalid');
        // acceptPending durably appends the consumption receipt. That one authorized write
        // changes the session leaf, so fence later core checks to the resulting leaf.
        const current = currentRelayAuthority(channel);
        if (current && sameRelayAuthority(expectedOwner, current, { ignoreLeaf: true })) expectedOwner = current;
        admitted = true;
        bindOrigin();
        return true;
      }};
      control.port.issue(content, guarded);
      void Promise.resolve(pi.sendUserMessage(content as any, {deliverAs: 'followUp'})).catch(error => {
        options.onLog?.('relay: sendUserMessage rejected after injection intent', error);
      });
    },
    appendEntry: (customType, data) => pi.appendEntry(customType, data),
  });
  const owner = (sessionId: string): RelayOwner => ({ generation: options.generation, sessionId, pid: process.pid });
  const revoke = () => { controlEpoch++; control.port.revoke(); poller.revokeControl(); clearBoundOrigin(); };
  const preemptForUserInput = () => { revoke(); poller.noteUserInput(); };
  const unbinders: Array<() => void> = [];
  const listen = (disposer: unknown) => {
    if (typeof disposer === 'function') unbinders.push(disposer as () => void);
  };
  listen(pi.on('input', event => { if (event.source !== 'extension') { preemptForUserInput(); } }));
  listen(pi.on('session_tree', revoke));
  listen(pi.on('session_shutdown', revoke));
  // Consumption requires the exact injected message and current durable authority.
  listen(pi.on("message_start", (event, ctx) => {
    const internal = control.port.internal(ctx.sessionManager.getSessionId());
    // 已撤销的内部输入不能降格成普通用户授权继续执行。
    if ((event.message as any)[CONTROL_MESSAGE_KEY] && !internal) { poller.revokeControl(); clearBoundOrigin(); ctx.abort(); return; }
    if (internal) poller.onCoreControlStart(() => control.port.internal(ctx.sessionManager.getSessionId()));
    else poller.onMessageStart(event.message as { role: string; customType?: string; details?: unknown });
    try { poller.validateControlTurn(); } catch { ctx.abort(); }
  }));
  listen(pi.on('tool_call', event => {
    try { poller.validateTool(event.toolName); } catch (error) { return {block: true, reason: String(error)}; }
    return undefined;
  }));
  listen(pi.on('agent_end', (_event,ctx) => {
    clearBoundOrigin();
    ctx.ui.setStatus('workbench-relay', '本轮结束；目标进度以 /goalstatus 为准');
  }));
  listen(pi.on('agent_settled', () => {
    poller.onAgentSettled();
    clearBoundOrigin();
  }));

  pi.registerTool({
    name: "task_event_finish",
    label: "Finish Relay Event",
    description:
      "结束一个后台事件并记录处置。必须给出证据，并引用已登记的 action_id（disposition=action 时）。不能用“收到/稍后处理”结束事件。",
    parameters: Type.Object({
      event_id: Type.String({ minLength: 1 }),
      disposition: Type.Union([
        Type.Literal("action"), Type.Literal("verified"), Type.Literal("question"), Type.Literal("terminal"),
      ]),
      evidence: Type.String({ minLength: 1 }),
      summary: Type.String({ minLength: 1 }),
      action_id: Type.Optional(Type.String({ minLength: 1 })),
    }),
    async execute(_toolCallId, params): Promise<RelayToolResult> {
      const event = options.inbox.get(params.event_id);
      if (event && options.allowManualDisposition?.(event) === false) throw Error('正式验收事件必须由 goal_review_submit/upgrade 保存真实处置');
      return finishRelayEvent(options.inbox, params as FinishRelayEventParams, poller.activeOwner(params.event_id));
    },
  });

  pi.registerTool({
    name: "task_action_register",
    label: "Register Relay Follow-up Action",
    description:
      "为当前事件登记并执行本地 review-report 复核报告动作；payload 必须包含 summary 和 evidence。同一事件同一类型只登记一次。此工具不执行外部交付，也不替代独立验收。",
    parameters: Type.Object({
      event_id: Type.String({ minLength: 1 }),
      kind: Type.String({ minLength: 1 }),
      payload: Type.Optional(Type.Unknown()),
    }),
    async execute(_toolCallId, params): Promise<RelayToolResult> {
      const sessionId = poller.currentSessionId();
      if (!sessionId) {
        return { content: [{ type: "text", text: "当前没有绑定的会话，无法登记后续动作。" }], details: {}, isError: true };
      }
      if (params.kind !== 'review-report' || !options.executeAction) throw Error('当前仅支持有执行器的本地 review-report 动作');
      const event = options.inbox.get(params.event_id);
      if (event && options.allowManualDisposition?.(event) === false) throw Error('本地复核报告不能替代正式主验收');
      const registered = registerRelayAction(options.inbox, poller.activeOwner(params.event_id), options.generation, params as RegisterRelayActionParams);
      if (!registered.isError) options.executeAction(options.inbox.findAction(params.event_id, params.kind)!.actionId);
      return registered;
    },
  });

  pi.registerTool({
    name: "task_action_complete",
    label: "Complete Relay Follow-up Action",
    description:
      "把已登记的后续动作推进到 completed，并附完成证据。只在动作真正做完（或已投递）后调用；恢复时用它推进登记后崩溃的动作。",
    parameters: Type.Object({
      action_id: Type.String({ minLength: 1 }),
      evidence: Type.String({ minLength: 1 }),
    }),
    async execute(_toolCallId, params): Promise<RelayToolResult> {
      const sessionId = poller.currentSessionId();
      if (!sessionId) {
        return { content: [{ type: "text", text: "当前没有绑定的会话，无法完成后续动作。" }], details: {}, isError: true };
      }
      const action = options.inbox.getAction(params.action_id);
      if (!action) throw Error('动作不存在');
      poller.activeOwner(action.eventId);
      if (!options.executeAction) throw Error('没有动作执行器，不能用模型声明代替完成凭据');
      options.executeAction(params.action_id);
      return { content: [{type: 'text', text: '本地动作已执行，凭据已保存'}], details: {action: options.inbox.getAction(params.action_id)} };
    },
  });

  return {
    poller,
    owner,
    generation: options.generation,
    preemptForUserInput,
    dispose: () => {
      clearBoundOrigin();
      for (const unbind of unbinders.splice(0).reverse()) {
        try { unbind(); } catch { /* 单个解绑失败不影响剩余清理 */ }
      }
      poller.detach();
      control.dispose();
    },
  };
}
