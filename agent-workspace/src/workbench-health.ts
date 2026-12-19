import { randomUUID } from 'node:crypto';
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute } from 'node:path';
import { currentRelayAuthority, currentRelayOwner, RELAY_OWNER_KEY } from './internal-control.ts';

export type HealthLifecycle = 'initializing' | 'ready' | 'failed' | 'stopped';

export interface TelegramHealthObservation {
  configured: boolean;
  ownership: 'held' | 'not_held' | 'unknown';
  transport: 'unverified';
}

export interface FeishuHealthObservation {
  configured: boolean;
  mode: 'off' | 'embedded';
  ownership: 'held' | 'absent';
  transport: 'unverified' | 'connected' | 'disconnected';
}

export interface ChannelsHealthObservation {
  telegram: TelegramHealthObservation;
  feishu?: FeishuHealthObservation;
}

export interface WorkbenchObservation {
  sessionReady: boolean;
  activity: 'idle' | 'busy' | 'unknown';
  controlRuntime: boolean;
  relayActive: boolean;
  telegram: TelegramHealthObservation;
  /** 可选多渠道观测白名单字段；严禁包含 chatId/appSecret/token 等路由或凭据数据。 */
  channels?: ChannelsHealthObservation;
}

export interface WorkbenchHeartbeat extends WorkbenchObservation {
  schemaVersion: 1;
  instanceId: string;
  generation: string;
  pid: number;
  observedAt: string;
  lifecycle: HealthLifecycle;
}

const RENAME_RETRY_DELAYS = [5, 15, 30, 50];

interface ReceiptRenameHooks {
  rename?: typeof renameSync;
  wait?: (ms: number) => void;
}

function waitForRenameRetry(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

const SLOT = Symbol.for('work-pi.workbench-health.v1');
interface Slot { active?: WorkbenchHealthReporter }
const root = globalThis as unknown as Record<symbol, Slot | undefined>;

/** Lock ownership is a live capability observation, not proof of Telegram connectivity. */
export function observeTelegramOwnership(sessionId?: string): 'held' | 'not_held' | 'unknown' {
  if (!sessionId || typeof (globalThis as unknown as Record<symbol, unknown>)[RELAY_OWNER_KEY] !== 'function') return 'unknown';
  try {
    const owner = currentRelayOwner();
    if (!owner) return 'not_held';
    return owner.pid === process.pid && owner.sessionId === sessionId ? 'held' : 'unknown';
  } catch { return 'unknown'; }
}

/** 观测当前主实例是否持有飞书内嵌通道权威；不推断远端网络投递结果。 */
export function observeFeishuOwnership(sessionId?: string): 'held' | 'absent' {
  if (!sessionId) return 'absent';
  try {
    const auth = currentRelayAuthority('feishu');
    return auth && auth.pid === process.pid && auth.sessionId === sessionId ? 'held' : 'absent';
  } catch { return 'absent'; }
}

function sanitizeTelegramOwnership(value: unknown): 'held' | 'not_held' | 'unknown' {
  return value === 'held' || value === 'not_held' ? value : 'unknown';
}

function sanitizeChannels(
  channels: ChannelsHealthObservation | undefined,
  fallbackTelegram: TelegramHealthObservation,
): ChannelsHealthObservation | undefined {
  if (!channels) return undefined;
  const tg = channels.telegram ?? fallbackTelegram;
  const sanitizedTelegram: TelegramHealthObservation = {
    configured: Boolean(tg.configured),
    ownership: sanitizeTelegramOwnership(tg.ownership),
    transport: 'unverified',
  };
  if (!channels.feishu) return { telegram: sanitizedTelegram };
  const fs = channels.feishu;
  const sanitizedFeishu: FeishuHealthObservation = {
    configured: Boolean(fs.configured),
    mode: fs.mode === 'embedded' ? 'embedded' : 'off',
    ownership: fs.ownership === 'held' ? 'held' : 'absent',
    transport: fs.transport === 'connected' || fs.transport === 'disconnected' ? fs.transport : 'unverified',
  };
  return { telegram: sanitizedTelegram, feishu: sanitizedFeishu };
}

export class WorkbenchHealthReporter {
  readonly generation = randomUUID();
  #lifecycle: HealthLifecycle = 'initializing';
  #timer?: ReturnType<typeof setInterval>;
  #disposed = false;
  #lastWarning = -Infinity;
  constructor(
    readonly path: string,
    readonly instanceId: string,
    readonly observe: () => WorkbenchObservation,
    readonly now: () => number = Date.now,
    readonly onError: () => void = () => {},
    private readonly renameHooks: ReceiptRenameHooks = {},
  ) {}
  start(): void {
    if (this.#disposed || this.#timer) return;
    root[SLOT]?.active?.dispose();
    (root[SLOT] ??= {}).active = this;
    this.publish();
    this.#timer = setInterval(() => this.publish(), 2000);
    this.#timer.unref();
  }
  ready(): void { if (!this.#disposed) { this.#lifecycle = 'ready'; this.publish(); } }
  failed(): void { if (!this.#disposed) { this.#lifecycle = 'failed'; this.publish(); } }
  publish(): void {
    if (this.#disposed || root[SLOT]?.active !== this) return;
    const temporary = `${this.path}.${this.generation}.tmp`;
    try {
      const observation = this.observe();
      const telegram: TelegramHealthObservation = {
        configured: Boolean(observation.telegram.configured),
        ownership: sanitizeTelegramOwnership(observation.telegram.ownership),
        transport: 'unverified',
      };
      const channels = sanitizeChannels(observation.channels, telegram);
      // 显式白名单拷贝：绝不落盘模型输入、chatId、appSecret、token、邮件或任务数据。
      const heartbeat: WorkbenchHeartbeat = {
        schemaVersion: 1, instanceId: this.instanceId, generation: this.generation,
        pid: process.pid, observedAt: new Date(this.now()).toISOString(), lifecycle: this.#lifecycle,
        sessionReady: observation.sessionReady, activity: observation.activity,
        controlRuntime: observation.controlRuntime, relayActive: observation.relayActive,
        telegram,
        ...(channels ? { channels } : {}),
      };
      mkdirSync(dirname(this.path), { recursive: true });
      writeFileSync(temporary, JSON.stringify(heartbeat));
      const { rename = renameSync, wait = waitForRenameRetry } = this.renameHooks;
      // Windows 共享冲突期间保留上一份完整回执，只重试原子替换。
      for (let attempt = 0; ; attempt++) {
        try {
          rename(temporary, this.path);
          break;
        } catch (error) {
          const delay = RENAME_RETRY_DELAYS[attempt];
          const code = (error as NodeJS.ErrnoException | null)?.code;
          if (delay === undefined || (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY')) throw error;
          wait(delay);
        }
      }
    } catch {
      // Losing a diagnostic cannot take down coordination; readers expire the previous report.
      const now = this.now();
      if (now - this.#lastWarning >= 60000) {
        this.#lastWarning = now;
        try { this.onError(); } catch { /* diagnostics must never replace the real failure */ }
      }
    } finally { try { rmSync(temporary, { force: true }); } catch { /* only our temporary file */ } }
  }
  dispose(): void {
    if (this.#disposed) return;
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = undefined;
    if (root[SLOT]?.active === this) {
      if (this.#lifecycle !== 'failed') this.#lifecycle = 'stopped';
      this.publish();
      delete root[SLOT]!.active;
    }
    this.#disposed = true;
  }
}

/** Only a launcher-managed main instance opts in. Auxiliary sessions never write health. */
export function createWorkbenchHealthReporter(
  observe: () => WorkbenchObservation,
  onError: () => void,
): WorkbenchHealthReporter | undefined {
  const path = process.env.PI_AGENT_WORKBENCH_HEALTH_PATH;
  const instanceId = process.env.PI_AGENT_WORKBENCH_INSTANCE_ID;
  if (process.env.PI_AGENT_WORKSPACE_ROLE !== 'main' || !path || !instanceId) return undefined;
  if (!isAbsolute(path) || basename(path) !== 'workbench-health.json' || basename(dirname(path)) !== '.runtime' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(instanceId)) return undefined;
  return new WorkbenchHealthReporter(path, instanceId, observe, Date.now, onError);
}
