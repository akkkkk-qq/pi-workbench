import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** 默认行数，与上游 tail -n 25 一致。 */
export const LOG_TAIL_LINES = 25;
/** Telegram 单条消息正文上限；上游同样取 3000。 */
export const LOG_TAIL_CHARS = 3000;
/** 单次最多从文件尾部读取的字节数：远大于 25 行常规日志，又不至于把大文件读进内存。 */
export const LOG_TAIL_MAX_BYTES = 64 * 1024;
/** 启动器约定的工作区日志子目录（与 .runtime/ 下其它运行期证据并列）。 */
export const LOG_DIR_RELATIVE = join(".runtime", "logs");
export const DEFAULT_LOG_FILE_NAME = "workbench.log";
/** 显式覆盖用的环境变量：只接受纯文件名，不允许走出约定目录。 */
export const LOG_FILE_ENV = "PI_AGENT_LOG_FILE";
/** 仅用于测试/隔离环境指定工作区根；生产由模块位置推导。 */
export const WORKSPACE_ROOT_ENV = "PI_AGENT_WORKSPACE_ROOT";

export type LogTailResult =
  | { kind: "missing"; path: string }
  | { kind: "empty"; path: string; sizeBytes: number }
  | { kind: "unreadable"; path: string; reason: string }
  | { kind: "text"; path: string; text: string; sizeBytes: number; truncatedHead: boolean };

/** 保持与原 `agent-workspace/src/pi-control.ts` 一致的默认锚点，使 `new URL("../../", from)` 指向工作区根。 */
const DEFAULT_ROOT_ANCHOR = new URL("../pi-control.ts", import.meta.url).href;

/**
 * 工作区根目录：agent-workspace/src/pi-control.ts 与 Windows 根目录脚本（run-pi-main.ps1 等）
 * 构成两层结构，因此根目录是模块所在目录的上两级。用锚点 URL 而不是 process.cwd()，
 * 因为 Pi 的启动工作目录可以被改掉，日志位置不能跟着漂移。
 */
export function resolveWorkspaceRoot(from: string = DEFAULT_ROOT_ANCHOR): string | undefined {
  try {
    const url = new URL(from);
    if (url.protocol !== "file:") return undefined;
    return resolve(fileURLToPath(new URL("../../", url)));
  } catch {
    return undefined;
  }
}

/** 只接受纯文件名，避免 `/pi_logs` 或环境变量被用来读取任意路径。 */
function safeLogFileSuffix(name: string | undefined): string {
  const raw = (name ?? "").split(/[\\/]/).pop() ?? "";
  const cleaned = raw.replace(/[^\w.-]/g, "").replace(/^\.+/, "");
  return cleaned || DEFAULT_LOG_FILE_NAME;
}

/**
 * 解析 /pi_logs 要读的日志文件。
 *
 * Windows 启动器（run-pi.ps1 / run-pi-main.ps1 / agent.ps1）都是在前台 pane 里直接运行，
 * 不写 /tmp/restart-pi.log 这种文件（Windows 也没有 /tmp）。约定位置为：
 *   <工作区根>/.runtime/logs/<日志文件名>
 * 上游的 /tmp/restart-pi.log 只作为"上次已有日志"的兜底，实际很少命中，不写进提示。
 */
export function resolveWorkbenchLogPath(options: { workspaceRoot?: string; logFile?: string } = {}): string {
  const root = options.workspaceRoot || resolveWorkspaceRoot();
  if (!root) throw new Error("无法确定工作区根目录，不能定位日志文件");
  return join(resolve(root), LOG_DIR_RELATIVE, safeLogFileSuffix(options.logFile));
}

/**
 * 只读取文件尾部：按固定上限从末尾反向读到足以覆盖 maxLines 行的换行处为止。
 * 大文件不会被整体读入内存；行数不足 25 时退化为"整个文件"（文件本身受上限约束）。
 */
export function readLogTail(
  path: string,
  options: { maxLines?: number; maxBytes?: number } = {},
): LogTailResult {
  const maxLines = Math.max(1, options.maxLines ?? LOG_TAIL_LINES);
  const maxBytes = Math.max(1, options.maxBytes ?? LOG_TAIL_MAX_BYTES);
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { kind: "missing", path };
    return { kind: "unreadable", path, reason: error instanceof Error ? error.message : String(error) };
  }
  try {
    const size = fstatSync(fd).size;
    if (size === 0) return { kind: "empty", path, sizeBytes: 0 };
    const length = Math.min(size, maxBytes);
    const start = size - length;
    const buffer = Buffer.alloc(length);
    const read = readSync(fd, buffer, 0, length, start);
    const chunk = buffer.subarray(0, read).toString("utf8");
    // 首行可能是被字节上限截断的半行（或 UTF-8 多字节字符被切开），一并丢弃。
    const lines = chunk.split(/\r?\n/u);
    if (start > 0) lines.shift();
    // 文件以换行结尾时最后一项是空串，不代表一行内容。
    while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    return {
      kind: "text",
      path,
      text: lines.slice(-maxLines).join("\n"),
      sizeBytes: size,
      truncatedHead: start > 0,
    };
  } catch (error) {
    return { kind: "unreadable", path, reason: error instanceof Error ? error.message : String(error) };
  } finally {
    try { closeSync(fd); } catch { /* 关闭失败不影响已经读到的内容 */ }
  }
}

/**
 * 日志脱敏：日志里可能出现 bot token、API key、Authorization 头或 CLI 登录串，
 * 这里做基本遮蔽（只保留可辨认的前缀，便于定位是哪个配置出错）。
 * 这不是安全边界，只是避免把凭据整段发进 Telegram 聊天记录。
 */
const REDACTION_RULES: Array<{ pattern: RegExp; replace: (...match: string[]) => string }> = [
  // Telegram bot token：<bot id>:<35 位以上密钥>
  { pattern: /\b\d{5,}:[A-Za-z0-9_-]{30,}\b/gu, replace: (m0) => `${m0.split(":")[0]}:<已隐藏>` },
  // 常见厂商密钥前缀（OpenAI/Anthropic/GitHub/Slack/Google/sk- 风格）
  { pattern: /\b(?:sk|rk|pk)-[A-Za-z0-9_-]{12,}\b/gu, replace: (m0) => `${m0.slice(0, 5)}<已隐藏>` },
  { pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/gu, replace: (m0) => `${m0.slice(0, 4)}_<已隐藏>` },
  { pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/gu, replace: () => "github_pat_<已隐藏>" },
  { pattern: /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/gu, replace: (m0) => `${m0.split("-")[0]}-<已隐藏>` },
  { pattern: /\bAIza[A-Za-z0-9_-]{30,}\b/gu, replace: () => "AIza<已隐藏>" },
  // Bearer / Basic 凭据必须排在 key=value 规则之前：
  // 形如 `Authorization: Bearer eyJ...` 的日志，若让 key=value 先命中，会把 `Bearer` 当作值遮蔽，
  // 真正的令牌失去前缀后不再被"Bearer <凭据>"规则认出，令牌本体就原样留在日志里。
  { pattern: /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/giu, replace: (_m0, scheme) => `${scheme} <已隐藏>` },
  // key=value / "token": "..." 形式，key 名命中敏感词。
  // key 的字符类以 \w 起头（含下划线）：TELEGRAM_BOT_TOKEN / _API_KEY 这类以下划线开头的变量名
  // 若限定首字符为字母数字，会同时漏过"厂商前缀"规则（它是环境变量名，不是 sk- 形式）而整条泄漏。
  {
    pattern: /\b(\w*(?:token|secret|passwd|password|api[_-]?key|apikey|authorization|access[_-]?key|private[_-]?key)\w*)(["']?\s*[:=]\s*)(?:(["'])([^\r\n]*?)\3|[^\s"'`,;]{4,})/giu,
    replace: (_m0, key, sep, quote) => `${key}${sep}${quote ?? ""}<已隐藏>${quote ?? ""}`,
  },
  // 命令行形式：--token xxx / --api-key=xxx / -password xxx（空格或等号分隔都覆盖）。
  // 日志里常见 CLI 调用回显，这种写法没有冒号，前面的 key=value 规则匹配不到。
  {
    pattern: /(--?[\w-]*(?:token|secret|passwd|password|api[_-]?key|apikey|auth|access[_-]?key|private[_-]?key)[\w-]*)(\s*[:=]\s*|\s+)(?:(["'])([^\r\n]*?)\3|[^\s"'`,;]{4,})/giu,
    replace: (_m0, key, sep, quote) => `${key}${sep}${quote ?? ""}<已隐藏>${quote ?? ""}`,
  },
  // URL 内嵌账号密码
  { pattern: /(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/:@]+:[^\s/@]+@/giu, replace: (_m0, scheme) => `${scheme}<已隐藏>@` },
];

export function redactLogText(text: string): { text: string; redactedCount: number } {
  let output = text;
  let redactedCount = 0;
  for (const rule of REDACTION_RULES) {
    output = output.replace(rule.pattern, (...args: unknown[]) => {
      redactedCount += 1;
      return rule.replace(...(args.slice(0, -2) as string[]));
    });
  }
  return { text: output, redactedCount };
}

/** 截断到上限，并且不把代理对（emoji 等）从中间切断。 */
export function clipText(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (maxChars <= 0) return { text: "", truncated: text.length > 0 };
  if (text.length <= maxChars) return { text, truncated: false };
  let end = maxChars;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return { text: text.slice(0, end), truncated: true };
}

function longestBacktickRun(text: string): number {
  let longest = 0;
  for (const match of text.matchAll(/`+/gu)) longest = Math.max(longest, match[0].length);
  return longest;
}

/**
 * 格式化 /pi_logs 的回复正文：先脱敏再按上限截断，避免半截密钥逃脱脱敏。
 */
export function formatLogsText(path: string): string {
  const tail = readLogTail(path, { maxLines: LOG_TAIL_LINES });
  const header = `📋 ${basename(path)}（最后 ${LOG_TAIL_LINES} 行，最多 ${LOG_TAIL_CHARS} 字符，已脱敏）`;
  if (tail.kind === "missing") {
    return [
      `📋 找不到日志文件：${path}`,
      // 必须如实说明：当前启动器用 Start-Process -NoNewWindow 把子进程输出直接交给前台终端，
      // 并不重定向到文件。写成「启动器会写」会让用户以为等一会儿就有了，实际永远不会出现。
      "当前启动器（run-pi-main.ps1）把 Pi 输出直接留在运行它的终端里，不写这个文件；",
      "因此除非你另外做了重定向，这里会一直是空的。需要接上日志可把终端输出重定向到该路径，",
      "或用 PI_AGENT_LOG_FILE 指向已有的日志文件名。",
    ].join("\n");
  }
  if (tail.kind === "empty") {
    return `${header}\n文件当前为空（还没有写入内容）。`;
  }
  if (tail.kind === "unreadable") {
    return `📋 无法读取日志文件：${path}\n原因：${tail.reason}`;
  }
  const redacted = redactLogText(tail.text);
  const clipped = clipText(redacted.text, LOG_TAIL_CHARS);
  const notes = [
    `（文件 ${tail.sizeBytes} 字节；超长部分已截断）`,
    ...(tail.truncatedHead ? ["（只读取了文件尾部，前面更早的内容未包含）"] : []),
    ...(redacted.redactedCount > 0 ? [`（已隐藏 ${redacted.redactedCount} 处疑似密钥/令牌）`] : []),
  ];
  // 代码块用 3 个反引号；日志里出现反引号时改用更长的围栏，避免提前闭合把内容说成命令。
  const fence = "`".repeat(Math.max(3, longestBacktickRun(redacted.text) + 1));
  return [
    header,
    notes.join(""),
    `${fence}\n${clipped.text}\n${fence}`,
    ...(clipped.truncated ? [`（正文已按 ${LOG_TAIL_CHARS} 字符上限截断，下面还有内容未显示）`] : []),
  ].join("\n");
}
