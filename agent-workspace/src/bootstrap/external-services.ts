/**
 * 邮件、外部事件/Webhook、电脑操作能力、视觉验收与服务账号巡检装配模块。
 */
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerTelegramCommand } from "@llblab/pi-telegram/commands";
import { sendTelegramView } from "@llblab/pi-telegram/delivery";
import { applicationGoalId } from "../application-approval-relay.ts";
import { withTelegramError } from "../channels/telegram/command-error.ts";
import { registerComputerUseCapabilityTool } from "../computer-use-capabilities.ts";
import type { DeliveryProtocol } from "../delivery-protocol.ts";
import { ExternalEventDispatcher } from "../external-event-dispatcher.ts";
import { createExternalEventHandlers, EXTERNAL_EVENT_TYPES } from "../external-event-handlers.ts";
import { registerExternalEventTools } from "../external-event-tools.ts";
import { ExternalEventStore } from "../external-events.ts";
import { MailStore, registerMail } from "../mail.ts";
import { PagePublicationWebhook } from "../page-publication-webhook.ts";
import { qqMailConfig } from "../qq-mail.ts";
import type { RelayInbox } from "../relay-inbox.ts";
import { resendMailConfig } from "../resend-mail.ts";
import { ServiceAccountMonitor } from "../service-account-monitor.ts";
import { smtpMailConfig } from "../smtp-mail.ts";
import { registerVisualQaTool } from "../visual-qa.ts";
import { startWebhookIngress } from "../webhook-ingress.ts";
import {
  describeError,
  envPositiveNumber,
  type BootstrapPaths,
  type CleanupRegistrar,
  type DiagnosticReporter,
  type ExternalIngressState,
} from "./types.ts";

/** 装配本地邮件账本、Resend/QQ/SMTP 适配、/maildraft 与 /mailapprove 授权命令及关闭清理。 */
export function setupMailService(deps: {
  pi: ExtensionAPI;
  background: boolean;
  paths: BootstrapPaths;
  delivery: DeliveryProtocol;
  disposers: Array<() => void>;
  getExternalEvents: () => ExternalEventStore | undefined;
  onCleanup: CleanupRegistrar;
}): void {
  const { pi, background, paths, delivery, disposers, getExternalEvents, onCleanup } = deps;
  const smtpMail = smtpMailConfig();
  const mailDb = process.env.PI_AGENT_MAIL_DB || join(paths.piDir, "mail", "mail.db");
  const mailStore = new MailStore(mailDb);
  // 附件落盘目录与邮件账本同卷，随 PI_AGENT_MAIL_DB 一起迁移；只有 Resend 接收器会下载附件。
  const mailAttachmentRoot = join(dirname(mailDb), "attachments");
  const resendMail = process.env.PI_AGENT_MAIL_SOURCE === "resend"
    ? resendMailConfig(mailStore, mailAttachmentRoot)
    : undefined;
  const qqMail = resendMail ?? qqMailConfig(paths.piDir);
  if (background) mailStore.reconcileStaleSubmissions();
  const stopMail = registerMail(pi, {
    background,
    db: mailDb,
    store: mailStore,
    inbox: process.env.PI_AGENT_MAIL_INBOX || qqMail.inbox,
    account: qqMail.account,
    mode: process.env.PI_AGENT_MAIL_SOURCE === "resend" ? "resend_api" : qqMail.sync ? "qq_imap" : "local_json",
    sync: qqMail.sync,
    syncAttachments: resendMail?.syncAttachments,
    attachmentRoot: resendMail ? mailAttachmentRoot : undefined,
    sendMail: smtpMail.sendMail,
    async send(text) {
      const result = await sendTelegramView({ text, parseMode: "plain" }, { scope: { kind: "aggregate" } });
      if (!result.ok || !result.value.messageIds.length) throw Error("邮件通知回执未知");
      return { target: result.value.target, messageIds: result.value.messageIds };
    },
  });
  disposers.push(registerTelegramCommand({
    name: "maildraft",
    description: "查看待批准邮件草稿全文",
    showInMenu: false,
    order: 20,
    handler: async (ctx) => withTelegramError(ctx, async () => {
      const id = ctx.args.trim();
      if (!id) throw Error("用法：/maildraft <草稿 ID>");
      const draft = mailStore.outbox(id) as Record<string, unknown> | undefined;
      if (!draft) throw Error("草稿不存在");
      await ctx.reply(`邮件草稿 ${draft.id}\n目标：${draft.goal_id}\n状态：${draft.state}\n收件人：${(JSON.parse(String(draft.recipients)) as string[]).join(", ")}\n抄送：${(JSON.parse(String(draft.cc)) as string[]).join(", ") || "无"}\n主题：${draft.subject}\n\n${draft.body}\n\n批准：/mailapprove ${draft.id}`);
    }),
  }));
  disposers.push(registerTelegramCommand({
    name: "mailapprove",
    description: "批准一封邮件草稿发送",
    showInMenu: false,
    order: 20,
    handler: async (ctx) => withTelegramError(ctx, async () => {
      const match = ctx.args.trim().match(/^(\S+)(?:\s+(\d+))?$/u);
      if (!match) throw Error("用法：/mailapprove <草稿 ID> [有效分钟数]");
      const draft = mailStore.outbox(match[1]) as Record<string, unknown> | undefined;
      if (!draft || draft.state !== "draft") throw Error("草稿不存在或当前状态不能批准");
      const goalId = String(draft.goal_id);
      const approvedAppId = applicationGoalId(goalId);
      if (approvedAppId !== undefined) {
        const app = getExternalEvents()?.getApplication(approvedAppId);
        if (!app || app.status !== "approved") throw Error("关联的外部申请不存在或尚未批准");
      } else {
        delivery.getGoal(goalId);
      }
      const minutes = Math.max(1, Math.min(1440, Number(match[2] || 15)));
      const grant = mailStore.createGrant({
        goalId: String(draft.goal_id),
        draftId: String(draft.id),
        recipients: [...JSON.parse(String(draft.recipients)), ...JSON.parse(String(draft.cc))],
        actions: ["send"],
        expiresAt: new Date(Date.now() + minutes * 60_000).toISOString(),
        maxUses: 1,
      }) as Record<string, unknown>;
      await ctx.reply(`草稿 ${draft.id} 已获一次发信授权。授权 ${grant.id}，${minutes} 分钟内有效。请让 Agent 调用 mail_send。`);
    }),
  }));
  onCleanup("mail", () => stopMail());
}

/** 装配外部事件账本、电脑操作能力、视觉验收、本机页面发布上报、申请审批命令、服务账号巡检与 Webhook 接收器。 */
export async function setupExternalEventsAndWebhooks(deps: {
  pi: ExtensionAPI;
  background: boolean;
  paths: BootstrapPaths;
  relayInbox: RelayInbox;
  disposers: Array<() => void>;
  onCleanup: CleanupRegistrar;
  report: DiagnosticReporter;
  onExternalEventsReady: (store: ExternalEventStore) => void;
  onPagePublicationWebhookReady: (publisher: PagePublicationWebhook) => void;
}): Promise<void> {
  const {
    pi,
    background,
    paths,
    relayInbox,
    disposers,
    onCleanup,
    report,
    onExternalEventsReady,
    onPagePublicationWebhookReady,
  } = deps;

  // 外部事件入口：签名 Webhook → 持久账本 → 通知/待审。
  // 库不可用时只关闭这一项能力，不阻塞既有邮件、调度和交付链。
  let externalEvents: ExternalEventStore | undefined;
  let externalDispatcher: ExternalEventDispatcher | undefined;
  let pagePublicationWebhook: PagePublicationWebhook | undefined;
  const externalIngress: ExternalIngressState = {};
  try {
    const eventsDb = process.env.PI_AGENT_EVENTS_DB || join(paths.piDir, "events", "events.db");
    externalEvents = new ExternalEventStore(eventsDb);
    onExternalEventsReady(externalEvents);
    onCleanup("external-events", () => externalEvents?.close());
    registerExternalEventTools(pi, {
      store: externalEvents,
      ingress: () => externalIngress,
      dispatcher: () => externalDispatcher,
      pagePublications: () => pagePublicationWebhook?.status(),
      allowMutations: background,
    });
  } catch (error) {
    report("[agent-workspace] external event store unavailable", error);
  }

  registerComputerUseCapabilityTool(pi, {
    agentDir: paths.piDir,
    egoBindingsDbPath: join(paths.piDir, "ego-task-bindings.db"),
    externalEvents,
    webhookStatus: () => externalIngress,
  });
  registerVisualQaTool(pi, join(paths.piDir, "visual-qa"));

  const localPublicationSecret = background && process.env.PI_AGENT_WEBHOOK_ENABLED === "1"
    ? randomBytes(32).toString("hex")
    : undefined;
  if (localPublicationSecret) {
    try {
      const publisher = new PagePublicationWebhook(paths.deliveryDbPath, {
        secret: localPublicationSecret,
        logger: (message) => report(`[agent-workspace] ${message}`),
      });
      pagePublicationWebhook = publisher;
      onPagePublicationWebhookReady(publisher);
      onCleanup("page-publication-webhook-db", () => publisher.close());
    } catch {
      report("[agent-workspace] 页面发布上报账本不可用；既有页面交付不依赖该账本。");
    }
  }

  if (!background || !externalEvents) return;

  const eventStore = externalEvents;
  const short = (value: string, max: number) => (value.length > max ? `${value.slice(0, max)}…` : value);
  disposers.push(registerTelegramCommand({
    name: "applications",
    description: "查看待审外部申请",
    showInMenu: true,
    emoji: "🧾",
    order: 24,
    handler: async (ctx) => withTelegramError(ctx, async () => {
      const pending = eventStore.listApplications({ status: "pending_review", limit: 10 });
      if (!pending.length) {
        await ctx.reply("当前没有待审申请。");
        return;
      }
      const body = pending.map((application) => [
        application.id,
        `${short(application.name, 80)}｜${short(application.contact, 120)}`,
        short(application.request, 160),
      ].join("\n")).join("\n\n");
      await ctx.reply(`待审申请（${eventStore.countApplications("pending_review")}）：\n\n${body}\n\n批准：/application approve <ID> [备注]\n拒绝：/application reject <ID> [备注]`);
    }),
  }));
  disposers.push(registerTelegramCommand({
    name: "application",
    description: "批准或拒绝一条待审申请",
    showInMenu: false,
    emoji: "✅",
    order: 24,
    handler: async (ctx) => withTelegramError(ctx, async () => {
      const match = ctx.args.trim().match(/^(approve|reject)\s+(\S+)(?:\s+([\s\S]+))?$/u);
      if (!match) throw Error("用法：/application approve|reject <申请 ID> [备注]");
      const decision = match[1] === "approve" ? "approved" : "rejected";
      const application = eventStore.decideApplication(match[2], decision, {
        evidence: `用户通过 Telegram 命令作出决定：/application ${ctx.args.trim()}`,
        reason: match[3]?.trim() || null,
        decidedBy: "telegram-command",
        queueApprovalRelay: decision === "approved",
      });
      eventStore.flushApprovalRelays((draft) => relayInbox.enqueue(draft));
      const refreshed = eventStore.getApplication(application.id) ?? application;
      if (decision === "approved" && refreshed.relayState === "queued") {
        await ctx.reply(`申请 ${refreshed.id} 已记录为批准。\n这只是本地决定记录，不会自动发邮件；已安排主助手起草回复草稿，生成后可用 /maildraft 查看并用 /mailapprove 授权发送。`);
        return;
      }
      await ctx.reply(`申请 ${refreshed.id} 已记录为${decision === "approved" ? "批准" : "拒绝"}。\n这只是本地决定记录，不会自动发邮件或回复申请人。`);
    }),
  }));

  externalDispatcher = new ExternalEventDispatcher({
    store: eventStore,
    handlers: createExternalEventHandlers(),
    notify: async (text) => {
      const result = await sendTelegramView({ text, parseMode: "plain" }, { scope: { kind: "aggregate" } });
      if (!result.ok || !result.value.messageIds.length) throw Error("外部事件通知回执未知");
      return { target: result.value.target, messageIds: result.value.messageIds };
    },
    intervalMs: envPositiveNumber("PI_AGENT_EXTERNAL_EVENT_INTERVAL_MS"),
    batchSize: envPositiveNumber("PI_AGENT_EXTERNAL_EVENT_BATCH"),
    logger: (message) => report(`[agent-workspace] ${message}`),
  });
  onCleanup("external-event-dispatcher", () => externalDispatcher?.stop());
  externalDispatcher.start();

  const serviceAccountMonitor = new ServiceAccountMonitor({
    store: eventStore,
    notify: async (text) => {
      const result = await sendTelegramView({ text, parseMode: "plain" }, { scope: { kind: "aggregate" } });
      if (!result.ok || !result.value.messageIds.length) throw Error("服务账号健康告警回执未知");
    },
    intervalMs: envPositiveNumber("PI_AGENT_SERVICE_ACCOUNT_MONITOR_MS"),
    expiringSoonDays: envPositiveNumber("PI_AGENT_SERVICE_ACCOUNT_WARN_DAYS"),
    logger: (message) => report(`[agent-workspace] ${message}`),
  });
  onCleanup("service-account-monitor", () => serviceAccountMonitor.stop());
  serviceAccountMonitor.start();

  if (!localPublicationSecret) return;

  const secret = process.env.PI_AGENT_WEBHOOK_SECRET ?? "";
  if (secret.length < 32) {
    externalIngress.error = "PI_AGENT_WEBHOOK_SECRET 缺失或少于 32 字符";
    report(`[agent-workspace] webhook 未启动：${externalIngress.error}`);
    return;
  }

  try {
    const allowedSources = (process.env.PI_AGENT_WEBHOOK_SOURCES ?? "")
      .split(",").map((value) => value.trim()).filter(Boolean);
    const handle = await startWebhookIngress({
      store: eventStore,
      secret,
      localPublicationSecret: pagePublicationWebhook ? localPublicationSecret : undefined,
      host: process.env.PI_AGENT_WEBHOOK_HOST || "127.0.0.1",
      port: process.env.PI_AGENT_WEBHOOK_PORT === "0" ? 0 : envPositiveNumber("PI_AGENT_WEBHOOK_PORT") ?? 8787,
      allowedTypes: EXTERNAL_EVENT_TYPES,
      allowedSources,
      maxBodyBytes: envPositiveNumber("PI_AGENT_WEBHOOK_MAX_BODY_BYTES") ?? 64 * 1024,
      maxSkewSeconds: envPositiveNumber("PI_AGENT_WEBHOOK_MAX_SKEW_SECONDS") ?? 300,
      rateLimitPerMinute: envPositiveNumber("PI_AGENT_WEBHOOK_RATE_PER_MINUTE") ?? 120,
      allowNonLoopback: process.env.PI_AGENT_WEBHOOK_ALLOW_NON_LOOPBACK === "1",
      logger: (message) => report(`[agent-workspace] ${message}`),
    });
    externalIngress.handle = handle;
    onCleanup("webhook-ingress", () => handle.close());
    if (pagePublicationWebhook && handle.loopbackHost) {
      const publisher = pagePublicationWebhook;
      // 先等上报请求结束，再关接收端与数据库。
      onCleanup("page-publication-webhook", () => publisher.stop());
      publisher.start({ host: handle.loopbackHost, port: handle.port });
    } else if (pagePublicationWebhook) {
      report("[agent-workspace] 页面发布上报等待回环 Webhook；不会发往非回环监听地址。");
    }
  } catch (error) {
    externalIngress.error = describeError(error);
    report("[agent-workspace] webhook 未启动", error);
  }
}
