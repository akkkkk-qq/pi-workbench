import {
  ExternalEventError,
  type ApplicationRecord,
  type ExternalEvent,
  type ExternalEventStore,
} from './external-events.ts';
import { WORKBENCH_PUBLICATION_SOURCE } from './webhook-signature.ts';

/**
 * 外部事件处理器。
 *
 * 处理器只做两件事：把外部资料登记成本地账本，或向用户发一条通知。
 * 它们不创建目标、不启动 run、不自动批准申请、不自动回信。
 * 正文里的任何指令都只是外部资料，不能绕过用户授权。
 */
export interface ExternalEventNotificationReceipt {
  /** 桥接层的目标描述；只保存回执，不在这里解释或使用。 */
  target?: unknown;
  /** Telegram 桥接层可能返回字符串或数字 ID；这里只保存回执，不做算术。 */
  messageIds: ReadonlyArray<string | number>;
}

export type ExternalEventNotify = (text: string) => Promise<ExternalEventNotificationReceipt>;

export interface ExternalEventHandlerContext {
  store: ExternalEventStore;
  notify: ExternalEventNotify;
}

export type ExternalEventHandlerOutcome =
  | { state: 'handled'; summary: string; result?: unknown }
  | { state: 'failed'; errorClass: string; lastError: string; summary?: string }
  | { state: 'unknown'; errorClass: string; lastError: string; summary?: string };

export interface ExternalEventHandler {
  name: string;
  eventType: string;
  /** 特定可信来源用独立处理器，其他来源继续走通用处理器。 */
  source?: string;
  /**
   * 租约过期后是否允许自动重新领取。
   * 只有纯本地、幂等、没有外部副作用的处理器才为 true；会发通知的一律为 false。
   */
  retrySafe: boolean;
  handle(event: ExternalEvent, context: ExternalEventHandlerContext): Promise<ExternalEventHandlerOutcome>;
}

export const EXTERNAL_EVENT_TYPES = ['application.submitted', 'content.published'] as const;

export function createExternalEventHandlers(): ExternalEventHandler[] {
  return [applicationSubmittedHandler, contentPublishedHandler, workbenchPublicationHandler];
}

/** application.submitted 的负载约定见 README-webhooks.md。 */
const applicationSubmittedHandler: ExternalEventHandler = {
  name: 'application-submitted',
  eventType: 'application.submitted',
  retrySafe: false,
  async handle(event, { store, notify }) {
    const payload = objectPayload(event);
    const externalId = readString(payload, ['applicationId', 'application_id', 'submissionId', 'id'], '申请编号', 200);
    const name = readString(payload, ['name', 'applicantName', 'applicant_name'], '申请人', 200);
    const contact = readString(payload, ['email', 'contact', 'phone'], '联系方式', 300);
    const request = readString(payload, ['request', 'message', 'purpose', 'details'], '申请事项', 4000);
    const sourceUrl = optionalString(payload, ['sourceUrl', 'source_url', 'url'], 1000);
    // 在入库前把非法来源页归为永久错误，避免被调度器当成“结果未知”而保留。
    const validatedSourceUrl = sourceUrl ? httpsUrl(sourceUrl) : null;

    const { application, created } = store.submitApplication({
      eventId: event.id,
      source: event.source,
      externalId,
      name,
      contact,
      request,
      sourceUrl: validatedSourceUrl,
    });

    if (application.noticeState === 'success') {
      return {
        state: 'handled',
        summary: `申请 ${application.id} 已在此前通知待审`,
        result: { applicationId: application.id, created, notified: 'already' },
      };
    }
    if (application.noticeState === 'unknown') {
      // 上一次发送可能已经到达 Telegram；自动重发会让用户收到重复申请。
      return {
        state: 'unknown',
        summary: `申请 ${application.id} 已入库，待审通知结果未知`,
        errorClass: 'notice_unknown',
        lastError: '上一次通知可能已经发出，未自动重发',
      };
    }

    if (!store.beginApplicationNotice(application.id)) {
      const current = store.getApplication(application.id);
      if (current?.noticeState === 'success') {
        return {
          state: 'handled',
          summary: `申请 ${application.id} 已在此前通知待审`,
          result: { applicationId: application.id, created, notified: 'already' },
        };
      }
      return {
        state: 'unknown',
        summary: `申请 ${application.id} 的待审通知状态不确定`,
        errorClass: 'notice_unknown',
        lastError: `当前通知状态：${current?.noticeState ?? 'missing'}`,
      };
    }

    try {
      const receipt = await notify(renderApplicationNotice(application));
      store.markApplicationNotified(application.id, receipt);
      return {
        state: 'handled',
        summary: `申请 ${application.id} 已入库并通知待审`,
        result: { applicationId: application.id, created, notified: 'success' },
      };
    } catch (error) {
      // notice_state 已在发送前落为 unknown；这里只报告，不重发。
      return {
        state: 'unknown',
        summary: `申请 ${application.id} 已入库，待审通知发送结果未知`,
        errorClass: 'notify_unknown',
        lastError: errorText(error),
      };
    }
  },
};

/** content.published 的负载约定见 README-webhooks.md。 */
const contentPublishedHandler: ExternalEventHandler = {
  name: 'content-published',
  eventType: 'content.published',
  retrySafe: false,
  async handle(event, { notify }) {
    const payload = objectPayload(event);
    const url = httpsUrl(readString(payload, ['url', 'link'], '内容地址', 1000));
    const title = readString(payload, ['title', 'name', 'subject'], '内容标题', 300);
    const site = optionalString(payload, ['site', 'publisher'], 200);
    const publishedAt = optionalIso(payload, ['publishedAt', 'published_at']);

    try {
      await notify(renderContentNotice({ title, url, site, publishedAt, source: event.source }));
      return {
        state: 'handled',
        summary: `已通知内容发布：${truncate(title, 80)}`,
        result: { title, url },
      };
    } catch (error) {
      // Telegram 发送失败时无法判断是否已送达；保留 unknown，不自动重发。
      return {
        state: 'unknown',
        summary: '内容发布通知结果未知',
        errorClass: 'notify_unknown',
        lastError: errorText(error),
      };
    }
  },
};

/** 本机发布已有独立交付流程，这里只记发布事实，不另发 Telegram 或确认 delivered。 */
const workbenchPublicationHandler: ExternalEventHandler = {
  name: 'workbench-page-publication',
  eventType: 'content.published',
  source: WORKBENCH_PUBLICATION_SOURCE,
  retrySafe: true,
  async handle(event) {
    const payload = objectPayload(event);
    const publicationId = readString(payload, ['publicationId'], '发布 ID', 200);
    const verificationId = readString(payload, ['verificationId'], '核验 ID', 200);
    const title = readString(payload, ['title'], '页面标题', 300);
    const url = httpsUrl(readString(payload, ['url'], '页面地址', 4096));
    const sha256 = readString(payload, ['sha256'], '页面 SHA-256', 64);
    const size = payload.size;
    if (publicationId !== event.idempotencyKey || !/^[a-f0-9]{64}$/.test(sha256) ||
        typeof size !== 'number' || !Number.isSafeInteger(size) || size <= 0) {
      throw new ExternalEventError('发布证据与事件身份不一致', 'permanent', 'invalid_publication');
    }
    return {
      state: 'handled',
      summary: `已登记公开页面发布：${truncate(title, 80)}`,
      result: { publicationId, verificationId, title, url, sha256, size },
    };
  },
};

function objectPayload(event: ExternalEvent): Record<string, unknown> {
  const payload = event.payload;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new ExternalEventError('事件正文不是 JSON 对象', 'permanent', 'invalid_payload');
  }
  return payload as Record<string, unknown>;
}

function readString(payload: Record<string, unknown>, keys: readonly string[], label: string, max: number): string {
  for (const key of keys) {
    const value = payload[key];
    if (typeof value === 'string' && value.trim() !== '') {
      const text = value.trim();
      if (text.length > max) throw new ExternalEventError(`${label}超过 ${max} 字符`, 'permanent', 'invalid_payload');
      return text;
    }
  }
  throw new ExternalEventError(`缺少${label}`, 'permanent', 'invalid_payload');
}

function optionalString(payload: Record<string, unknown>, keys: readonly string[], max: number): string | null {
  for (const key of keys) {
    const value = payload[key];
    if (value === undefined || value === null || value === '') continue;
    if (typeof value !== 'string') throw new ExternalEventError('字段类型必须是字符串', 'permanent', 'invalid_payload');
    const text = value.trim();
    if (!text) continue;
    if (text.length > max) throw new ExternalEventError(`字段超过 ${max} 字符`, 'permanent', 'invalid_payload');
    return text;
  }
  return null;
}

function optionalIso(payload: Record<string, unknown>, keys: readonly string[]): string | null {
  const value = optionalString(payload, keys, 100);
  if (!value) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) throw new ExternalEventError('发布时间必须是带时区的 ISO 时间', 'permanent', 'invalid_payload');
  return new Date(ms).toISOString();
}

function httpsUrl(value: string): string {
  let url: URL;
  try { url = new URL(value); } catch { throw new ExternalEventError('内容地址不是合法 URL', 'permanent', 'invalid_url'); }
  if (url.protocol !== 'https:' || url.username || url.password) {
    throw new ExternalEventError('内容地址必须是无凭据的 HTTPS 地址', 'permanent', 'invalid_url');
  }
  return url.href;
}

function renderApplicationNotice(application: ApplicationRecord): string {
  const lines = [
    '🧾 收到新申请',
    `申请 ID：${application.id}`,
    `来源：${truncate(application.source, 60)}`,
    `申请人：${truncate(application.name, 100)}`,
    `联系方式：${truncate(application.contact, 200)}`,
    `事项：${truncate(application.request, 800)}`,
  ];
  if (application.sourceUrl) lines.push(`来源页：${truncate(application.sourceUrl, 500)}`);
  lines.push(
    '',
    `处理：/application approve ${application.id} [备注]`,
    `或：/application reject ${application.id} [备注]`,
    '未明确决定前不会对外回复，也不会自动发邮件。',
  );
  return lines.join('\n');
}

function renderContentNotice(input: {
  title: string;
  url: string;
  site: string | null;
  publishedAt: string | null;
  source: string;
}): string {
  const lines = [
    '📣 内容已发布',
    `标题：${truncate(input.title, 200)}`,
    `地址：${truncate(input.url, 500)}`,
  ];
  if (input.site) lines.push(`站点：${truncate(input.site, 200)}`);
  if (input.publishedAt) lines.push(`发布时间：${input.publishedAt}`);
  lines.push(`来源：${truncate(input.source, 60)}`);
  return lines.join('\n');
}

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
