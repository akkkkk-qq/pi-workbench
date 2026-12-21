import type { ExternalEventStore, ServiceAccountView } from './external-events.ts';

/**
 * 服务账号与认证凭据的主动健康巡检器。
 *
 * 解决服务账号台账停留在静态登记表的问题：
 * 主 Pi 定期扫描所有非 revoked 服务账号，识别：
 * - missing_ref（环境变量缺失或文件/DPAPI 密文不存在）
 * - expired（已过 expires_at）
 * - stalled（rotating 状态超过 24 小时未完成）
 * - expiring_soon（距 expires_at 不足 7 天）
 *
 * 按 (accountId, issue, UTC日期) 去重通知：
 * 发送前先记为 unknown 防止失败后连环刷屏；同一问题当天只提醒一次，账号恢复健康后自动解除抑制。
 * 通知内容严格不包含任何凭据明文。
 */

export type ServiceAccountAlertKind = 'missing_ref' | 'expired' | 'stalled' | 'expiring_soon';

export interface ServiceAccountAlert {
  accountId: string;
  service: string;
  label: string;
  issue: ServiceAccountAlertKind;
  detail: string;
  expiresAt: string | null;
}

export interface ServiceAccountMonitorOptions {
  store: ExternalEventStore;
  notify: (text: string, alerts: ServiceAccountAlert[]) => Promise<void>;
  intervalMs?: number;
  expiringSoonDays?: number;
  now?: () => number;
  logger?: (message: string) => void;
}

const DEFAULT_INTERVAL_MS = 60 * 60 * 1000;
const DEFAULT_EXPIRING_SOON_DAYS = 7;

export function evaluateServiceAccountAlerts(
  accounts: ServiceAccountView[],
  nowMs: number,
  expiringSoonDays = DEFAULT_EXPIRING_SOON_DAYS,
): ServiceAccountAlert[] {
  const expiringSoonMs = expiringSoonDays * 24 * 60 * 60 * 1000;
  const alerts: ServiceAccountAlert[] = [];
  for (const account of accounts) {
    if (account.state === 'revoked') continue;
    if (account.health.configured === 'no') {
      alerts.push({
        accountId: account.id,
        service: account.service,
        label: account.label,
        issue: 'missing_ref',
        detail: `凭据引用不可用（${account.credentialRef.split(':')[0]} 引用缺失或为空）`,
        expiresAt: account.expiresAt,
      });
      continue;
    }
    if (account.health.expired) {
      alerts.push({
        accountId: account.id,
        service: account.service,
        label: account.label,
        issue: 'expired',
        detail: `已于 ${account.expiresAt} 过期，请及时轮换凭据`,
        expiresAt: account.expiresAt,
      });
      continue;
    }
    if (account.health.stalled) {
      alerts.push({
        accountId: account.id,
        service: account.service,
        label: account.label,
        issue: 'stalled',
        detail: '凭据轮换状态已停滞超过 24 小时，请核查并调用 service_account_rotate 收口',
        expiresAt: account.expiresAt,
      });
      continue;
    }
    if (account.expiresAt) {
      const remainingMs = Date.parse(account.expiresAt) - nowMs;
      if (Number.isFinite(remainingMs) && remainingMs > 0 && remainingMs <= expiringSoonMs) {
        const remainingDays = Math.max(1, Math.ceil(remainingMs / (24 * 60 * 60 * 1000)));
        alerts.push({
          accountId: account.id,
          service: account.service,
          label: account.label,
          issue: 'expiring_soon',
          detail: `将在 ${remainingDays} 天内过期（${account.expiresAt}）`,
          expiresAt: account.expiresAt,
        });
      }
    }
  }
  return alerts;
}

export function formatServiceAccountAlertNotice(alerts: ServiceAccountAlert[]): string {
  const lines = [
    `🔐 服务账号健康巡检发现 ${alerts.length} 项待处理：`,
    ...alerts.map(alert => `• [${alert.issue}] ${alert.service}/${alert.label}：${alert.detail}`),
    `请核对凭据状态，轮换完成后可通过 service_account_rotate 更新记录。`,
  ];
  return lines.join('\n');
}

export class ServiceAccountMonitor {
  #store: ExternalEventStore;
  #notify: (text: string, alerts: ServiceAccountAlert[]) => Promise<void>;
  #intervalMs: number;
  #expiringSoonDays: number;
  #now: () => number;
  #logger: (message: string) => void;
  #timer: ReturnType<typeof setInterval> | undefined;
  #busy = false;
  #stopped = false;
  /** 记录已尝试通知的告警键，避免同日重复提醒或在发送结果未知时盲目重发。 */
  #notified = new Map<string, 'unknown' | 'sent'>();

  constructor(options: ServiceAccountMonitorOptions) {
    this.#store = options.store;
    this.#notify = options.notify;
    this.#intervalMs = Math.max(1000, options.intervalMs ?? DEFAULT_INTERVAL_MS);
    this.#expiringSoonDays = Math.max(1, options.expiringSoonDays ?? DEFAULT_EXPIRING_SOON_DAYS);
    this.#now = options.now ?? Date.now;
    this.#logger = options.logger ?? (() => {});
  }

  async tick(): Promise<{ checked: number; alerted: number; skipped: number }> {
    if (this.#busy || this.#stopped) return { checked: 0, alerted: 0, skipped: 0 };
    this.#busy = true;
    try {
      const nowMs = this.#now();
      const dayBucket = new Date(nowMs).toISOString().slice(0, 10);
      const accounts = this.#store.listServiceAccounts();
      const alerts = evaluateServiceAccountAlerts(accounts, nowMs, this.#expiringSoonDays);

      // 账号恢复健康后清理旧告警键，确保未来再次异常时能够重新触发提醒。
      const activeAccountIssues = new Set(alerts.map(item => `${item.accountId}:${item.issue}`));
      for (const key of [...this.#notified.keys()]) {
        const prefix = key.split(':').slice(0, 2).join(':');
        if (!activeAccountIssues.has(prefix)) this.#notified.delete(key);
      }

      const fresh: ServiceAccountAlert[] = [];
      let skipped = 0;
      for (const alert of alerts) {
        const key = `${alert.accountId}:${alert.issue}:${dayBucket}`;
        if (this.#notified.has(key)) {
          skipped += 1;
          continue;
        }
        fresh.push(alert);
      }
      if (!fresh.length) return { checked: accounts.length, alerted: 0, skipped };

      for (const alert of fresh) {
        this.#notified.set(`${alert.accountId}:${alert.issue}:${dayBucket}`, 'unknown');
      }
      try {
        await this.#notify(formatServiceAccountAlertNotice(fresh), fresh);
        for (const alert of fresh) {
          this.#notified.set(`${alert.accountId}:${alert.issue}:${dayBucket}`, 'sent');
        }
        return { checked: accounts.length, alerted: fresh.length, skipped };
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        this.#logger(`服务账号健康告警发送失败（已保留 unknown，不自动重发）：${msg}`);
        return { checked: accounts.length, alerted: 0, skipped };
      }
    } finally {
      this.#busy = false;
    }
  }

  start(): void {
    if (this.#timer || this.#stopped) return;
    this.#timer = setInterval(() => void this.tick(), this.#intervalMs);
    this.#timer.unref();
  }

  stop(): void {
    this.#stopped = true;
    if (this.#timer) {
      clearInterval(this.#timer);
      this.#timer = undefined;
    }
  }

  status(): { running: boolean; trackedAlerts: number } {
    return {
      running: Boolean(this.#timer) && !this.#stopped,
      trackedAlerts: this.#notified.size,
    };
  }
}
