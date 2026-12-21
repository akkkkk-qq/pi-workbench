/** 与匹配版 Pi 核心及多通道桥接共享的进程内可信控制与隔离原语。 */
export const CONTROL_PORT_KEY = Symbol.for('work-pi.task-control.v1');
export const CONTROL_MESSAGE_KEY = Symbol.for('work-pi.task-control.message.v1');
export const EXTERNAL_INPUT_KEY = Symbol.for('work-pi.external-input.v1');
export const CORE_HANDSHAKE_KEY = Symbol.for('work-pi.task-control.core.v1');
export const RELAY_OWNER_KEY = Symbol.for('work-pi.telegram.relay-owner.v1');

/** 外来通道（如飞书）回合 Object-Capability 端口与消息标记。 */
export const FOREIGN_CHANNEL_KEY = Symbol.for('work-pi.foreign-channel.v1');
export const FOREIGN_TURN_MESSAGE_KEY = Symbol.for('work-pi.foreign-channel.message.v1');
/** 多渠道 Relay 权威与桥接静默声明注册表。 */
export const RELAY_AUTHORITIES_KEY = Symbol.for('work-pi.relay-authorities.v1');
export const BRIDGE_SILENCE_KEY = Symbol.for('work-pi.task-control.bridges.v1');
/** 当前活跃回合的权威来源（供任务派发、交互与审批按源回源）。 */
export const ACTIVE_TURN_ORIGIN_KEY = Symbol.for('work-pi.active-turn-origin.v1');

export type RelayChannelId = 'telegram' | 'feishu' | 'local';

export interface RuntimeRelayOwner {
  readonly pid: number; readonly profile: string; readonly sessionId: string;
  readonly generation: string; readonly epoch: string | number; readonly leafId?: string;
  readonly target: {readonly chatId: number; readonly threadId?: number}; readonly idle: boolean;
}

export interface InternalCapability {
  readonly eventId: string;
  readonly sessionId: string;
  readonly generation: string;
  readonly token: object;
  check(): boolean;
  /** 核心准入后由确切消息激活；正常持久化不再复用入场时的 leaf 快照。 */
  activate?(): boolean;
  validateActive?(): boolean;
}

interface ControlPort {
  issue(content: object, capability: InternalCapability): void;
  take(content: object): InternalCapability | undefined;
  begin(sessionId: string): void;
  revoke(): void;
  observe(event: any, sessionId: string): void;
  internal(sessionId: string): boolean;
  isInternalMessage(message: object): boolean;
}

/** 外来通道（非 Telegram）前台用户回合的一次性凭据。 */
export interface ForeignTurnTicket {
  readonly channel: Exclude<RelayChannelId, 'telegram'>;
  readonly sessionId: string;
  readonly target: {
    readonly chatId: string;
    readonly rootMessageId?: string;
    readonly threadId?: string;
    readonly openId?: string;
  };
  readonly onStart?: () => void;
  readonly onFail?: (error: unknown) => void;
  readonly onSettled?: () => void;
}

/**
 * 进程内单次凭据端口：由 Pi 核心在 `_startRun` 激活，并在 `_prepareRun` 异常及
 * `_emitAgentSettled` 全部扩展回调完成后确定性回收，杜绝预检吞错导致的通道锁死。
 */
export interface ForeignChannelPort {
  issue(content: object, ticket: ForeignTurnTicket): void;
  take(content: object): ForeignTurnTicket | undefined;
  activate(sessionId: string, ticket: ForeignTurnTicket): void;
  finish(sessionId: string, ticket?: ForeignTurnTicket, error?: unknown): void;
  active(sessionId?: string): ForeignTurnTicket | undefined;
  isActive(sessionId?: string): boolean;
  lastSettledChannel(sessionId?: string): RelayChannelId | undefined;
  markSettled(sessionId: string, channel: RelayChannelId): void;
}

/** 渠道无关的 Relay 所有权快照；不同渠道以 targetKey 表达各自的会话目标。 */
export interface RelayChannelAuthority {
  readonly channel: RelayChannelId;
  readonly pid: number;
  readonly profile: string;
  readonly sessionId: string;
  readonly generation: string;
  readonly epoch: string | number;
  readonly leafId?: string;
  readonly targetKey: string;
  readonly idle: boolean;
}

export type RelayAuthorityProvider = () => RelayChannelAuthority | undefined;

export interface BridgeSilenceState {
  readonly loaded: boolean;
  readonly silent: boolean;
}

export interface ChannelOrigin {
  readonly channel: RelayChannelId;
  readonly target?: {
    readonly chatId?: string | number;
    readonly rootMessageId?: string;
    readonly threadId?: string | number;
    readonly openId?: string;
  };
}

const globals = (): Record<symbol, unknown> => globalThis as unknown as Record<symbol, unknown>;

function authorityRegistry(): Map<RelayChannelId, RelayAuthorityProvider> {
  const root = globals();
  let map = root[RELAY_AUTHORITIES_KEY] as Map<RelayChannelId, RelayAuthorityProvider> | undefined;
  if (!(map instanceof Map)) {
    map = new Map<RelayChannelId, RelayAuthorityProvider>();
    root[RELAY_AUTHORITIES_KEY] = map;
  }
  return map;
}

function isPlainRecord(value: unknown): value is Record<string, BridgeSilenceState> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Map);
}

/**
 * 外部桥接静默状态注册表使用普通对象 `Record<string, BridgeSilenceState>`，与
 * `pi-telegram` 补丁的 `{ ...existing, telegram: ... }` 展开写入双向兼容；
 * 若外部测试预先写入了 `Map`，会无损迁移至普通对象，不丢弃既有声明。
 */
function bridgeSilenceRegistry(): Record<string, BridgeSilenceState> {
  const root = globals();
  const existing = root[BRIDGE_SILENCE_KEY];
  if (isPlainRecord(existing)) return existing;
  const record: Record<string, BridgeSilenceState> = {};
  if (existing instanceof Map) {
    for (const [key, value] of existing.entries()) {
      if (typeof key === 'string' && value && typeof value === 'object') {
        record[key] = value as BridgeSilenceState;
      }
    }
  }
  root[BRIDGE_SILENCE_KEY] = record;
  return record;
}

function activeOriginRegistry(): Map<string, ChannelOrigin> {
  const root = globals();
  let map = root[ACTIVE_TURN_ORIGIN_KEY] as Map<string, ChannelOrigin> | undefined;
  if (!(map instanceof Map)) {
    map = new Map<string, ChannelOrigin>();
    root[ACTIVE_TURN_ORIGIN_KEY] = map;
  }
  return map;
}

/** Installs one process-local port. Object identity, rather than text, carries authority. */
export function installInternalControlPort(): { port: ControlPort; dispose(): void } {
  const root = globals();
  const previous = root[CONTROL_PORT_KEY];
  const issued = new WeakMap<object, InternalCapability>();
  const tokens = new WeakSet<object>();
  const internalMessages = new WeakSet<object>();
  let active: {sessionId: string; capability: InternalCapability} | undefined;
  const port: ControlPort = {
    issue(content, capability) { tokens.add(capability.token); issued.set(content, capability); },
    take(content) { const value = issued.get(content); issued.delete(content); return value; },
    begin(sessionId) { if (active?.sessionId === sessionId) active = undefined; },
    revoke() { active = undefined; },
    observe(event, sessionId) {
      const message = event?.message;
      if (event?.type === 'message_start' && message?.[EXTERNAL_INPUT_KEY]) active = undefined;
      if (event?.type === 'message_start' && message?.role === 'user') {
        const capability = message[CONTROL_MESSAGE_KEY] as InternalCapability | undefined;
        active = capability && tokens.has(capability.token) && capability.sessionId === sessionId && (capability.activate?.() ?? capability.check())
          ? {sessionId, capability} : undefined;
      }
      if (active?.sessionId === sessionId && message && message.role !== 'user') internalMessages.add(message);
      if (event?.type === 'agent_end' && active?.sessionId === sessionId) active = undefined;
    },
    internal: sessionId => active?.sessionId === sessionId && (active.capability.validateActive?.() ?? active.capability.check()),
    isInternalMessage: message => internalMessages.has(message),
  };
  root[CONTROL_PORT_KEY] = port;
  return {port, dispose() { if (root[CONTROL_PORT_KEY] === port) root[CONTROL_PORT_KEY] = previous; }};
}

/** 安装外来通道回合隔离端口；dispose 时按引用比对恢复旧值，防止重载误清。 */
export function installForeignChannelPort(): { port: ForeignChannelPort; dispose(): void } {
  const root = globals();
  const previous = root[FOREIGN_CHANNEL_KEY];
  const issued = new WeakMap<object, ForeignTurnTicket>();
  const activeBySession = new Map<string, ForeignTurnTicket>();
  const settledBySession = new Map<string, RelayChannelId>();
  const notified = new WeakSet<ForeignTurnTicket>();
  let lastSettledAny: RelayChannelId | undefined;

  const notifyOnce = (ticket: ForeignTurnTicket | undefined, error?: unknown) => {
    if (!ticket || notified.has(ticket)) return;
    notified.add(ticket);
    if (error !== undefined) {
      try { ticket.onFail?.(error); } catch { /* 回调异常不得破坏核心状态回收 */ }
    } else {
      try { ticket.onSettled?.(); } catch { /* 回调异常不得破坏核心状态回收 */ }
    }
  };

  const port: ForeignChannelPort = {
    issue(content, ticket) {
      issued.set(content, ticket);
    },
    take(content) {
      const ticket = issued.get(content);
      issued.delete(content);
      return ticket;
    },
    activate(sessionId, ticket) {
      activeBySession.set(sessionId, ticket);
      try { ticket.onStart?.(); } catch { /* 启动回调异常不影响核心隔离态 */ }
    },
    finish(sessionId, ticket, error) {
      const current = activeBySession.get(sessionId);
      if (current && (!ticket || current === ticket)) {
        activeBySession.delete(sessionId);
        if (error === undefined) {
          settledBySession.set(sessionId, current.channel);
          lastSettledAny = current.channel;
        }
        notifyOnce(current, error);
        return;
      }
      // 传入的 ticket 不是当前活跃票据（例如预检早退未激活）时，仅通知该票据自身，不误清其他活跃回合。
      if (ticket) notifyOnce(ticket, error);
    },
    active(sessionId) {
      if (sessionId !== undefined) return activeBySession.get(sessionId);
      return activeBySession.values().next().value;
    },
    isActive(sessionId) {
      return Boolean(port.active(sessionId));
    },
    lastSettledChannel(sessionId) {
      if (sessionId !== undefined) return settledBySession.get(sessionId);
      return lastSettledAny;
    },
    markSettled(sessionId, channel) {
      settledBySession.set(sessionId, channel);
      lastSettledAny = channel;
    },
  };

  root[FOREIGN_CHANNEL_KEY] = port;
  return {
    port,
    dispose() {
      activeBySession.clear();
      if (root[FOREIGN_CHANNEL_KEY] === port) root[FOREIGN_CHANNEL_KEY] = previous;
    },
  };
}

export function getForeignChannelPort(): ForeignChannelPort | undefined {
  return globals()[FOREIGN_CHANNEL_KEY] as ForeignChannelPort | undefined;
}

/** Pi 核心 3 项补丁握手（session / agent / loop）是否均已就绪。 */
export function coreControlReady(): boolean {
  const value = globals()[CORE_HANDSHAKE_KEY] as Record<string, unknown> | undefined;
  return value?.session === true && value?.agent === true && value?.loop === true;
}

/** 登记外部通道桥接的静默保护状态；返回按引用比对的注销函数（兼容外部桥接浅拷贝重载）。 */
export function registerBridgeSilence(id: string, state: BridgeSilenceState): () => void {
  const registry = bridgeSilenceRegistry();
  const frozen: BridgeSilenceState = Object.freeze({ loaded: Boolean(state.loaded), silent: Boolean(state.silent) });
  registry[id] = frozen;
  return () => {
    const current = globals()[BRIDGE_SILENCE_KEY];
    if (current instanceof Map) {
      if (current.get(id) === frozen) current.delete(id);
    } else if (isPlainRecord(current)) {
      if (current[id] === frozen) delete current[id];
    }
    if (registry !== current && registry[id] === frozen) {
      delete registry[id];
    }
  };
}

/** 核对所有已加载的外部通道桥接是否均具备内部 Relay 回合静默保护（同时兼容 plain object 与 Map）。 */
export function allLoadedBridgesSilent(): boolean {
  const raw = globals()[BRIDGE_SILENCE_KEY];
  if (!raw || typeof raw !== 'object') return true;
  const states: Iterable<BridgeSilenceState | undefined> = raw instanceof Map
    ? (raw.values() as Iterable<BridgeSilenceState | undefined>)
    : Object.values(raw as Record<string, BridgeSilenceState | undefined>);
  for (const state of states) {
    if (state?.loaded === true && state?.silent !== true) return false;
  }
  return true;
}

/**
 * 多渠道 Relay 准入门禁：
 * 1) Pi 核心 3 项补丁握手全 true；
 * 2) 至少存在一个已注册的非 Telegram 权威，或 Telegram 桥接已通过补丁握手（bridge=true）；
 * 3) 所有已加载外部桥接均已声明 silent=true（确保后台 Relay 回合 0 泄漏）。
 */
export function relayControlReady(): boolean {
  if (!coreControlReady()) return false;
  if (!allLoadedBridgesSilent()) return false;
  const handshake = globals()[CORE_HANDSHAKE_KEY] as Record<string, unknown> | undefined;
  if (handshake?.bridge === true) return true;
  const authorities = globals()[RELAY_AUTHORITIES_KEY];
  if (authorities instanceof Map) {
    for (const channel of authorities.keys() as Iterable<RelayChannelId>) {
      if (channel !== 'telegram') return true;
    }
  }
  return false;
}

/** 保留 100% 向后兼容签名：要求核心 3 项与 Telegram 桥接握手同时为 true。 */
export function runtimeControlReady(): boolean {
  const value = globals()[CORE_HANDSHAKE_KEY] as Record<string, unknown> | undefined;
  return value?.session === true && value?.agent === true && value?.loop === true && value?.bridge === true;
}

/** 前台授权工具拒绝后台控制回合；不能把后台事件正文当作用户新授权。 */
export function internalTurnActive(sessionId: string): boolean {
  const port = globals()[CONTROL_PORT_KEY] as ControlPort | undefined;
  return port?.internal(sessionId) ?? false;
}

/**
 * 桥接所有权/会话尚未就绪时的拒绝。抛出点在提交任何内容之前：消息没有进入会话，
 * 调用方可以安全退避重试，而不是当作“可能已入队、消费未知”停放。
 */
export class RelayOwnerUnavailable extends Error {
  readonly channel?: RelayChannelId;
  constructor(channel?: RelayChannelId) {
    super(channel ? `${channel} owner/会话当前不允许后台注入` : 'Telegram owner/会话当前不允许后台注入');
    this.name = 'RelayOwnerUnavailable';
    if (channel) this.channel = channel;
  }
}

export function currentRelayOwner(): RuntimeRelayOwner | undefined {
  const provider = globals()[RELAY_OWNER_KEY];
  return typeof provider === 'function' ? (provider as () => RuntimeRelayOwner | undefined)() : undefined;
}

export function sameRelayOwner(left: RuntimeRelayOwner, right: RuntimeRelayOwner | undefined): boolean {
  return !!right && left.pid === right.pid && left.profile === right.profile && left.sessionId === right.sessionId &&
    left.generation === right.generation && left.epoch === right.epoch && left.leafId === right.leafId &&
    left.target.chatId === right.target.chatId && left.target.threadId === right.target.threadId;
}

function telegramOwnerToAuthority(owner: RuntimeRelayOwner): RelayChannelAuthority {
  const targetKey = owner.target.threadId !== undefined
    ? `${owner.target.chatId}:${owner.target.threadId}`
    : String(owner.target.chatId);
  return {
    channel: 'telegram',
    pid: owner.pid,
    profile: owner.profile,
    sessionId: owner.sessionId,
    generation: owner.generation,
    epoch: owner.epoch,
    ...(owner.leafId !== undefined ? { leafId: owner.leafId } : {}),
    targetKey,
    idle: owner.idle,
  };
}

/** 注册指定渠道的 Relay 权威提供者；返回按引用比对的注销函数。 */
export function registerRelayAuthority(channel: RelayChannelId, provider: RelayAuthorityProvider): () => void {
  const map = authorityRegistry();
  map.set(channel, provider);
  return () => {
    if (map.get(channel) === provider) map.delete(channel);
  };
}

/** 读取指定渠道当前的 Relay 权威；对 'telegram' 自动兼容回退读取 RELAY_OWNER_KEY。 */
export function currentRelayAuthority(channel: RelayChannelId): RelayChannelAuthority | undefined {
  const map = globals()[RELAY_AUTHORITIES_KEY];
  if (map instanceof Map && map.has(channel)) {
    const provider = map.get(channel) as RelayAuthorityProvider | undefined;
    return typeof provider === 'function' ? provider() : undefined;
  }
  if (channel === 'telegram') {
    const owner = currentRelayOwner();
    return owner ? telegramOwnerToAuthority(owner) : undefined;
  }
  return undefined;
}

/** 内部辅助：当前进程是否至少注册了任一渠道的 Relay 权威提供者（含旧 RELAY_OWNER_KEY）。 */
export function hasAnyRelayAuthorityProvider(): boolean {
  const map = globals()[RELAY_AUTHORITIES_KEY];
  if (map instanceof Map && map.size > 0) return true;
  return typeof globals()[RELAY_OWNER_KEY] === 'function';
}

function knownAuthorityChannels(): RelayChannelId[] {
  const channels = new Set<RelayChannelId>();
  if (typeof globals()[RELAY_OWNER_KEY] === 'function') channels.add('telegram');
  const map = globals()[RELAY_AUTHORITIES_KEY];
  if (map instanceof Map) {
    for (const channel of map.keys() as Iterable<RelayChannelId>) channels.add(channel);
  }
  return Array.from(channels);
}

/** 列出当前进程所有在线（已持有）的渠道权威，离线渠道（undefined）不包含在内。 */
export function listHeldRelayAuthorities(): RelayChannelAuthority[] {
  const held: RelayChannelAuthority[] = [];
  for (const channel of knownAuthorityChannels()) {
    const authority = currentRelayAuthority(channel);
    if (authority) held.push(authority);
  }
  return held;
}

/** 返回对当前 sessionId 就绪（同进程、同会话且空闲）的所有 Relay 渠道 ID。 */
export function listReadyRelayChannels(sessionId: string): RelayChannelId[] {
  const ready: RelayChannelId[] = [];
  for (const channel of knownAuthorityChannels()) {
    const authority = currentRelayAuthority(channel);
    if (authority && authority.channel === channel && authority.pid === process.pid &&
      authority.sessionId === sessionId && authority.idle === true) {
      ready.push(channel);
    }
  }
  return ready;
}

/** 比较两个多渠道权威是否同一身份；可选忽略正常消息追加推进的 leafId。 */
export function sameRelayAuthority(
  left: RelayChannelAuthority,
  right: RelayChannelAuthority | undefined,
  options?: { ignoreLeaf?: boolean },
): boolean {
  return !!right
    && left.channel === right.channel
    && left.pid === right.pid
    && left.profile === right.profile
    && left.sessionId === right.sessionId
    && left.generation === right.generation
    && left.epoch === right.epoch
    && (options?.ignoreLeaf ? true : left.leafId === right.leafId)
    && left.targetKey === right.targetKey;
}

/** 绑定或清除指定会话当前活跃回合的渠道来源。 */
export function setActiveTurnOrigin(sessionId: string, origin: ChannelOrigin | undefined): void {
  const map = activeOriginRegistry();
  if (!origin) {
    map.delete(sessionId);
    return;
  }
  const target = origin.target ? Object.freeze({ ...origin.target }) : undefined;
  map.set(sessionId, Object.freeze({ channel: origin.channel, ...(target ? { target } : {}) }));
}

/** 读取当前活跃回合的渠道来源；若未显式设置，则回退检查当前激活的外来回合票据。 */
export function getActiveTurnOrigin(sessionId?: string): ChannelOrigin | undefined {
  const map = globals()[ACTIVE_TURN_ORIGIN_KEY];
  if (map instanceof Map) {
    if (sessionId !== undefined) {
      const explicit = map.get(sessionId) as ChannelOrigin | undefined;
      if (explicit) return explicit;
    } else if (map.size > 0) {
      const entries = Array.from(map.values()) as ChannelOrigin[];
      return entries[entries.length - 1];
    }
  }
  const foreign = getForeignChannelPort()?.active(sessionId);
  if (foreign) {
    return Object.freeze({
      channel: foreign.channel,
      target: Object.freeze({ ...foreign.target }),
    });
  }
  return undefined;
}
