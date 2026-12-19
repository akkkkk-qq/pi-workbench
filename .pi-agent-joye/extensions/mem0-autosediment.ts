// mem0-autosediment — agent_end 时把值得沉淀的稳定事实写入 mem0 长期记忆。
//
// 为什么需要它（work-pi 补记，2026-09-17）：
//   work-pi 版此前把写入侧整个删掉，只保留显式 /memory-add。结果是 mem0 库长期为空，
//   每轮召回以 ~12s 的代价换回 0 条——"长期协作记忆"从未真正成立。
//   joye 原版在这个问题上迭代过 7 次（起点 → 删限流 → quote 提取 → 时间衰减 →
//   LLM 过滤层 → 降级改跳过 → 收紧标准 → 禁 commit hash），本文件移植其最终语义：
//   **默认不记 + LLM 事实筛选**，而不是"全部禁止"或"无过滤地全记"。
//
// 与原版的差异（work-pi 适配）：
//   - 事实筛选沿用作者的固定 provider + 固定模型；作者直连 api.commandcode.ai 并读
//     ~/.config/cmd-code/key，本机改为经 Magpie 网关。地址/模型/超时在 memory-config.json
//     的 sediment 段（2026-11-10 模型由 Qwen/Qwen3.7-Plus 换为 auto/deepseek-v4.1-flash）。
//   - 写入走 memory-runtime.mem0Add：默认发给常驻服务（stdio JSONL），服务不可用时
//     退回受控 execFile + `--json`；不再用 spawn + 文本正则。
//   - 结果写入 tmp/memory-status.json 的 mem0Write 段，/memory-status 可见（不静默吞错）。
//
// 顺序约束：嵌入式 Qdrant 同一数据目录只允许一个实例，并发会直接报
// "Storage folder … is already accessed by another instance of Qdrant client"。
// 常驻服务内部单线程 FIFO，天然串行；降级到 CLI 时由 memory-runtime 的 withMem0Lock
// 串行，且降级前会等待服务真正退出。流式补召回与写入重叠时不再依赖回合顺序。
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  loadMemoryConfig,
  mem0Add,
  nowIso,
  parseLastJson,
  piDir,
  prewarmMem0,
  sanitizeError,
  truncate,
  writeStatus,
  type MemoryConfig,
} from "../lib/memory-runtime.ts";
import { sendMemoryNotice } from "../lib/telegram-notify.ts";
import { loadActiveStateSlots, upsertStateSlot } from "../lib/state-slots.ts";

// 单轮最多筛查的用户消息条数（取最近 N 条）。筛选是一次模型调用，需要设上限。
const MAX_CANDIDATES = 2;
const WRITE_TIMEOUT_MS = 60_000;

const TASK_CONTROL_KEY = Symbol.for("work-pi.task-control.v1");
const CONTROL_MESSAGE_KEY = Symbol.for("work-pi.task-control.message.v1");
const FOREIGN_CHANNEL_KEY = Symbol.for("work-pi.foreign-channel.v1");

interface TaskControlPortLike {
  internal?: (sessionId: string) => boolean;
  isInternalMessage?: (message: object) => boolean;
}

interface ForeignChannelPortLike {
  isActive?: (sessionId?: string) => boolean;
}

/**
 * 判断当前回合是否应跳过直连 Telegram Bot API 推送：
 * 外来通道回合（如飞书）与内部控制/Relay 回合照常写入长期记忆，但不向 Telegram 发送「已记忆」通知。
 */
function shouldSuppressTelegramNotify(ctx: ExtensionContext | undefined, messages: unknown[]): boolean {
  const root = globalThis as unknown as Record<symbol, unknown>;
  const sessionId = ctx?.sessionManager?.getSessionId?.();
  const foreignPort = root[FOREIGN_CHANNEL_KEY] as ForeignChannelPortLike | undefined;
  if (foreignPort?.isActive?.(sessionId) === true) return true;
  const taskPort = root[TASK_CONTROL_KEY] as TaskControlPortLike | undefined;
  if (sessionId && taskPort?.internal?.(sessionId) === true) return true;
  for (const msg of messages) {
    if (!msg || typeof msg !== "object") continue;
    if (taskPort?.isInternalMessage?.(msg) === true) return true;
    if (CONTROL_MESSAGE_KEY in msg) return true;
  }
  return false;
}

/**
 * 事实筛选的出口：固定 provider + 固定模型，与作者实现一致。
 *
 * 作者原版直连 `https://api.commandcode.ai/provider/v1`，key 读 `~/.config/cmd-code/key`。
 * 本机没有那个 key 文件，commandcode 的登录态由 Magpie 网关持有，所以默认把地址指向本机网关。
 * 2026-11-10：Magpie 已下架 Qwen/Qwen3.7-Plus（chat/completions 返回 404），筛选模型改为
 * `auto/deepseek-v4.1-flash`。地址/模型/超时在 memory-config.json 的 `sediment` 段，
 * 环境变量 WORKPI_AUTOSEDIMENT_BASE / WORKPI_AUTOSEDIMENT_MODEL 优先。
 */

/** 一行一次沉淀决策的滚动日志。状态文件只保留最近一次，排障需要历史。 */
function autosedLog(outcome: string, detail = ""): void {
  try {
    const file = join(piDir(), "tmp", "autosediment.log");
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `[${nowIso()}] ${outcome}${detail ? `: ${detail}` : ""}\n`, "utf8");
  } catch {
    // 日志失败不影响主流程；状态文件仍是主观测入口
  }
}

/** 凭据：优先作者原路径，其次环境变量，最后用本机网关的固定 key。 */
function autosedKey(): string {
  try {
    const { readFileSync } = require("node:fs");
    const { homedir } = require("node:os");
    const { join } = require("node:path");
    const file = join(homedir(), ".config", "cmd-code", "key");
    const fromFile = readFileSync(file, "utf8").trim();
    if (fromFile) return fromFile;
  } catch {
    // 没有文件就走下面
  }
  return process.env.WORKPI_AUTOSEDIMENT_KEY?.trim() || process.env.COMMANDCODE_API_KEY?.trim() || "magpie";
}

interface StateUpdateProposal {
  key: string;
  value: string;
  expires_at?: string | null;
}

interface Verdict {
  save: boolean;
  memory: string;
  reason: string;
  /** 可选：L1 可变状态槽单值覆写提案（与长期 mem0 事实分流，互不污染）。 */
  stateUpdates: StateUpdateProposal[];
  /** true 表示筛选本身失败（网络/模型下架/解析），不是“判定不值得记”。 */
  failed?: boolean;
  errorClass?: string;
}

// 事实筛选提示词。移植自 joye 原版 v2.3，并扩展 L1 State Slots 分流：
// 稳定长期偏好/决策走 should_save/memory（写入 mem0），易变当前状态走 state_updates（单值覆写）。
const FILTER_SYSTEM = `你是长期记忆与状态槽分流筛选器。用户在跟 AI agent 的对话中说了下面这句话，请判断它是否值得存入长期记忆（mem0）或更新可变状态槽（state_updates）。

**默认不记、默认不写状态槽。** 绝大多数对话都不值得存——只有极少数情况才应记：

若输入包含此前助手方案，它仅用于解释用户明确确认的对象。只提取已被用户确认的长期约定、技术决定或当前有效状态；
不能把助手推测、任务完成自述、待办或未经验证的 worker 发现当事实。线索不足时不记，不扩大用户确认范围。

1. 值得入长期记忆（should_save=true）：
- 用户身份/背景/喜好等稳定事实（居住地、工作经历、长期习惯）
- 用户偏好与沟通风格（排版、格式、语气要求）
- 技术决策与理由（"以后X都用Y""改为Z因为W"）
- 踩坑经验/技术结论（具体路径、命令、报错、教训）
- 用户明确要求记住的内容（"记住X""记一下"）

2. 值得更新可变状态槽（state_updates，单值覆写，最多 2 条；没有则输出空数组 []）：
- 会随时间切换的当下状态/环境偏好（例："当前改用 TUN 模式代理" -> key="proxy_mode", value="TUN"；"这段时间主攻记忆系统升级" -> key="current_focus", value="升级双轨记忆系统"）
- key 必须是简短英文 snake_case（如 proxy_mode、current_focus、preferred_model_route），严禁使用 task_status/delivery_status/goal_status 等任务交付键
- 若仅为易变当前状态且非长期稳定原则，可只填 state_updates 而设 should_save=false

3. 不值得记也不写状态槽（should_save=false 且 state_updates=[]）——这些占了绝大多数：
- 任何一次性的问题/提问/澄清/请求（"X是什么？""帮我看看X""这个怎么改"）
- 汇报某次改动已提交/已修复（"修复了X，commit abc1234""提交了Y"）——可由代码确认，不记
- 不要把"收藏/整理/存档/转发"理解成"记住"——这类请求是文件管理操作，不是长期记忆指令
- 代码提交/开发进展汇报一律不记：commit、commit hash、push、PR 编号、版本号这类信息
  git log 和代码里都能查到，属于可从代码确认的过程性细节。提炼 memory 时也严禁夹带
  commit hash；项目进展只记结构性事实（上线了什么能力、什么决策），commit 细节不进记忆
- 对当前任务/项目的讨论、过程性描述、待办、计划（"我想做X""下一步做Y""这个先不急"）
- 对刚才回复的反馈/评价（"感觉不对""你说得对"）
- 寒暄/确认/纯指令（"好的""继续""看看"）
- 消息本身不包含新的稳定事实、偏好、决策或明确环境状态切换时，一律不记

只输出 JSON（不要输出其他文字）：{"should_save": true或false, "memory": "提炼后的陈述句（第三人称、含主语与日期；若 should_save=false 则为空串）", "state_updates": [{"key": "snake_case_key", "value": "简洁单行当前值", "expires_at": null}], "reason": "一句话理由"}`;

// 同一 session 内最近一次处理过的消息（agent_end 可能因重试/auto-compact 重复触发）
let lastWrite = { sessionKey: "", msgHash: "" };

// Telegram 引用回复标记：[reply|from:名字] 被引用的完整文本
// 被引用的内容是用户真正想记的（例：引用一条结论说"记一下"，值得记的是那条结论）
function extractQuote(text: string): string | null {
  const m = text.match(/\[reply\|from:[^\]]*\]\s*([\s\S]+)/);
  if (!m) return null;
  const quoted = m[1].trim();
  return quoted.length > 0 ? quoted : null;
}

function isWorthSaving(text: string): boolean {
  const t = text.trim();
  if (t.length === 0) return false;
  // 仅跳过整句纯确认；“好的，以后……”仍有信息，不能按开头一刀切。
  if (/^(好的|好|ok|嗯|可以|继续|看看|知道了|收到|谢谢|感谢|辛苦了|可以了|就这样|先这样|没问题|对|是的|行|来吧|搞|做吧|开始|等一下|稍等)[。！!，,\s]*$/i.test(t)) return false;
  // 其余短句交给模型筛选，避免“我想以后……”被长度规则误判。
  return true;
}

function extractUserMessages(messages: unknown[], previousMessages: unknown[] = []): string[] {
  const out: string[] = [];
  const textOf = (content: unknown): string => typeof content === "string" ? content : Array.isArray(content)
    ? content.filter(block => block?.type === "text").map(block => block.text).join("\n") : "";
  let previousAssistant = "";
  // 回合事件可能不带上一轮回复；从当前分支找到当前用户消息之前的方案。
  const branch = previousMessages.map(entry => (entry as any)?.message ?? entry);
  const currentUsers = new Set(messages.filter(item => (item as any)?.role === "user")
    .map(item => textOf((item as any).content)));
  // 同一句“好的”可能出现很多次；必须绑定最近这次确认，不能拿旧方案解释。
  let currentIndex = -1;
  for (let i = branch.length - 1; i >= 0; i--) {
    if (branch[i]?.role === "user" && currentUsers.has(textOf(branch[i].content))) { currentIndex = i; break; }
  }
  if (currentIndex >= 0) {
    for (let i = currentIndex - 1; i >= 0; i--) {
      if (branch[i]?.role === "assistant") { previousAssistant = textOf(branch[i].content).slice(0, 1600); break; }
    }
  }
  for (const msg of messages || []) {
    const m = msg as { role?: string; content?: unknown };
    if (m?.role === "assistant") { previousAssistant = textOf(m.content).slice(0, 1600); continue; }
    if (m?.role !== "user") continue;
    let text = "";
    if (typeof m.content === "string") text = m.content;
    else if (Array.isArray(m.content)) {
      text = m.content
        .filter((b) => b && typeof b === "object" && "text" in (b as object))
        .map((b) => (b as { text: string }).text)
        .join("\n");
    }
    // 去掉 telegram 元信息行（[telegram]、[time]）
    text = text.replace(/^\[telegram\]\s*/gm, "").replace(/^\[time\].*$/gm, "").trim();
    if (!text) continue;
    // 助手方案只能解释用户确认的对象，不能独立成为用户事实或完成证据。
    const adoptsPlan = /按.{0,12}(方案|建议)|就这样定|同意.{0,12}方案|采用.{0,12}方案/.test(text)
      || (/^(好的|好|可以|行)[。！!\s]*$/.test(text)
        && /以后|长期|统一|默认|约定|偏好/.test(previousAssistant)
        && /建议|方案|改为|采用/.test(previousAssistant));
    if (adoptsPlan && previousAssistant) {
      out.push(`[用户确认] ${text}\n[此前助手方案，仅用于解释确认对象，不作为已核验事实] ${previousAssistant}`);
      continue;
    }

    const quoted = extractQuote(text);
    const own = text.replace(/\[reply\|from:[^\]]*\]\s*[\s\S]*/, "").trim();
    const finalText = quoted
      ? (own ? `[用户引用] ${quoted}\n[用户原话] ${own}` : `[用户引用] ${quoted}`)
      : text;
    if (isWorthSaving(finalText)) out.push(finalText);
  }
  return out;
}

/**
 * 事实筛选：用固定 provider 的小模型判定"是否值得沉淀"，判定为真时提炼成第三人称陈述句。
 * 与作者实现一致：请求失败、超时、解析失败一律降级为不写入——宁可少记不漏记，
 * 避免过程性内容污染召回。ctx 仅为保持调用点签名保留，不再参与筛选。
 */
async function filterWithLLM(cfg: MemoryConfig, _ctx: ExtensionContext | undefined, text: string): Promise<Verdict> {
  const key = autosedKey();
  if (!key) {
    return { save: false, memory: "", stateUpdates: [], reason: "无筛选凭据，降级不写入", failed: true, errorClass: "no-credential" };
  }
  // 筛选提示词要求提炼句“含日期”。不提供当天日期时模型会自行编造（实测出现过 2026-05-22），
  // 所以把日期显式放进 system，并限定只能用这一天。
  const today = new Date().toISOString().slice(0, 10);
  try {
    const response = await fetch(`${cfg.sediment.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model: cfg.sediment.model,
        messages: [
          { role: "system", content: `${FILTER_SYSTEM}\n\n当前日期：${today}。提炼 memory 时如需日期，只能使用该日期。` },
          { role: "user", content: text },
        ],
        temperature: 0,
        // 300 对 reasoning 模型可能被思考 token 吃光导致 content 为空，留足余量。
        max_tokens: 600,
      }),
      signal: AbortSignal.timeout(cfg.sediment.timeoutMs),
    });
    if (!response.ok) {
      const errorClass = response.status === 404 ? "model-unavailable" : "http-error";
      throw Object.assign(new Error(`筛选接口返回 HTTP ${response.status}（model=${cfg.sediment.model}）`), { errorClass });
    }
    const json = (await response.json()) as { choices?: Array<{ message?: { content?: string } }> };
    const raw = json?.choices?.[0]?.message?.content ?? "";
    if (!raw.trim()) throw Object.assign(new Error("筛选模型返回空内容"), { errorClass: "empty-content" });
    const m = raw.match(/\{[\s\S]*\}/);
    if (!m) throw Object.assign(new Error("模型未返回 JSON"), { errorClass: "parse-error" });
    const parsed = JSON.parse(m[0]) as {
      should_save?: unknown;
      memory?: unknown;
      reason?: unknown;
      state_updates?: unknown;
    };
    const memory = typeof parsed.memory === "string" && parsed.memory.trim() ? parsed.memory.trim() : text;
    const stateUpdates: StateUpdateProposal[] = [];
    if (Array.isArray(parsed.state_updates)) {
      for (const item of parsed.state_updates.slice(0, 3)) {
        if (!item || typeof item !== "object") continue;
        const rec = item as { key?: unknown; value?: unknown; expires_at?: unknown };
        if (typeof rec.key === "string" && rec.key.trim() && typeof rec.value === "string" && rec.value.trim()) {
          stateUpdates.push({
            key: rec.key.trim(),
            value: rec.value.trim(),
            expires_at: typeof rec.expires_at === "string" && rec.expires_at.trim() ? rec.expires_at.trim() : null,
          });
        }
      }
    }
    return {
      save: parsed.should_save === true,
      memory,
      stateUpdates,
      reason: typeof parsed.reason === "string" ? parsed.reason : "",
    };
  } catch (e) {
    const errorClass = (e as { errorClass?: string }).errorClass ?? "filter-error";
    return {
      save: false,
      memory: "",
      stateUpdates: [],
      reason: `筛选失败，降级不写入: ${sanitizeError(String(e), 200)}`,
      failed: true,
      errorClass,
    };
  }
}

type WriteResult =
  | { ok: true; ids: string[]; durationMs: number }
  | { ok: false; errorClass: string; detail: string; durationMs: number };

async function writeToMem0(cfg: MemoryConfig, content: string): Promise<WriteResult> {
  // 优先常驻服务；不可用时 mem0Add 内部退回冷启动 CLI（并保证不与常驻服务并发）。
  const r = await mem0Add(cfg, content, WRITE_TIMEOUT_MS);
  const parsed = parseLastJson(r.stdout);
  if (!r.ok || parsed?.ok !== true) {
    const errorClass = !r.ok ? r.errorClass : "parse-error";
    return {
      ok: false,
      errorClass,
      detail: sanitizeError(parsed?.error ?? r.stderr ?? r.stdout ?? "add 返回无效成功响应", 200),
      durationMs: r.durationMs,
    };
  }
  const ids = Array.isArray(parsed.ids)
    ? parsed.ids.filter((id): id is string => typeof id === "string" && id.length > 0)
    : [];
  return { ok: true, ids, durationMs: r.durationMs };
}

/**
 * 自动沉淀写入成功后的 Telegram 推送。
 * best-effort：不 await、不回滚写入、不重试；结果只写滚动日志。
 * 目标复用 pi-telegram 的 PI_DIR/telegram.json，不新增密钥或轮询。
 */
function notifyMemorized(cfg: MemoryConfig, memory: string, merged: boolean): void {
  if (!cfg.sediment.notifyTelegram) return;
  void sendMemoryNotice({ dir: piDir(), memory, merged })
    .then((result) => {
      const outcome = result.state === "sent"
        ? "notify-ok"
        : result.state === "skipped"
          ? "notify-skipped"
          : result.state === "failed"
            ? "notify-failed"
            : "notify-unknown";
      autosedLog(
        outcome,
        result.state === "sent" ? `message_id=${result.messageId}` : (result.reason ?? ""),
      );
    })
    .catch((e) => autosedLog("notify-failed", truncate(String((e as Error)?.message ?? e), 160)));
}

export default function (pi: ExtensionAPI): void {
  const cfg = loadMemoryConfig();
  // 与 memory-inject 共享同一个 globalThis 常驻服务；重复调用是幂等的。
  prewarmMem0(cfg);

  pi.on("agent_end", async (event: { messages?: unknown[] }, ctx: ExtensionContext) => {
    try {
      // 自动沉淀默认开启；显式 autoSediment=false 时跳过，常驻工具仍可用。
      // 若显式打开 autoSediment，这里仍是 await 收尾，不是独立后台队列；
      // 原有顺序约束用于避免嵌入式 Qdrant 的读写进程相互争用。
      if (!cfg.autoSediment || !cfg.mem0.enabled) return;
      const messages = event?.messages;
      if (!Array.isArray(messages) || messages.length === 0) return;
      // 在异步筛选与写库之前先捕获当前回合来源，防止外来通道或内部回合误走直连 Telegram 推送。
      const suppressTelegramAtStart = shouldSuppressTelegramNotify(ctx, messages);
      const sessionKey = ctx?.sessionManager?.getSessionFile?.() ?? "";
      const candidates = extractUserMessages(messages, ctx?.sessionManager?.getBranch?.() ?? []).slice(-MAX_CANDIDATES);
      if (candidates.length === 0) return;

      for (const text of candidates) {
        const msgHash = createHash("sha1").update(text).digest("hex").slice(0, 12);
        if (lastWrite.sessionKey === sessionKey && lastWrite.msgHash === msgHash) continue;
        const verdict = await filterWithLLM(cfg, ctx, text);
        // 无论判定结果都更新防抖，避免同一条消息反复问模型
        lastWrite = { sessionKey, msgHash };
        autosedLog(
          verdict.failed ? "filter-failed" : verdict.save ? "save" : "skip",
          `${truncate(verdict.reason, 160)}${verdict.errorClass ? ` [${verdict.errorClass}]` : ""}`,
        );
        // 筛选失败是基础设施故障，不能伪装成“判定不值得沉淀”：否则状态文件长期 ok，
        // 写入断链只能靠翻历史发现（2026-11-01~11-10 的 404 就是这样漏掉的）。
        if (verdict.failed) {
          writeStatus("mem0Write", {
            ok: false,
            state: "degraded",
            lastFailureAt: nowIso(),
            errorClass: verdict.errorClass ?? "filter-error",
            detail: truncate(`筛选失败，未写入（model=${cfg.sediment.model}）：${verdict.reason}`, 300),
          });
          continue;
        }
        // 若筛选模型输出了 L1 状态槽更新，先以 verified_by="inferred" 执行受控单值覆写；
        // 用户确认槽位受保护不会被静默覆盖，且不占用 mem0 向量库。
        let slotUpdated = 0;
        let slotProtected = 0;
        let slotRejected = 0;
        if (verdict.stateUpdates.length > 0) {
          for (const upd of verdict.stateUpdates) {
            const sr = upsertStateSlot(piDir(), {
              key: upd.key,
              value: upd.value,
              expires_at: upd.expires_at ?? null,
              verified_by: "inferred",
              source: "autosediment",
            });
            if (sr.success) {
              if (sr.changed) slotUpdated += 1;
              autosedLog("slot-ok", `${sr.slot.key} (${sr.action})`);
            } else if (sr.blocked === "protected-user-slot") {
              slotProtected += 1;
              autosedLog("slot-protected", `${upd.key}: ${truncate(sr.error, 120)}`);
            } else {
              slotRejected += 1;
              autosedLog("slot-rejected", `${upd.key}: ${truncate(sr.error, 120)}`);
            }
          }
          const loaded = loadActiveStateSlots(piDir());
          writeStatus("stateSlots", {
            ok: !loaded.corrupt,
            state: loaded.corrupt ? "degraded" : "ok",
            lastSuccessAt: loaded.corrupt ? undefined : nowIso(),
            active: loaded.slots.length,
            userCount: loaded.userCount,
            inferredCount: loaded.inferredCount,
            expiredCount: loaded.expiredCount,
            detail: `自动更新 ${slotUpdated} 条${slotProtected ? `，用户槽受保护跳过 ${slotProtected} 条` : ""}${slotRejected ? `，拒绝 ${slotRejected} 条` : ""}；当前有效 ${loaded.slots.length} 条`,
          });
        }
        if (!verdict.save) {
          const slotNote = slotUpdated > 0
            ? `已更新状态槽 ${slotUpdated} 条；未写 mem0`
            : slotProtected > 0
              ? `状态槽受用户确认保护未覆盖 ${slotProtected} 条；未写 mem0`
              : `跳过（不值得沉淀）: ${truncate(verdict.reason, 180)}`;
          writeStatus("mem0Write", {
            ok: true,
            state: "ok",
            lastSuccessAt: nowIso(),
            detail: slotNote,
          });
          continue;
        }
        const r = await writeToMem0(cfg, verdict.memory);
        if (r.ok) {
          const merged = r.ids.length === 0;
          autosedLog(merged ? "write-merged" : "write-ok", `${r.ids.length} 条`);
          writeStatus("mem0Write", {
            ok: true,
            state: "ok",
            lastSuccessAt: nowIso(),
            durationMs: r.durationMs,
            detail: merged
              ? `已被相似记忆合并: ${truncate(verdict.memory, 160)}`
              : `写入 ${r.ids.length} 条: ${truncate(verdict.memory, 160)}`,
          });
          // 写入已落盘后再推送；外来通道/内部回合只跳过 Telegram 直推，记忆写入结果与状态保持不变。
          if (suppressTelegramAtStart || shouldSuppressTelegramNotify(ctx, messages)) {
            autosedLog("notify-skipped", "suppressed-foreign-or-internal-turn");
          } else {
            notifyMemorized(cfg, verdict.memory, merged);
          }
        } else {
          autosedLog("write-failed", `${r.errorClass}: ${truncate(r.detail, 160)}`);
          writeStatus("mem0Write", {
            ok: false,
            state: "degraded",
            lastFailureAt: nowIso(),
            errorClass: r.errorClass,
            durationMs: r.durationMs,
            detail: sanitizeError(r.detail, 300),
          });
        }
      }
    } catch (e) {
      // 写入侧失败绝不影响主流程，但必须可被 /memory-status 观察到
      autosedLog("error", truncate(String((e as Error)?.message ?? e), 200));
      writeStatus("mem0Write", {
        ok: false,
        state: "degraded",
        lastFailureAt: nowIso(),
        errorClass: "autosediment-error",
        detail: sanitizeError(String((e as Error)?.message ?? e), 300),
      });
    }
  });
}
