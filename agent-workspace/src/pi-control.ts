/**
 * Telegram 会话控制：/new、/restart、/pi_status 与 /pi_logs。
 *
 * 第一版策略：只在主实例、Telegram 已接管且空闲（无对话回合、无排队消息、无其他控制操作）
 * 时受理；忙碌时明确拒绝。受理后经监督器批准，再在提交前做一次最终空闲核查，然后调用 Pi
 * 受支持的 `ctx.shutdown()` 优雅退出；替代实例由监督器拉起，并在此处登记会话就绪证据。
 * 完成通知与操作完成分开记录：通知失败绝不触发再次新建或重启。
 *
 * /pi_logs 是只读排障命令：只取日志尾部固定字节数，不整读文件、不执行任何控制动作，
 * 因此不受上面"主实例 + 空闲"的受理条件约束。
 *
 * 门面保持对外导出 100% 兼容，内部按职责拆分至 `./pi-control/{log-tail,notices,guards}.ts`。
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { registerTelegramCommand } from "@llblab/pi-telegram/commands";
import { registerTelegramUpdateHandler, type TelegramUpdateExecutionFence } from "@llblab/pi-telegram/updates";
import {
  currentRelayAuthority,
  currentRelayOwner,
  listHeldRelayAuthorities,
  type ChannelOrigin,
  type RelayChannelAuthority,
  type RelayChannelId,
  type RuntimeRelayOwner,
} from "./internal-control.ts";
import type { ChannelRouter } from "./channel-router.ts";
import {
  CONTROL_DIR_ENV,
  INSTANCE_ID_ENV,
  NOTICE_MAX_ATTEMPTS,
  SELFTEST_ENV,
  claimActiveOp,
  claimNotice,
  ensureControlLayout,
  opFilePath,
  readActiveClaim,
  readJsonFile,
  readOp,
  readRecentOps,
  readSupervisorRecord,
  releaseActiveClaim,
  shortId,
  summarizeOp,
  validateRequest,
  writeInstanceRecord,
  writeJsonAtomic,
  resolveControlDir,
} from "./pi-control-files.mjs";
import type {
  PiControlOp,
  PiControlRequest,
  PiControlSessionRef,
} from "./pi-control-files.mjs";
import {
  checkControlPreconditions,
  checkThreadGuard,
  supervisorStatusText,
} from "./pi-control/guards.ts";
import {
  DEFAULT_LOG_FILE_NAME,
  LOG_DIR_RELATIVE,
  LOG_FILE_ENV,
  LOG_TAIL_CHARS,
  LOG_TAIL_LINES,
  LOG_TAIL_MAX_BYTES,
  WORKSPACE_ROOT_ENV,
  clipText,
  formatLogsText,
  readLogTail,
  redactLogText,
  resolveWorkbenchLogPath,
  resolveWorkspaceRoot,
  type LogTailResult,
} from "./pi-control/log-tail.ts";
import {
  defaultSendNotice,
  formatControlNotice,
  noticeOrigin,
} from "./pi-control/notices.ts";

export {
  DEFAULT_LOG_FILE_NAME,
  LOG_DIR_RELATIVE,
  LOG_FILE_ENV,
  LOG_TAIL_CHARS,
  LOG_TAIL_LINES,
  LOG_TAIL_MAX_BYTES,
  WORKSPACE_ROOT_ENV,
  clipText,
  readLogTail,
  redactLogText,
  resolveWorkbenchLogPath,
  resolveWorkspaceRoot,
  type LogTailResult,
};

export type ControlKind = "new" | "restart";

export interface PiControlDeps {
  agentDir: string;
  background: boolean;
  now?: () => number;
  relayOwner?: () => RuntimeRelayOwner | undefined;
  /** 多渠道权威查询覆写（缺省按渠道读取内部权威注册表，Telegram 兼容 relayOwner）。 */
  relayAuthority?: (channel: RelayChannelId) => RelayChannelAuthority | undefined;
  /** 返回当前全部在线已持有通道权威，用于提交前跨通道空闲核验。 */
  heldAuthorities?: () => RelayChannelAuthority[];
  /** 可选多渠道路由器：未提供 sendNotice 时按发起渠道投递完成通知。 */
  channelRouter?: ChannelRouter;
  sendNotice?: (text: string, origin?: ChannelOrigin) => Promise<{ ok: true; messageIds: readonly (number | string)[] } | { ok: false; error: string }>;
  /** 完成通知发送失败后的有限重试退避间隔与最大尝试次数。 */
  noticeRetryBackoffMs?: number;
  noticeMaxAttempts?: number;
  log?: (message: string, error?: unknown) => void;
  env?: NodeJS.ProcessEnv;
  pollIntervalMs?: number;
  approvalTimeoutMs?: number;
  readyBridgeWaitMs?: number;
  commitDelayMs?: number;
  sendControlReply?: (text: string, target: { chatId: number; threadId?: number }, messageId: number) => Promise<void>;
  /** /pi_logs 读取的日志文件名（默认 logFileTail 的 DEFAULT_LOG_FILE_NAME），只允许纯文件名。 */
  logFile?: string;
  /** 日志所在的工作区根目录；由装配方显式传入，缺省时按模块位置推导（见 resolveWorkspaceRoot）。 */
  workspaceRoot?: string;
}

/** 会话上下文只在 session_start 时刷新；这里只保存上下文与退出句柄，会话身份按需实时读取。 */
interface SessionRef {
  ctx: ExtensionContext;
  mode: string;
}

interface PendingCommit {
  opId: string;
  deadlineMs: number;
}

export class PiControl {
  private readonly deps: Required<Pick<PiControlDeps, "agentDir" | "background" | "now" | "pollIntervalMs" | "approvalTimeoutMs" | "readyBridgeWaitMs" | "noticeRetryBackoffMs" | "noticeMaxAttempts">> & PiControlDeps;
  private readonly controlDir: string | undefined;
  private readonly instanceId: string | undefined;
  private readonly log: (message: string, error?: unknown) => void;
  private session: SessionRef | undefined;
  private pendingCommit: PendingCommit | undefined;
  private timer: NodeJS.Timeout | undefined;
  private committing = false;
  private readyWritten = new Set<string>();
  private selftestTriggered = false;
  private selftestAttempts = 0;
  private noticeRunning = false;
  private replyPending = false;

  constructor(deps: PiControlDeps) {
    const env = deps.env ?? process.env;
    this.deps = {
      ...deps,
      now: deps.now ?? Date.now,
      pollIntervalMs: deps.pollIntervalMs ?? 400,
      approvalTimeoutMs: deps.approvalTimeoutMs ?? 15_000,
      readyBridgeWaitMs: deps.readyBridgeWaitMs ?? 20_000,
      noticeRetryBackoffMs: Math.max(0, deps.noticeRetryBackoffMs ?? 5_000),
      noticeMaxAttempts: Math.max(1, deps.noticeMaxAttempts ?? NOTICE_MAX_ATTEMPTS),
    };
    this.controlDir = env[CONTROL_DIR_ENV] || (deps.background ? resolveControlDir(deps.agentDir) : undefined);
    this.instanceId = env[INSTANCE_ID_ENV] || undefined;
    this.log = deps.log ?? (() => {});
  }

  /** 注册 Telegram 命令；授权与菜单仍由桥接机制负责。 */
  register(): Array<() => void> {
    const disposers: Array<() => void> = [];
    disposers.push(registerTelegramUpdateHandler((update, execution) => this.handleControlUpdate(update, execution)));
    disposers.push(registerTelegramCommand({
      name: "new",
      description: "新建空白会话（旧会话历史保留）",
      showInMenu: true,
      emoji: "🆕",
      order: 31,
      handler: (ctx) => this.handleSubmitCommand(ctx, "new"),
    }));
    disposers.push(registerTelegramCommand({
      name: "restart",
      description: "重启主 Pi 并恢复当前会话",
      showInMenu: true,
      emoji: "🔄",
      order: 32,
      handler: (ctx) => this.handleSubmitCommand(ctx, "restart"),
    }));
    disposers.push(registerTelegramCommand({
      name: "pi_status",
      description: "当前会话、主实例与最近控制操作",
      showInMenu: true,
      emoji: "📡",
      order: 33,
      handler: async (ctx) => { await ctx.reply(this.statusText()); },
    }));
    /**
     * /pi_logs：日志尾部。与上游一致不进菜单（showInMenu: false），且不需要 emoji。
     * 只读、不改状态，因此不做主实例/空闲门禁；任何异常都转成一段可读提示，绝不抛出。
     */
    disposers.push(registerTelegramCommand({
      name: "pi_logs",
      description: "最近重启/运行日志尾部",
      showInMenu: false,
      order: 34,
      handler: async (ctx) => {
        let text: string;
        try {
          text = this.logsText();
        } catch (error) {
          // 兜底：连格式化都失败时也要回一句，不能让 Telegram 侧只看到沉默或异常。
          this.log("[pi-control] 读取日志尾部失败", error);
          text = `📋 日志读取失败：${error instanceof Error ? error.message : String(error)}`;
        }
        await ctx.reply(text);
      },
    }));
    return disposers;
  }

  onSessionStart(ctx: ExtensionContext): void {
    this.session = { ctx, mode: ctx.mode };
    this.pendingCommit = undefined;
    this.committing = false;
    this.readyWritten.clear();
    if (!this.controlDir || !this.instanceId) return;
    try {
      writeInstanceRecord(this.controlDir, {
        instanceId: this.instanceId,
        pid: process.pid,
        startedAtMs: this.deps.now(),
        role: this.deps.background ? "main" : "other",
        mode: ctx.mode,
        session: this.sessionRef(),
      });
    } catch (error) {
      this.log("[pi-control] 写入实例登记失败", error);
    }
    this.startTimer();
  }

  dispose(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** /pi_logs 的回复正文：读取启动器约定的日志文件尾部。 */
  logsText(): string {
    return formatLogsText(this.resolveLogPath());
  }

  /** 实际使用的日志路径：启动器约定的 <工作区根>/.runtime/logs/<文件名>。 */
  private resolveLogPath(): string {
    const env = this.deps.env ?? process.env;
    const name = this.deps.logFile || env[LOG_FILE_ENV] || DEFAULT_LOG_FILE_NAME;
    return resolveWorkbenchLogPath({
      workspaceRoot: this.deps.workspaceRoot || env[WORKSPACE_ROOT_ENV],
      logFile: name,
    });
  }

  statusText(): string {
    const lines: string[] = [];
    const session = this.session;
    lines.push("📡 Pi 会话控制");
    lines.push(`· 角色：${this.deps.background ? "主实例" : "普通实例"}`);
    lines.push(`· 实例：${this.instanceId ? shortId(this.instanceId) : "无"} · pid=${process.pid}${session ? ` · 模式=${session.mode}` : ""}`);
    if (!this.instanceId) {
      lines.push("· 监督器：未接入（当前进程不是由受管入口启动，控制操作被拒绝）");
    } else {
      const record = this.controlDir ? readSupervisorRecord(this.controlDir, this.instanceId) : undefined;
      lines.push(`· 监督器：${supervisorStatusText(this.instanceId, record)}`);
    }
    if (!session) {
      lines.push("· 当前会话：尚未捕获（等待 session_start）");
    } else {
      const live = this.sessionRef();
      const file = live.sessionFile || "（未落盘，--no-session）";
      lines.push(`· 当前会话：${shortId(live.sessionId)} · 分支=${live.leafId ? shortId(live.leafId) : "-"}`);
      lines.push(`· 会话文件：${file}`);
    }
    const owner = this.readOwner();
    if (owner) {
      const thread = owner.target?.threadId === undefined ? "" : `:${owner.target.threadId}`;
      lines.push(`· Telegram：${owner.profile} · 目标=${owner.target?.chatId}${thread} · 空闲=${owner.idle ? "是" : "否"}`);
    } else {
      lines.push("· Telegram：桥接未接管（命令通道不可用时 /new、/restart 会被拒绝）");
    }
    const feishu = this.readAuthority("feishu");
    if (feishu) {
      lines.push(`· 飞书：${feishu.profile} · 目标=${feishu.targetKey} · 空闲=${feishu.idle ? "是" : "否"}`);
    }
    if (this.controlDir) {
      const ops = readRecentOps(this.controlDir, 5);
      lines.push("· 最近控制操作：");
      if (ops.length === 0) lines.push("  · 无");
      else for (const op of ops) lines.push(`  · ${summarizeOp(op, this.deps.now())}`);
    }
    return lines.join("\n");
  }

  /** 供命令与测试共用：受理一次控制操作（兼容 Telegram 与飞书等来源），返回即时回复文本。 */
  submit(
    kind: ControlKind,
    options?: { bypassTelegram?: boolean; origin?: ChannelOrigin },
  ): { ok: true; opId: string; text: string } | { ok: false; text: string } {
    const refusal = checkControlPreconditions({
      background: this.deps.background,
      agentDir: this.deps.agentDir,
      controlDir: this.controlDir,
      instanceId: this.instanceId,
      hasSession: Boolean(this.session),
      sessionRef: () => this.sessionRef(),
      readOwner: () => this.readOwner(),
      readAuthority: (ch) => this.readAuthority(ch),
      readHeldAuthorities: () => this.readHeldAuthorities(),
    }, kind, options);
    if (refusal) return { ok: false, text: refusal };
    const controlDir = this.controlDir as string;
    const originChannel: RelayChannelId = options?.origin?.channel ?? "telegram";
    const owner = originChannel === "telegram" ? this.readOwner() : undefined;
    const authority = this.readAuthority(originChannel);
    const opId = randomOpId();
    const claim = claimActiveOp(controlDir, { opId, instanceId: this.instanceId as string, nowMs: this.deps.now() });
    if (!claim.ok) {
      const existing = claim.claim?.opId ? `（${shortId(claim.claim.opId)}）` : "";
      return { ok: false, text: `已有控制操作正在进行中${existing}；同一时间只允许一个，请稍后重试。` };
    }
    const originRef: ChannelOrigin | undefined = options?.bypassTelegram
      ? undefined
      : originChannel === "telegram" && owner
        ? {
            channel: "telegram",
            target: {
              chatId: owner.target.chatId,
              ...(owner.target.threadId === undefined ? {} : { threadId: owner.target.threadId }),
            },
          }
        : {
            channel: originChannel,
            ...(options?.origin?.target ? { target: { ...options.origin.target } } : {}),
          };
    const request: PiControlRequest = {
      version: 1,
      opId,
      kind,
      instanceId: this.instanceId as string,
      pid: process.pid,
      requestedAtMs: this.deps.now(),
      session: this.sessionRef(),
      ...(owner
        ? {
            telegram: {
              profile: owner.profile,
              target: { chatId: owner.target.chatId, ...(owner.target.threadId === undefined ? {} : { threadId: owner.target.threadId }) },
              generation: owner.generation,
              epoch: owner.epoch,
              idle: owner.idle,
            },
          }
        : {}),
      ...(originRef && authority
        ? {
            origin: originRef,
            authority: {
              channel: authority.channel,
              profile: authority.profile,
              targetKey: authority.targetKey,
              generation: authority.generation,
              epoch: authority.epoch,
              idle: authority.idle,
            },
          }
        : {}),
      ...(options?.bypassTelegram ? { selftest: true } : {}),
    };
    const validation = validateRequest(request);
    if (!validation.ok || (!authority && !options?.bypassTelegram)) {
      releaseActiveClaim(controlDir, opId);
      return { ok: false, text: `控制请求未通过本地校验：${(validation.errors ?? ["缺少通道权威证据"]).join("；")}` };
    }
    try {
      writeJsonAtomic(opFilePath(controlDir, opId, "request"), request);
    } catch (error) {
      releaseActiveClaim(controlDir, opId);
      this.log("[pi-control] 写入请求失败", error);
      return { ok: false, text: "写入控制请求失败，未执行任何切换。" };
    }
    this.pendingCommit = { opId, deadlineMs: this.deps.now() + this.deps.approvalTimeoutMs };
    this.startTimer();
    const label = kind === "restart" ? "重启并恢复当前会话" : "新建空白会话";
    return {
      ok: true,
      opId,
      text: `已受理${label}（操作 ${shortId(opId)}），正在核验并准备安全退出；完成后会由新实例确认结果。`,
    };
  }

  /** 供飞书等非 Telegram 通道发起 /new、/restart：确保受理回执发出前不抢先退出。 */
  async submitFromChannel(
    kind: ControlKind,
    origin: ChannelOrigin,
    sendReply: (text: string) => Promise<void>,
  ): Promise<{ ok: true; opId: string; text: string } | { ok: false; text: string }> {
    const outcome = this.submit(kind, { origin });
    this.replyPending = true;
    try {
      await sendReply(outcome.text);
    } catch (error) {
      if (outcome.ok) this.abortCommit(outcome.opId, "admission_reply_failed");
      throw error;
    } finally {
      this.replyPending = false;
    }
    return outcome;
  }

  /** 定时推进：提交阶段、就绪证据、迟到通知与自检触发。 */
  tick(): void {
    if (this.deps.background && this.controlDir) {
      this.runSelftestOnce();
      this.runReadyReporting();
      void this.runNoticeDelivery();
    }
    this.runCommitProgression();
  }

  /* ------------------------------------------------------------ 内部实现 */

  /**
   * 会话身份始终从上下文实时读取（只读视图），避免用 session_start 时的旧快照记录操作目标：
   * /restart 需要的是"提交这一刻"的会话文件与活动分支。
   */
  private sessionRef(): PiControlSessionRef {
    const session = this.session;
    if (!session) return { sessionId: "", sessionFile: "", sessionDir: "", leafId: null };
    const manager = session.ctx.sessionManager;
    return {
      sessionId: manager.getSessionId(),
      sessionFile: manager.getSessionFile() ?? "",
      sessionDir: manager.getSessionDir(),
      leafId: manager.getLeafId(),
    };
  }

  private readOwner(): RuntimeRelayOwner | undefined {
    try {
      return this.deps.relayOwner ? this.deps.relayOwner() : currentRelayOwner();
    } catch {
      return undefined;
    }
  }

  private readAuthority(channel: RelayChannelId): RelayChannelAuthority | undefined {
    try {
      if (this.deps.relayAuthority) return this.deps.relayAuthority(channel);
      if (channel === "telegram" && this.deps.relayOwner) {
        const owner = this.deps.relayOwner();
        if (!owner) return undefined;
        const targetKey = owner.target?.threadId !== undefined
          ? `${owner.target.chatId}:${owner.target.threadId}`
          : String(owner.target?.chatId ?? "");
        return {
          channel: "telegram",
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
      return currentRelayAuthority(channel);
    } catch {
      return undefined;
    }
  }

  private readHeldAuthorities(): RelayChannelAuthority[] {
    try {
      if (this.deps.heldAuthorities) return this.deps.heldAuthorities();
      if (this.deps.relayAuthority) {
        const channels: RelayChannelId[] = ["telegram", "feishu", "local"];
        return channels.map((ch) => this.readAuthority(ch)).filter((item): item is RelayChannelAuthority => Boolean(item));
      }
      const held: RelayChannelAuthority[] = [];
      const tg = this.readAuthority("telegram");
      if (tg) held.push(tg);
      for (const other of listHeldRelayAuthorities()) {
        if (other.channel !== "telegram") held.push(other);
      }
      return held;
    } catch {
      return [];
    }
  }

  private runCommitProgression(): void {
    const pending = this.pendingCommit;
    if (!pending || !this.controlDir || this.committing || this.replyPending) return;
    const op = readOp(this.controlDir, pending.opId);
    if (op.result) {
      this.pendingCommit = undefined;
      return;
    }
    if (op.approval && op.approval.approved !== true) {
      this.abortCommit(pending.opId, "approval_rejected");
      return;
    }
    if (op.approval?.approved === true) {
      this.commit(pending, op);
      return;
    }
    if (this.deps.now() > pending.deadlineMs) {
      this.abortCommit(pending.opId, "approval_timeout");
    }
  }

  private abortCommit(opId: string, reason: string): void {
    this.pendingCommit = undefined;
    if (!this.controlDir) return;
    const op = readOp(this.controlDir, opId);
    if (op.result) return;
    try {
      writeJsonAtomic(opFilePath(this.controlDir, opId, "commit"), {
        version: 1, state: "aborted", committedAtMs: this.deps.now(), reason,
      });
    } catch (error) {
      this.log("[pi-control] 写入取消提交失败", error);
    }
  }

  /** 最终核查后提交并优雅退出。提交与退出之间不等待，避免新消息落入旧会话后丢失归属。 */
  private commit(pending: PendingCommit, op: PiControlOp): void {
    const session = this.session;
    if (!session || !this.controlDir) return;
    const controlDir = this.controlDir;
    const request = op.request as PiControlRequest;
    const originChannel: RelayChannelId = request.origin?.channel ?? "telegram";
    const originAuthority = this.readAuthority(originChannel);
    const liveSessionId = this.sessionRef().sessionId;
    const originStillIdle = Boolean(
      originAuthority
      && originAuthority.pid === process.pid
      && originAuthority.sessionId === liveSessionId
      && originAuthority.idle === true,
    );
    // 提交前必须确认所有已持有在线通道均空闲（离线通道为 undefined 不阻拦）。
    const allHeldIdle = this.readHeldAuthorities().every((held) => held.idle === true);
    const stillIdle = originStillIdle && allHeldIdle;
    const guard = checkThreadGuard(this.deps.agentDir, this.readOwner());
    const freshOp = readOp(controlDir, pending.opId);
    if (freshOp.result) {
      this.pendingCommit = undefined;
      return;
    }
    if (!stillIdle && !request.selftest) {
      this.abortCommit(pending.opId, "busy_at_commit");
      return;
    }
    if (!guard.safe) {
      this.abortCommit(pending.opId, "thread_guard_failed");
      return;
    }
    this.committing = true;
    this.pendingCommit = undefined;
    try {
      writeJsonAtomic(opFilePath(controlDir, pending.opId, "commit"), {
        version: 1, state: "committing", committedAtMs: this.deps.now(),
      });
    } catch (error) {
      this.log("[pi-control] 写入提交失败", error);
      this.committing = false;
      return;
    }
    this.log(`[pi-control] 操作 ${shortId(pending.opId)} 已提交，调用 ctx.shutdown() 优雅退出`);
    try {
      this.dispose();
      session.ctx.shutdown();
    } catch (error) {
      this.log("[pi-control] 请求 Pi 退出失败", error);
      this.abortCommit(pending.opId, "shutdown_failed");
    }
  }

  /** 替代实例：按监督器的 relaunch 声明与发起渠道登记就绪证据（含会话身份与桥接状态）。 */
  private runReadyReporting(): void {
    const controlDir = this.controlDir as string;
    const instanceId = this.instanceId;
    const session = this.session;
    if (!instanceId || !session) return;
    let target: { opId: string; relaunch: Record<string, unknown> } | undefined;
    for (const candidate of readRecentOps(controlDir, 10)) {
      const relaunch = candidate.relaunch;
      if (!relaunch || relaunch.instanceId !== instanceId) continue;
      if (this.readyWritten.has(candidate.opId)) continue;
      if (candidate.ready) { this.readyWritten.add(candidate.opId); continue; }
      target = { opId: candidate.opId, relaunch: relaunch as unknown as Record<string, unknown> };
      break;
    }
    if (!target) return;
    const relaunchPid = target.relaunch.pid;
    if (relaunchPid !== process.pid) {
      this.log(`[pi-control] relaunch 记录的 pid=${String(relaunchPid)} 与本进程不一致，不写就绪证据`);
      this.readyWritten.add(target.opId);
      return;
    }
    const request = readOp(controlDir, target.opId).request;
    const originChannel: RelayChannelId = request?.origin?.channel ?? "telegram";
    const owner = originChannel === "telegram" ? this.readOwner() : undefined;
    const authority = this.readAuthority(originChannel);
    const spawnedAtMs = Number(target.relaunch.spawnedAtMs ?? 0);
    const waitedMs = this.deps.now() - (Number.isSafeInteger(spawnedAtMs) ? spawnedAtMs : this.deps.now());
    /** 按发起渠道等待桥接接管再落就绪证据；超时则以 bridge.present=false 如实记录。 */
    if (!authority && waitedMs < this.deps.readyBridgeWaitMs) return;
    const expected = target.relaunch.expectedSession === "same" ? "same" : "different";
    const expectedSessionId = String(target.relaunch.sessionId ?? "");
    const live = this.sessionRef();
    const expectationSatisfied = expected === "same"
      ? live.sessionId === expectedSessionId
      : live.sessionId !== expectedSessionId;
    const expectedTarget = request?.telegram?.target;
    const targetChanged = originChannel === "telegram"
      ? expectedTarget !== undefined && owner !== undefined && owner.target?.chatId !== expectedTarget.chatId
      : request?.authority?.targetKey !== undefined && authority !== undefined && authority.targetKey !== request.authority.targetKey;
    const channelLabel = originChannel === "feishu" ? "飞书" : originChannel === "telegram" ? "Telegram" : originChannel;
    try {
      const bridge = authority
        ? {
            present: true,
            channel: authority.channel,
            profile: authority.profile,
            generation: authority.generation,
            targetKey: authority.targetKey,
            ...(owner ? { target: { chatId: owner.target.chatId, ...(owner.target.threadId === undefined ? {} : { threadId: owner.target.threadId }) } } : {}),
          }
        : { present: false, channel: originChannel };
      writeJsonAtomic(opFilePath(controlDir, target.opId, "ready"), {
        version: 1,
        instanceId,
        pid: process.pid,
        readyAtMs: this.deps.now(),
        session: this.sessionRef(),
        expected,
        expectationSatisfied,
        bridge,
        ...(authority ? {} : { note: `等待 ${channelLabel} 接管 ${waitedMs}ms 后仍未确认` }),
      });
      this.readyWritten.add(target.opId);
      if (targetChanged) {
        this.log(`[pi-control] 操作 ${shortId(target.opId)}：${channelLabel} 目标与操作前不一致`);
      }
    } catch (error) {
      this.log("[pi-control] 写入就绪证据失败", error);
    }
  }

  /**
   * 通知与操作结算分离：按发起渠道投递结果回执；失败时记录失败回执并在退避窗口后有限重试
   * （最多 noticeMaxAttempts 次），绝不触发再次新建或重启。
   */
  private async runNoticeDelivery(): Promise<void> {
    if (this.noticeRunning) return;
    this.noticeRunning = true;
    try {
      const controlDir = this.controlDir as string;
      const instanceId = this.instanceId ?? `pid-${process.pid}`;
      const maxAttempts = this.deps.noticeMaxAttempts;
      const backoffMs = this.deps.noticeRetryBackoffMs;
      for (const op of readRecentOps(controlDir, 10)) {
        if (!op.result || !op.request) continue;
        if (op.notice?.delivered === true) continue;
        const now = this.deps.now();
        if (op.notice) {
          const previousAttempts = typeof op.notice.attempts === "number" ? op.notice.attempts : maxAttempts;
          if (previousAttempts >= maxAttempts) continue;
          if (now - op.notice.atMs < backoffMs) continue;
        }
        const claim = claimNotice(controlDir, op.opId, instanceId, now, backoffMs, maxAttempts);
        if (!claim.ok) continue;
        const origin = noticeOrigin(op.request);
        const text = formatControlNotice(op);
        let outcome: { ok: true; messageIds: readonly (number | string)[] } | { ok: false; error: string };
        try {
          outcome = this.deps.sendNotice
            ? await this.deps.sendNotice(text, origin)
            : await defaultSendNotice(this.deps.channelRouter, text, origin);
        } catch (error) {
          outcome = { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
        try {
          writeJsonAtomic(opFilePath(controlDir, op.opId, "notice"), {
            version: 1,
            delivered: outcome.ok,
            atMs: this.deps.now(),
            instanceId,
            channel: origin.channel,
            attempts: claim.attemptCount,
            ...(outcome.ok ? { messageIds: [...outcome.messageIds] } : { reason: outcome.error }),
          });
          this.log(`[pi-control] 操作 ${shortId(op.opId)} 完成通知(${origin.channel})${outcome.ok ? "已送达" : `失败(${claim.attemptCount}/${maxAttempts})：${outcome.error}`}`);
        } catch (error) {
          this.log("[pi-control] 写入通知记录失败", error);
        }
      }
    } finally {
      this.noticeRunning = false;
    }
  }

  private runSelftestOnce(): void {
    if (this.selftestTriggered) return;
    const env = this.deps.env ?? process.env;
    const kind = String(env[SELFTEST_ENV] ?? "").split(",")[0]?.trim();
    if (kind !== "new" && kind !== "restart") return;
    if (!this.session || !this.instanceId) return;
    // 隔离验证用入口：前一个操作尚未结算时会有界重试，生产环境从不设置该变量。
    if (this.selftestAttempts >= 30) {
      this.selftestTriggered = true;
      return;
    }
    this.selftestAttempts += 1;
    const outcome = this.submit(kind, { bypassTelegram: true });
    if (outcome.ok) this.selftestTriggered = true;
    this.log(`[pi-control] 自检触发 ${kind}：${outcome.ok ? `已受理 ${shortId(outcome.opId)}` : outcome.text}`);
  }

  private startTimer(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      try {
        this.tick();
      } catch (error) {
        this.log("[pi-control] 定时推进失败", error);
      }
    }, this.deps.pollIntervalMs);
    this.timer.unref?.();
  }

  private async handleSubmitCommand(
    ctx: { reply(text: string): Promise<unknown> },
    kind: ControlKind,
  ): Promise<void> {
    if (!this.instanceId || !this.controlDir) {
      await ctx.reply(`/${kind} 未执行：当前 Pi 没有接入启动监督器。请在电脑上空闲时退出本实例，再通过工作台 pi 入口启动；/pi_status 可核对监督器。重新连接 Telegram 不会补上监督器。`);
      return;
    }
    await ctx.reply(`/${kind} 缺少可核验的 Telegram 消息身份，未执行；请确认桥接已连接后重新发送命令。`);
  }

  /** Claim the exact authorized update before any side effect. A replay after exit
   * is consumed without issuing another operation or sending another reply.
   * A crash after claim is deliberately not retried: /pi_status exposes operations,
   * and the user can issue a fresh message if none was created. */
  async handleControlUpdate(update: unknown, execution?: TelegramUpdateExecutionFence): Promise<"pass" | "consume"> {
    const value = update as { update_id?: number; message?: { message_id?: number; text?: string;
      from?: { id?: number; is_bot?: boolean }; chat?: { id?: number; type?: string }; message_thread_id?: number } } | undefined;
    const message = value?.message;
    const match = message?.text?.trim().match(/^\/(new|restart)$/);
    if (!message || !match || !execution || !Number.isSafeInteger(value?.update_id)
      || execution.updateId !== value?.update_id || !Number.isSafeInteger(message?.message_id)) return "pass";
    const owner = this.readOwner();
    if (!owner || owner.pid !== process.pid || owner.sessionId !== this.sessionRef().sessionId || !this.controlDir) return "pass";
    let profile: { botId?: number; allowedUserId?: number } | undefined;
    try {
      const config = JSON.parse(readFileSync(join(this.deps.agentDir, "telegram.json"), "utf8"));
      profile = config.profiles?.[owner.profile];
    } catch { return "pass"; }
    if (!profile || !Number.isSafeInteger(profile.botId) || !Number.isSafeInteger(profile.allowedUserId)
      || message?.from?.id !== profile?.allowedUserId || message.from?.is_bot
      || message.chat?.type !== "private" || message.chat.id !== profile.allowedUserId
      || message.chat.id !== owner.target.chatId || message.message_thread_id !== owner.target.threadId) return "pass";
    execution.assertCurrent();
    const key = createHash("sha256").update(JSON.stringify([profile.botId, owner.profile, value.update_id,
      message.chat.id, message.message_id])).digest("hex");
    const dir = join(this.controlDir, "telegram-commands");
    mkdirSync(dir, { recursive: true });
    try {
      writeFileSync(join(dir, `${key}.json`), JSON.stringify({ version: 1, updateId: value.update_id,
        messageId: message.message_id, kind: match[1], instanceId: this.instanceId, atMs: this.deps.now() }), { flag: "wx" });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return "consume";
      throw error;
    }
    const outcome = this.submit(match[1] as ControlKind);
    // Do not let the timer request shutdown while the admission reply is still in flight.
    this.replyPending = true;
    try {
      if (this.deps.sendControlReply) await this.deps.sendControlReply(outcome.text, owner.target, message.message_id!);
      else {
        const { sendTelegramView } = await import("@llblab/pi-telegram/delivery");
        const sent = await sendTelegramView({ text: outcome.text, parseMode: "plain" }, {
          scope: { kind: "target", target: owner.target }, replyToMessageId: message.message_id,
        });
        if (!sent.ok) throw new Error("控制命令受理回复未确认送达");
      }
      execution.assertCurrent();
    } catch (error) {
      if (outcome.ok) this.abortCommit(outcome.opId, "admission_reply_failed");
      throw error;
    } finally { this.replyPending = false; }
    return "consume";
  }
}

function randomOpId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** 读取控制目录里是否存在进行中的操作（供状态与测试使用）。 */
export function readActiveOperation(controlDir: string): PiControlOp | undefined {
  const claim = readActiveClaim(controlDir);
  if (!claim) return undefined;
  const op = readOp(controlDir, claim.opId);
  return op.request ? op : undefined;
}

export function ensureControlDir(_agentDir: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const dir = env[CONTROL_DIR_ENV] || undefined;
  if (!dir) return undefined;
  ensureControlLayout(dir);
  return dir;
}

export function readControlFile(controlDir: string, opId: string, name: string): Record<string, unknown> | undefined {
  const result = readJsonFile(opFilePath(controlDir, opId, name));
  return result.ok ? result.value : undefined;
}

export function registerPiControl(pi: ExtensionAPI, deps: PiControlDeps): { control: PiControl; dispose: () => void } {
  const control = new PiControl(deps);
  const disposers = control.register();
  pi.on("session_start", (_event, ctx) => {
    control.onSessionStart(ctx);
  });
  return {
    control,
    dispose: () => {
      for (const dispose of disposers) {
        try { dispose(); } catch (error) { deps.log?.("[pi-control] 注销命令失败", error); }
      }
      control.dispose();
    },
  };
}
