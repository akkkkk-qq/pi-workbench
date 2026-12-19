// session-recap — 每轮回复末尾追加一行状态总结（📌 状态 | 下一步），
// 并在 agent_end 时把 recap 行落盘到 PI_DIR/recaps/YYYY-MM-DD.md 形成可检索索引。
// 与 mem0 / memory.md 隔离：recap 只写增量状态行，只作近期检索线索，不能作为任务完成证据。
//
// Windows/work-pi 适配（相对 joye-pi-agent-config 原版）：
//   - 会话文件名解析兼容 Windows 反斜杠路径。
//   - 落盘结果写入 tmp/memory-status.json（recap 段）：成功/失败均可被 /memory-status 查看；
//     写入失败仍不中断主回复。
//   - 去重双保险：进程内 lastWrittenKey + 当日文件尾部已有相同 (session, recap) 行则跳过，
//     保证同一 session、同一 recap 不重复写入（跨进程重启也生效）。
import { appendFileSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { loadMemoryConfig, nowIso, piDir, writeStatus } from "../lib/memory-runtime.ts";

const RECAP_INSTRUCTION = `
[Session Recap]
每轮回复的**最末尾**追加一行（用纯文本，不加 markdown 代码块）：
📌 状态: <本轮完成了什么，10-20 字> | 下一步: <下一步动作，10-20 字>
规则：
- 只写**本轮增量**，不重复之前的内容，不写"我们讨论了 X"这类复述
- 一句话，保持一行；实在放不下拆两行
- 回复本来就极短（如纯确认）时可省略
- 这行是给用户的方向感提示，不是报告，不要展开
- 注意：这一行会被扩展自动落盘到 recaps/ 索引文件，所以保持单行、自包含（能脱离上下文看懂）
`;

const RECAPS_DIR = join(piDir(), "recaps");

// 去重：同一 session 文件 + 同一 recap 行只落盘一次（agent_end 可能因重试触发多次）
let lastWrittenKey = "";

function extractRecapLine(messages: unknown[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i] as { role?: string; content?: unknown };
    if (msg?.role !== "assistant") continue;
    const content = msg.content;
    if (typeof content === "string") {
      const line = findRecap(content);
      if (line) return line;
    } else if (Array.isArray(content)) {
      const texts: string[] = [];
      for (const block of content) {
        if (block && typeof block === "object" && "text" in (block as object)) {
          texts.push((block as { text: string }).text);
        }
      }
      const line = findRecap(texts.join("\n"));
      if (line) return line;
    }
  }
  return undefined;
}

// 兜底：找不到 📌 行时，从最后一条 assistant 文本自动生成一行 recap。
function generateFallbackRecap(messages: unknown[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i] as { role?: string; content?: unknown };
    if (msg?.role !== "assistant") continue;
    let text = "";
    const content = msg.content;
    if (typeof content === "string") {
      text = content;
    } else if (Array.isArray(content)) {
      const texts: string[] = [];
      for (const block of content) {
        if (block && typeof block === "object") {
          const b = block as { type?: string; text?: string };
          if (b.type === "text" && typeof b.text === "string") texts.push(b.text);
        }
      }
      text = texts.join("\n");
    }
    if (!text.trim()) continue;
    return summarize(text);
  }
  return undefined;
}

function summarize(text: string): string | undefined {
  let clean = text
    .replace(/[📌✅❌🔴🟡🟢🔵⚠️]/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[#*`>_~-]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  clean = clean.replace(/\|\s*下一步[:：].*$/u, "").trim();
  if (!clean) return undefined;
  const cut = clean.slice(0, 60);
  const lastSentence = cut.match(/^.*?[。！？!?]/);
  const head = lastSentence && lastSentence[0].length >= 8 ? lastSentence[0] : cut;
  const summary = head.slice(0, 55).replace(/[。！？!?\s]+$/, "");
  if (summary.length < 8) return undefined;
  return `📌 状态: ${summary} | 下一步: 见上`;
}

function findRecap(text: string): string | undefined {
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (line.startsWith("📌 状态:")) return line;
  }
  return undefined;
}

// Windows/POSIX 路径均可取到文件名
function baseName(p: string): string {
  const parts = p.split(/[\\/]/);
  return parts[parts.length - 1] || p;
}

function dayFileFor(now: Date): string {
  return join(
    RECAPS_DIR,
    `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}.md`,
  );
}

// 当日文件尾部已存在相同 (session, recap) 行 → 视为重复（跨进程去重）
function alreadyOnDisk(dayFile: string, sessionBase: string, recap: string): boolean {
  try {
    const st = statSync(dayFile);
    const fd = readFileSync(dayFile, "utf8");
    const tail = fd.slice(Math.max(0, fd.length - 16_384));
    return tail.split("\n").some((l) => l.includes(`\`${sessionBase}\``) && l.includes(recap));
  } catch {
    return false;
  }
}

function appendRecap(sessionFile: string | undefined, recap: string, mode: "prompt" | "silent") {
  const now = new Date();
  const dayFile = dayFileFor(now);
  const sessionBase = sessionFile ? baseName(sessionFile) : "(unknown)";
  try {
    mkdirSync(RECAPS_DIR, { recursive: true });
    const time = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
    const key = `${sessionBase}|${recap}`;
    if (key === lastWrittenKey || alreadyOnDisk(dayFile, sessionBase, recap)) {
      return; // 同一 session、同一 recap 不重复写入
    }
    appendFileSync(dayFile, `- ${time} \`${sessionBase}\` ${recap}\n`, "utf8");
    lastWrittenKey = key;
    writeStatus("recap", {
      ok: true,
      state: "ok",
      mode,
      lastSuccessAt: nowIso(),
      lastWrittenFile: dayFile,
      detail: undefined,
      errorClass: undefined,
    });
  } catch (e) {
    // 落盘失败不影响主回复，但必须可被 /memory-status 观察到
    writeStatus("recap", {
      ok: false,
      state: "error",
      mode,
      lastFailureAt: nowIso(),
      errorClass: "fs-error",
      detail: `${(e as Error)?.name ?? "Error"}: ${String((e as Error)?.message ?? e).slice(0, 200)} (dir=${RECAPS_DIR})`,
      lastWrittenFile: dayFile,
    });
  }
}

export default function (pi: {
  on(event: string, handler: (event: any, ctx: any) => unknown): void;
}) {
  const cfg = loadMemoryConfig();

  pi.on("before_agent_start", (event: { systemPrompt?: string }) => {
    // 静默提取模式下不注入 [Session Recap] 指令，避免每轮回复末尾出现机械套话尾巴；
    // agent_end 仍用本地规则提取首句摘要落盘 recaps/，保持日记索引与状态观测完整。
    if (!cfg.recap.injectPrompt) return undefined;
    const existing = event.systemPrompt ?? "";
    if (existing.includes("[Session Recap]")) return undefined; // 幂等
    return {
      systemPrompt: `${existing}\n${RECAP_INSTRUCTION}`,
    };
  });

  pi.on(
    "agent_end",
    (
      event: { messages?: unknown[] },
      ctx: { sessionManager?: { getSessionFile?: () => string | undefined } },
    ) => {
      const messages = event.messages;
      if (!Array.isArray(messages) || messages.length === 0) return;
      const sessionFile = ctx.sessionManager?.getSessionFile?.();
      const recap = extractRecapLine(messages) ?? generateFallbackRecap(messages);
      if (!recap) return;
      appendRecap(sessionFile, recap, cfg.recap.injectPrompt ? "prompt" : "silent");
    },
  );
}
