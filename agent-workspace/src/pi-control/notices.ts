import type { ChannelRouter } from "../channel-router.ts";
import type { ChannelOrigin } from "../internal-control.ts";
import { shortId } from "../pi-control-files.mjs";
import type { PiControlOp, PiControlRequest } from "../pi-control-files.mjs";

const REASON_TEXT: Record<string, string> = {
  approval_timeout: "等待监督器批准超时",
  busy_at_commit: "提交前核查发现有新消息或其他活动",
  thread_guard_failed: "话题模式下的退出清理会删除当前话题",
  approval_rejected: "监督器拒绝了操作",
  admission_reply_failed: "受理回复未确认送达或 Telegram 执行代次已失效",
  resolved_by_supervisor: "操作已被监督器结算",
  commit_timeout: "扩展未在期限内提交",
  child_exited_before_commit: "进程在提交前退出",
  commit_aborted: "扩展取消了操作",
  commit_aborted_before_exit: "扩展取消后进程退出",
  session_file_missing: "找不到要恢复的会话文件",
  pid_mismatch: "请求进程与监督器持有的子进程不一致",
  invalid_request: "请求格式无效",
  child_still_running: "提交后进程未在期限内退出",
  ready_timeout: "未在期限内取得就绪证据",
  replacement_exited_before_ready: "替代实例在就绪前退出",
  foreign_instance_request: "请求不属于当前实例",
  orphaned_request_at_supervisor_start: "监督器重启前该操作未完成",
  supervisor_restarted_before_completion: "监督器重启前该操作未完成",
  restart_interrupted_by_supervisor_exit: "监督器退出导致重启中断",
};

export function reasonText(reason: string | undefined): string {
  if (!reason) return "";
  return REASON_TEXT[reason] ?? reason;
}

export function noticeOrigin(request: PiControlRequest): ChannelOrigin {
  if (request.origin?.channel) {
    return {
      channel: request.origin.channel,
      ...(request.origin.target ? { target: { ...request.origin.target } } : {}),
    };
  }
  if (request.telegram?.target) {
    return {
      channel: "telegram",
      target: {
        chatId: request.telegram.target.chatId,
        ...(request.telegram.target.threadId === undefined ? {} : { threadId: request.telegram.target.threadId }),
      },
    };
  }
  return { channel: "telegram" };
}

export async function defaultSendNotice(
  channelRouter: ChannelRouter | undefined,
  text: string,
  origin: ChannelOrigin,
): Promise<{ ok: true; messageIds: readonly (number | string)[] } | { ok: false; error: string }> {
  if (channelRouter?.has(origin.channel)) {
    const receipt = await channelRouter.notifyText(origin, text);
    if (!receipt?.messageId) return { ok: false, error: `${origin.channel} 未返回消息 ID` };
    return { ok: true, messageIds: [receipt.messageId] };
  }
  if (origin.channel !== "telegram") {
    return { ok: false, error: `渠道 ${origin.channel} 未配置通知投递器` };
  }
  const { sendTelegramView } = await import("@llblab/pi-telegram/delivery");
  const result = await sendTelegramView({ text, parseMode: "plain" }, { scope: { kind: "aggregate" } });
  if (!result.ok) return { ok: false, error: `${result.reason}: ${result.message}` };
  if (!result.value.messageIds.length) return { ok: false, error: "Telegram 未返回消息 ID" };
  return { ok: true, messageIds: [...result.value.messageIds] };
}

export function formatControlNotice(op: PiControlOp): string {
  const kindLabel = op.request?.kind === "restart" ? "重启" : "新会话";
  const opLabel = shortId(op.opId);
  const result = op.result as NonNullable<PiControlOp["result"]>;
  const lines: string[] = [];
  switch (result.outcome) {
    case "restarted": {
      const detail = result.new;
      const sessionLine = detail?.sessionId ? `会话 ${shortId(detail.sessionId)}` : "会话未知";
      const branch = detail?.leafId ? ` · 分支 ${shortId(detail.leafId)}` : "";
      lines.push(`✅ ${kindLabel}完成（操作 ${opLabel}）`);
      lines.push(`· 新实例 pid=${detail?.pid ?? "?"} · ${sessionLine}${branch}`);
      if (result.sessionExpectationViolated) {
        lines.push(`⚠️ 恢复的会话与预期不符（${op.request?.kind === "restart" ? "应恢复原会话" : "应为新会话"}），请人工核查。`);
      }
      if (result.readyUnverified && result.reason === "ready_timeout") {
        lines.push("⚠️ 未在期限内取得就绪证据（新进程已启动但未自报就绪），请人工核查。");
      } else if (result.new?.bridge === false) {
        const channelName = op.request?.origin?.channel === "feishu" ? "飞书" : "Telegram";
        lines.push(`⚠️ 新实例尚未确认接管 ${channelName}；若长时间无响应请检查主实例。`);
      }
      break;
    }
    case "relaunch_failed":
      lines.push(`⛔ ${kindLabel}失败（操作 ${opLabel}）：替代实例在就绪前退出。`);
      if (result.new?.exit) {
        lines.push(`· 退出码：${result.new.exit.exitCode ?? "未知"}`);
      }
      lines.push("工作台当前没有主实例在运行，请手动启动或核查后重试。");
      break;
    case "aborted":
      lines.push(`🚫 ${kindLabel}已取消（操作 ${opLabel}）：${reasonText(result.reason) || "未完成"}。`);
      lines.push("主实例未切换；可稍后重试。");
      break;
    case "exit_unconfirmed":
      lines.push(`⏳ ${kindLabel}未完成（操作 ${opLabel}）：已提交退出但进程未在期限内退出。`);
      lines.push("未启动替代实例；若进程稍后退出会按已提交的操作重启，请留意。");
      break;
    case "rejected":
      lines.push(`🚫 ${kindLabel}被监督器拒绝（操作 ${opLabel}）：${reasonText(result.reason) || result.code || "原因未知"}。`);
      break;
    case "abandoned":
      lines.push(`⚠️ 上一次${kindLabel}操作（${opLabel}）未完成即中断：${reasonText(result.reason) || "原因未知"}。`);
      lines.push("该请求已作废，不会在以后启动时重放。");
      break;
    default:
      lines.push(`ℹ️ ${kindLabel}操作 ${opLabel} 结果：${String(result.outcome)}`);
  }
  return lines.join("\n");
}
