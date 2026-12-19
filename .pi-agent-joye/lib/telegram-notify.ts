// telegram-notify — 自动沉淀写入 mem0 后，向配对 Telegram 私聊发一条“已记忆”推送。
//
// 为什么需要它：
//   - 上游 joye 的 mem0-autosediment 在写入成功后发独立 Telegram 消息；work-pi 侧
//     没有 notify-telegram 通道，移植时丢了这个能力，写入是否发生只能靠 /memory-status
//     主动查看。
//   - 本模块复用 pi-telegram 已在用的 telegram.json，不新增密钥、不启动第二套轮询；
//     只做 best-effort 的一次 Bot API sendMessage。
//
// 边界：
//   - 只由 mem0-autosediment 在自动沉淀成功后调用；显式 /memory-add 已有命令回执，
//     不重复推送。
//   - 推送失败不回滚写入、不重试、不影响主流程；结果只写 autosediment.log。
//   - 不打印、不返回 botToken；错误原因只保留状态码/服务端描述。
//   - 消息是纯文本（不设 parse_mode），并关闭链接预览，避免记忆内容里的 Markdown/URL
//     改变渲染或触发预览。
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** 单条推送正文上限。Telegram 文本上限 4096，900 留足前缀与截断提示的余量。 */
const MAX_NOTICE_CHARS = 900;
const DEFAULT_TIMEOUT_MS = 10_000;

export interface TelegramNotifyTarget {
  botToken: string;
  chatId: number;
}

/** 从 PI_DIR/telegram.json 读取配对目标；配置不可用/不完整时返回 null（调用方跳过）。 */
export function readTelegramNotifyTarget(dir: string): TelegramNotifyTarget | null {
  try {
    const parsed = JSON.parse(readFileSync(join(dir, "telegram.json"), "utf8")) as {
      profiles?: { default?: { botToken?: unknown; allowedUserId?: unknown } };
    };
    const profile = parsed?.profiles?.default;
    const token = typeof profile?.botToken === "string" ? profile.botToken.trim() : "";
    const chatId = profile?.allowedUserId;
    // 只接受配对私聊的数字 id；字符串/群组 id 一律不猜，避免推送到非预期目标。
    if (!token || typeof chatId !== "number" || !Number.isSafeInteger(chatId)) return null;
    return { botToken: token, chatId };
  } catch {
    return null;
  }
}

/** 统一推送格式；合并只影响前缀，正文仍是筛选后的陈述句。 */
export function formatMemoryNotice(memory: string, merged: boolean): string {
  const chars = Array.from(memory.trim());
  const body = chars.length > MAX_NOTICE_CHARS
    ? `${chars.slice(0, MAX_NOTICE_CHARS).join("")}…（内容过长已截断）`
    : chars.join("");
  return `🧠 已记忆：${merged ? "（已有相似记忆，已合并）" : ""}${body}`;
}

export type MemoryNoticeState = "sent" | "skipped" | "failed" | "unknown";

export interface MemoryNoticeResult {
  state: MemoryNoticeState;
  /** 失败/跳过原因；不包含 botToken 或请求 URL。 */
  reason?: string;
  messageId?: number;
}

/**
 * 发送一次“已记忆”推送。
 *
 * 语义与项目其他投递一致：明确的 2xx + 有效 message_id 才是 sent；明确的 4xx/5xx
 * 拒绝是 failed；网络错误、超时、响应不可解析或回执缺字段是 unknown，绝不自动重试。
 * fetchImpl 仅用于测试注入，生产走 Pi 进程已配置代理的全局 fetch。
 */
export async function sendMemoryNotice(options: {
  dir: string;
  memory: string;
  merged: boolean;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<MemoryNoticeResult> {
  const target = readTelegramNotifyTarget(options.dir);
  if (!target) {
    return { state: "skipped", reason: "telegram.json 缺少 profiles.default 的 botToken/allowedUserId" };
  }
  const text = formatMemoryNotice(options.memory, options.merged);
  const send = options.fetchImpl ?? fetch;
  let response: Response;
  try {
    response = await send(`https://api.telegram.org/bot${target.botToken}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      // 纯文本 + 关闭预览：记忆陈述里可能有 Markdown 或 URL，不应被 Telegram 二次解释。
      body: JSON.stringify({
        chat_id: target.chatId,
        text,
        link_preview_options: { is_disabled: true },
      }),
      signal: AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    });
  } catch {
    // 异常信息可能带请求 URL（含 token），这里只保留“结果未知”的分类。
    return { state: "unknown", reason: "Telegram 网络错误或超时，发送结果未知" };
  }

  let data: {
    ok?: unknown;
    error_code?: unknown;
    description?: unknown;
    result?: { message_id?: unknown; chat?: { id?: unknown } };
  };
  try {
    data = await response.json() as typeof data;
  } catch {
    return { state: "unknown", reason: "Telegram 响应不可解析，发送结果未知" };
  }

  if (data?.ok === true && Number.isSafeInteger(data.result?.message_id) && data.result?.chat?.id === target.chatId) {
    return { state: "sent", messageId: data.result.message_id as number };
  }
  if (data?.ok === false && Number.isSafeInteger(data.error_code)) {
    const description = typeof data.description === "string"
      ? data.description.replace(/\s+/g, " ").slice(0, 120)
      : "";
    return {
      state: "failed",
      reason: `Telegram 明确拒绝（${String(data.error_code)}${description ? `: ${description}` : ""}）`,
    };
  }
  return { state: "unknown", reason: "Telegram 回执缺少有效成功或拒绝信息" };
}
