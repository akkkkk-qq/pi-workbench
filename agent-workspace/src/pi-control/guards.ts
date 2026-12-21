import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ChannelOrigin, RelayChannelAuthority, RelayChannelId, RuntimeRelayOwner } from "../internal-control.ts";
import { readSupervisorRecord, summarizeSupervisor, supervisorAlive } from "../pi-control-files.mjs";
import type { PiControlSessionRef, PiControlSupervisorRecord } from "../pi-control-files.mjs";

export function supervisorStatusText(
  instanceId: string | undefined,
  record: PiControlSupervisorRecord | undefined,
): string {
  if (!record || record.childInstanceId !== instanceId) {
    return "未登记（当前实例不是受管子进程）";
  }
  if (record.childPid !== process.pid) {
    return `登记的子进程 pid=${record.childPid} 与本进程 pid=${process.pid} 不一致`;
  }
  if (!supervisorAlive(record)) {
    return `心跳超时或进程不在（pid=${record.supervisorPid}），控制操作将被拒绝`;
  }
  return summarizeSupervisor(record, instanceId);
}

export function checkSupervisorReady(
  controlDir: string | undefined,
  instanceId: string | undefined,
): { ok: true; record: PiControlSupervisorRecord } | { ok: false; text: string } {
  if (!controlDir) {
    return { ok: false, text: "当前实例不是由受管入口（run-pi.ps1 / run-pi-main.ps1）启动，缺少监督器环境；/new 与 /restart 不可用。" };
  }
  if (!instanceId) return { ok: false, text: "缺少实例标识，无法安全执行控制操作。" };
  const record = readSupervisorRecord(controlDir, instanceId);
  if (!record || record.childInstanceId !== instanceId) {
    return { ok: false, text: "监督器未登记当前实例（可能由旧入口启动），/new 与 /restart 不可用。" };
  }
  if (record.childPid !== process.pid) {
    return { ok: false, text: `监督器登记的子进程与本进程不一致（登记 pid=${record.childPid}），拒绝执行。` };
  }
  if (!supervisorAlive(record)) {
    return { ok: false, text: `监督器心跳超时（pid=${record.supervisorPid}）；旧进程状态不明，不执行控制操作。` };
  }
  return { ok: true, record };
}

/** 话题模式下退出会删除当前话题；版本一要求显式关闭自动清理才受理。 */
export function checkThreadGuard(
  agentDir: string,
  owner: RuntimeRelayOwner | undefined,
): { safe: boolean; reason?: string } {
  // Shared state.json may describe another runtime or a startup probe (unknown).
  // Quit cleanup is relevant only when this live binding actually owns a topic.
  if (owner?.target.threadId === undefined) return { safe: true };
  let automaticCleanup: unknown;
  try {
    const config = JSON.parse(readFileSync(join(agentDir, "telegram.json"), "utf8")) as {
      threads?: { automaticCleanup?: unknown };
    };
    automaticCleanup = config.threads?.automaticCleanup;
  } catch {
    automaticCleanup = undefined;
  }
  if (automaticCleanup !== false) {
    return {
      safe: false,
      reason: "当前 Telegram 目标是话题，尚未确认已关闭退出时的话题自动清理；请先在 telegram.json 设置 threads.automaticCleanup=false 再重试。",
    };
  }
  return { safe: true };
}

export interface PreconditionInputs {
  background: boolean;
  agentDir: string;
  controlDir: string | undefined;
  instanceId: string | undefined;
  hasSession: boolean;
  sessionRef: () => PiControlSessionRef;
  readOwner: () => RuntimeRelayOwner | undefined;
  readAuthority: (channel: RelayChannelId) => RelayChannelAuthority | undefined;
  readHeldAuthorities: () => RelayChannelAuthority[];
}

export function checkControlPreconditions(
  inputs: PreconditionInputs,
  kind: "new" | "restart",
  options?: { bypassTelegram?: boolean; origin?: ChannelOrigin },
): string | undefined {
  if (!inputs.background) {
    return "当前实例不是主实例（PI_AGENT_WORKSPACE_ROLE 非 main），不执行会话控制。";
  }
  const supervisor = checkSupervisorReady(inputs.controlDir, inputs.instanceId);
  if (!supervisor.ok) return supervisor.text;
  if (!inputs.hasSession) return "尚未捕获当前会话信息（等待 session_start 后再试）。";
  const live = inputs.sessionRef();
  if (!live.sessionId) return "无法确定当前会话 ID，拒绝执行。";
  if (kind === "restart") {
    if (!live.sessionFile) {
      return "当前会话未落盘（--no-session），无法确定要恢复的会话文件，拒绝重启。";
    }
    if (!existsSync(live.sessionFile)) {
      return "当前会话尚无落盘文件（Pi 在出现第一条助手消息前不写会话文件）；无法确定恢复目标，拒绝重启。";
    }
  }
  const guard = checkThreadGuard(inputs.agentDir, inputs.readOwner());
  if (!guard.safe) return guard.reason as string;
  if (options?.bypassTelegram) return undefined;
  const originChannel: RelayChannelId = options?.origin?.channel ?? "telegram";
  if (originChannel === "telegram") {
    const owner = inputs.readOwner();
    if (!owner) {
      return "Telegram 桥接尚未由本实例接管，暂不执行会话控制；请稍后重试。";
    }
    if (owner.pid !== process.pid) {
      return "当前 Telegram 所有者是另一个进程；辅助实例不得控制主实例，拒绝执行。";
    }
    if (owner.sessionId !== live.sessionId) {
      return "Telegram 桥接记录的会话与当前会话不一致，拒绝执行。";
    }
    if (!owner.target || !Number.isSafeInteger(owner.target.chatId)) {
      return "Telegram 目标未确定，拒绝执行。";
    }
    if (owner.idle !== true) {
      return "主 Pi 或 Telegram 队列正忙（对话回合、排队消息或控制操作进行中）；本次已拒绝，请稍后重试。";
    }
  } else {
    const authority = inputs.readAuthority(originChannel);
    const label = originChannel === "feishu" ? "飞书" : originChannel;
    if (!authority) {
      return `${label} 桥接尚未由本实例接管，暂不执行会话控制；请稍后重试。`;
    }
    if (authority.pid !== process.pid) {
      return `当前 ${label} 所有者是另一个进程；辅助实例不得控制主实例，拒绝执行。`;
    }
    if (authority.sessionId !== live.sessionId) {
      return `${label} 桥接记录的会话与当前会话不一致，拒绝执行。`;
    }
    if (!authority.targetKey) {
      return `${label} 目标未确定，拒绝执行。`;
    }
    if (authority.idle !== true) {
      return `主 Pi 或 ${label} 队列正忙（对话回合、排队消息或控制操作进行中）；本次已拒绝，请稍后重试。`;
    }
  }
  // 提交前跨通道空闲核验：任何其他在线已持有通道正忙时都必须拒绝，避免打断另一通道的活跃回合。
  for (const held of inputs.readHeldAuthorities()) {
    if (held.channel !== originChannel && held.idle !== true) {
      const otherLabel = held.channel === "feishu" ? "飞书" : held.channel === "telegram" ? "Telegram" : held.channel;
      return `主 Pi 或 ${otherLabel} 队列正忙（对话回合、排队消息或控制操作进行中）；本次已拒绝，请稍后重试。`;
    }
  }
  return undefined;
}
