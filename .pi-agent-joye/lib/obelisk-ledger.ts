// obelisk-ledger — L3 跨 Agent 确定性工程账本封装（@obelisk-apps/cli）。
//
// 设计原则：
// - 只读按需下钻：查询结果永不自动注入主 Prompt，由主 Agent（engineering_ledger 工具 / /ledger）
//   或派发 Worker（scripts/ledger-cli.ts）按需调用。
// - Windows 适配：
//   1. 优先用 process.execPath（node）直接执行 obelisk.js，避免 .cmd / PowerShell 转义问题；
//   2. 自动生成并维护无 BOM 的 OBELISK_HOME/settings.json，固定 providerRoots.pi；
//   3. 文件轨迹查询使用 LOWER(REPLACE(file_path, '\', '/')) 归一化，解决跨 Agent 斜杠与盘符大小写分裂。
// - 信任边界：结果一律附带历史账本免责声明，不替代当前工作区文件或 SQLite 交付状态机/收据；
//   CLI 缺失、损坏或超时均优雅降级并落盘到 tmp/memory-status.json（obeliskLedger 段）。
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  fileStat,
  nowIso,
  piDir,
  sanitizeError,
  truncate,
  writeStatus,
  type MemoryConfig,
} from "./memory-runtime.ts";

export const LEDGER_DISCLAIMER =
  "【L3 工程账本历史记录】以下为跨 Agent 只读历史线索（会话原文/文件轨迹/报错记录），" +
  "不代表当前文件或任务状态；当前代码与交付状态一律以工作区文件、SQLite 任务库与不可变收据为准。";

export type ObeliskErrorClass =
  | "disabled"
  | "not-installed"
  | "timeout"
  | "spawn-error"
  | "exit-nonzero"
  | "parse-error"
  | "ok";

export interface ObeliskRunResult<T = unknown> {
  ok: boolean;
  data?: T;
  errorClass: ObeliskErrorClass;
  error?: string;
  durationMs: number;
}

export interface ObeliskOverviewData {
  dbPath: string;
  dbBytes: number;
  sources: Array<{ source: string; sessions: number; messages: number }>;
  totalSessions: number;
  totalMessages: number;
  totalToolCalls: number;
  totalFailures: number;
  recentProjects: Array<{ project_path: string | null; session_count: number; last_session_at: string | null }>;
}

export interface ObeliskSearchHit {
  source: string;
  sessionId: string;
  projectPath: string;
  timestamp: string;
  role: string;
  snippet: string;
}

export interface ObeliskFileTrailHit {
  source: string;
  tool: string;
  filePath: string;
  timestamp: string;
  sessionId: string;
  projectPath: string;
}

export interface ObeliskFailureHit {
  source: string;
  tool: string;
  filePath: string;
  timestamp: string;
  sessionId: string;
  projectPath: string;
  excerpt: string;
  nextHint: string;
}

export function obeliskDbPath(cfg: MemoryConfig): string {
  return join(cfg.obelisk.home, "obelisk.sqlite");
}

export function obeliskSettingsPath(cfg: MemoryConfig): string {
  return join(cfg.obelisk.home, "settings.json");
}

function isJsEntrypoint(cli: string): boolean {
  return /\.(?:m|c)?js$/i.test(cli.trim());
}

export function isObeliskInstalled(cfg: MemoryConfig): boolean {
  if (!cfg.obelisk.enabled) return false;
  const cli = cfg.obelisk.cli.trim();
  if (!cli) return false;
  return isJsEntrypoint(cli) ? existsSync(cli) : true;
}

/**
 * 确保 OBELISK_HOME/settings.json 存在且为无 BOM UTF-8，且固定 providerRoots.pi 指向本工作区会话目录。
 * 保留用户已配置的其他 providerRoots，不破坏已有自定义设置。
 */
export function ensureObeliskSettings(cfg: MemoryConfig): { path: string; updated: boolean } {
  const home = cfg.obelisk.home;
  const settingsPath = obeliskSettingsPath(cfg);
  mkdirSync(home, { recursive: true });
  const piRoot = cfg.search.sessionsDir.replace(/\\/g, "/");

  let current: Record<string, unknown> = {};
  if (existsSync(settingsPath)) {
    try {
      // 容错剥离意外写入的 UTF-8 BOM（PowerShell 5.1 Set-Content 常见坑）
      const raw = readFileSync(settingsPath, "utf8").replace(/^\uFEFF/, "");
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        current = parsed as Record<string, unknown>;
      }
    } catch {
      // 若已有配置损坏，重写为干净的最小配置避免阻塞所有查询
      current = {};
    }
  }

  const roots =
    current.providerRoots && typeof current.providerRoots === "object" && !Array.isArray(current.providerRoots)
      ? { ...(current.providerRoots as Record<string, unknown>) }
      : {};
  const needUpdate = !existsSync(settingsPath) || roots.pi !== piRoot;
  if (!needUpdate) return { path: settingsPath, updated: false };

  roots.pi = piRoot;
  const next = { ...current, providerRoots: roots };
  const content = JSON.stringify(next, null, 2) + "\n";
  const tmpPath = `${settingsPath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    writeFileSync(tmpPath, content, { encoding: "utf8", flag: "wx" });
    renameSync(tmpPath, settingsPath);
  } finally {
    try { rmSync(tmpPath, { force: true }); } catch { /* already renamed */ }
  }
  return { path: settingsPath, updated: true };
}

function parseJsonFromStdout(stdout: string): unknown {
  const trimmed = (stdout || "").trim();
  if (!trimmed) throw new Error("Obelisk 输出为空");
  try {
    return JSON.parse(trimmed);
  } catch {
    // 若前置存在非 JSON 警告行，尝试从首个 '{' 或 '[' 起解析
    const firstObj = trimmed.indexOf("{");
    const firstArr = trimmed.indexOf("[");
    const start = firstObj >= 0 && firstArr >= 0 ? Math.min(firstObj, firstArr) : Math.max(firstObj, firstArr);
    if (start >= 0) {
      return JSON.parse(trimmed.slice(start));
    }
    throw new Error(`无法解析 Obelisk JSON 输出: ${truncate(trimmed, 160)}`);
  }
}

function execObelisk(
  cfg: MemoryConfig,
  args: string[],
  timeoutMs: number,
): Promise<{ ok: boolean; stdout: string; stderr: string; errorClass: ObeliskErrorClass; durationMs: number }> {
  const started = Date.now();
  if (!cfg.obelisk.enabled) {
    return Promise.resolve({ ok: false, stdout: "", stderr: "Obelisk 已被配置禁用", errorClass: "disabled", durationMs: 0 });
  }
  const cli = cfg.obelisk.cli.trim();
  if (!cli || (isJsEntrypoint(cli) && !existsSync(cli))) {
    return Promise.resolve({
      ok: false,
      stdout: "",
      stderr: `未找到 Obelisk CLI: ${cli || "(空)"}`,
      errorClass: "not-installed",
      durationMs: 0,
    });
  }

  try {
    ensureObeliskSettings(cfg);
  } catch (error) {
    return Promise.resolve({
      ok: false,
      stdout: "",
      stderr: `初始化 Obelisk settings.json 失败: ${sanitizeError(error, 200)}`,
      errorClass: "spawn-error",
      durationMs: Date.now() - started,
    });
  }

  const command = isJsEntrypoint(cli) ? process.execPath : cli;
  const finalArgs = isJsEntrypoint(cli) ? [cli, ...args] : args;

  return new Promise((resolve) => {
    execFile(
      command,
      finalArgs,
      {
        timeout: timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true,
        env: {
          ...process.env,
          OBELISK_HOME: cfg.obelisk.home,
        },
      },
      (error, stdout, stderr) => {
        const durationMs = Date.now() - started;
        if (!error) {
          resolve({ ok: true, stdout: stdout ?? "", stderr: stderr ?? "", errorClass: "ok", durationMs });
          return;
        }
        const e = error as NodeJS.ErrnoException & { killed?: boolean; code?: number | string; signal?: string };
        let errorClass: ObeliskErrorClass = "spawn-error";
        if (e.killed || e.signal === "SIGTERM") errorClass = "timeout";
        else if (typeof e.code === "number") errorClass = "exit-nonzero";
        resolve({
          ok: false,
          stdout: stdout ?? "",
          stderr: stderr || e.message || String(error),
          errorClass,
          durationMs,
        });
      },
    );
  });
}

function recordLedgerStatus(
  cfg: MemoryConfig,
  action: string,
  res: { ok: boolean; errorClass: ObeliskErrorClass; detail?: string; durationMs: number },
): void {
  const db = fileStat(obeliskDbPath(cfg));
  writeStatus("obeliskLedger", {
    ok: res.ok,
    state: res.errorClass === "disabled" ? "disabled" : res.ok ? "ok" : "degraded",
    action,
    lastSuccessAt: res.ok ? nowIso() : undefined,
    lastFailureAt: res.ok ? undefined : nowIso(),
    errorClass: res.ok ? undefined : res.errorClass,
    durationMs: res.durationMs,
    dbPath: obeliskDbPath(cfg),
    dbBytes: db.bytes,
    detail: res.detail ? sanitizeError(res.detail, 240) : undefined,
  });
}

/**
 * 通过临时脚本执行只读 obelisk --query 并解析 JSON 输出；脚本执行后自动清理。
 */
async function runQueryScript<T>(
  cfg: MemoryConfig,
  action: string,
  scriptBody: string,
): Promise<ObeliskRunResult<T>> {
  const queryDir = join(piDir(), "tmp", "obelisk-queries");
  let scriptPath = "";
  const started = Date.now();
  try {
    mkdirSync(queryDir, { recursive: true });
    scriptPath = join(queryDir, `q-${process.pid}-${randomUUID().slice(0, 8)}.mjs`);
    writeFileSync(scriptPath, scriptBody, "utf8");
    const r = await execObelisk(cfg, ["--query", scriptPath], cfg.obelisk.queryTimeoutMs);
    if (!r.ok) {
      const detail = sanitizeError(r.stderr || r.stdout || `obelisk 执行失败 (${r.errorClass})`, 240);
      recordLedgerStatus(cfg, action, { ok: false, errorClass: r.errorClass, detail, durationMs: r.durationMs });
      return { ok: false, errorClass: r.errorClass, error: detail, durationMs: r.durationMs };
    }
    try {
      const parsed = parseJsonFromStdout(r.stdout) as T & { error?: string };
      if (parsed && typeof parsed === "object" && "error" in parsed && typeof parsed.error === "string") {
        const detail = sanitizeError(parsed.error, 240);
        recordLedgerStatus(cfg, action, { ok: false, errorClass: "exit-nonzero", detail, durationMs: r.durationMs });
        return { ok: false, errorClass: "exit-nonzero", error: detail, durationMs: r.durationMs };
      }
      recordLedgerStatus(cfg, action, { ok: true, errorClass: "ok", detail: `${action} 成功`, durationMs: r.durationMs });
      return { ok: true, data: parsed, errorClass: "ok", durationMs: r.durationMs };
    } catch (error) {
      const detail = sanitizeError(error, 240);
      recordLedgerStatus(cfg, action, { ok: false, errorClass: "parse-error", detail, durationMs: r.durationMs });
      return { ok: false, errorClass: "parse-error", error: detail, durationMs: r.durationMs };
    }
  } finally {
    if (scriptPath) {
      try { rmSync(scriptPath, { force: true }); } catch { /* best effort */ }
    }
  }
}

/** 全量重建或初始化 Obelisk 索引库。 */
export async function buildObeliskLedger(cfg: MemoryConfig): Promise<ObeliskRunResult<{ db: string; dbBytes: number }>> {
  const r = await execObelisk(cfg, ["--build"], cfg.obelisk.buildTimeoutMs);
  if (!r.ok) {
    const detail = sanitizeError(r.stderr || r.stdout || `build 失败 (${r.errorClass})`, 240);
    recordLedgerStatus(cfg, "build", { ok: false, errorClass: r.errorClass, detail, durationMs: r.durationMs });
    return { ok: false, errorClass: r.errorClass, error: detail, durationMs: r.durationMs };
  }
  const db = fileStat(obeliskDbPath(cfg));
  recordLedgerStatus(cfg, "build", {
    ok: true,
    errorClass: "ok",
    detail: `建库完成（${(db.bytes / (1024 * 1024)).toFixed(1)} MB）`,
    durationMs: r.durationMs,
  });
  return { ok: true, data: { db: obeliskDbPath(cfg), dbBytes: db.bytes }, errorClass: "ok", durationMs: r.durationMs };
}

/** 账本总览：各 Agent 会话/消息数、工具调用数、报错数与近期项目。 */
export async function queryObeliskOverview(cfg: MemoryConfig): Promise<ObeliskRunResult<ObeliskOverviewData>> {
  const script = `
const sesRows = sql("SELECT source, COUNT(*) AS sessions FROM sessions GROUP BY source ORDER BY sessions DESC");
const msgRows = sql("SELECT source, COUNT(*) AS messages FROM messages WHERE visibility = 'visible' GROUP BY source");
const msgMap = new Map(msgRows.map(r => [r.source, Number(r.messages || 0)]));
const sources = sesRows.map(r => ({
  source: String(r.source || "unknown"),
  sessions: Number(r.sessions || 0),
  messages: msgMap.get(r.source) ?? 0,
}));
const totalSessions = sources.reduce((a, b) => a + b.sessions, 0);
const totalMessages = sources.reduce((a, b) => a + b.messages, 0);
const totalToolCalls = Number(sql("SELECT COUNT(*) AS n FROM tool_calls")[0]?.n || 0);
const totalFailures = Number(sql("SELECT COUNT(*) AS n FROM tool_results WHERE is_error = 1")[0]?.n || 0);
const ov = overview({ limit: 6 });
const recentProjects = Array.isArray(ov?.projects)
  ? ov.projects.slice(0, 6).map(p => ({
      project_path: p.project_path ?? null,
      session_count: Number(p.session_count || 0),
      last_session_at: p.last_session_at ?? null,
    }))
  : [];
return { sources, totalSessions, totalMessages, totalToolCalls, totalFailures, recentProjects };
`;
  const res = await runQueryScript<Omit<ObeliskOverviewData, "dbPath" | "dbBytes">>(cfg, "overview", script);
  if (!res.ok || !res.data) return res as ObeliskRunResult<ObeliskOverviewData>;
  const db = fileStat(obeliskDbPath(cfg));
  return {
    ...res,
    data: { ...res.data, dbPath: obeliskDbPath(cfg), dbBytes: db.bytes },
  };
}

/** 跨 Agent 会话全文检索（支持中文与英文）。 */
export async function queryObeliskSearch(
  cfg: MemoryConfig,
  opts: { query: string; source?: string; limit?: number },
): Promise<ObeliskRunResult<ObeliskSearchHit[]>> {
  const q = (opts.query || "").trim();
  if (!q) return { ok: false, errorClass: "parse-error", error: "query 不能为空", durationMs: 0 };
  const limit = Math.min(Math.max(1, opts.limit ?? 6), 20);
  const source = opts.source?.trim() || "";

  const script = `
const params = ${JSON.stringify({ q, limit, source })};
const searchOpts = { limit: params.limit };
if (params.source) searchOpts.source = params.source;
const raw = search(params.q, searchOpts);
const items = Array.isArray(raw) ? raw : [];
return items.slice(0, params.limit).map(item => {
  const msg = item.message || {};
  const ses = item.session || {};
  const text = String(msg.text || item.snippet || "").replace(/\\s+/g, " ").trim();
  return {
    source: String(ses.source || msg.source || "unknown"),
    sessionId: String(ses.id || msg.session_id || ""),
    projectPath: String(ses.project_path || msg.cwd || ""),
    timestamp: String(msg.timestamp || ses.started_at || ""),
    role: String(msg.role || msg.type || ""),
    snippet: text.slice(0, 260),
  };
});
`;
  return runQueryScript<ObeliskSearchHit[]>(cfg, "search", script);
}

/**
 * 跨 Agent 文件轨迹查询（File Trails）：
 * 统一用 LOWER(REPLACE(tc.file_path, '\', '/')) 做 Windows 路径归一化，
 * 解决不同 Agent 混用反斜杠、正斜杠与盘符大小写导致原生 fileHistory 漏查的问题。
 */
export async function queryObeliskFileTrails(
  cfg: MemoryConfig,
  opts: { filePath: string; source?: string; editsOnly?: boolean; limit?: number },
): Promise<ObeliskRunResult<ObeliskFileTrailHit[]>> {
  const normalized = (opts.filePath || "").trim().replace(/\\/g, "/").toLowerCase();
  if (!normalized) return { ok: false, errorClass: "parse-error", error: "filePath 不能为空", durationMs: 0 };
  const limit = Math.min(Math.max(1, opts.limit ?? 10), 30);
  const source = opts.source?.trim() || "";
  const editsOnly = opts.editsOnly === true;

  const script = `
const params = ${JSON.stringify({ pattern: `%${normalized}%`, source, editsOnly, limit })};
const where = [
  "tc.file_path IS NOT NULL",
  "tc.file_path != ''",
  "LOWER(REPLACE(tc.file_path, char(92), '/')) LIKE ?",
];
const bind = [params.pattern];
if (params.source) {
  where.push("s.source = ?");
  bind.push(params.source);
}
if (params.editsOnly) {
  where.push("LOWER(tc.name) IN ('edit', 'write', 'edit_file', 'write_file', 'multi_edit', 'apply_patch', 'replace_file_content', 'multi_replace_file_content', 'write_to_file')");
}
bind.push(params.limit);
const rows = sql(
  "SELECT s.source, tc.name AS tool, tc.file_path AS filePath, COALESCE(m.timestamp, s.started_at, '') AS timestamp, s.id AS sessionId, COALESCE(s.project_path, m.cwd, '') AS projectPath " +
  "FROM tool_calls tc " +
  "JOIN sessions s ON tc.session_id = s.id " +
  "LEFT JOIN messages m ON tc.message_uuid = m.uuid " +
  "WHERE " + where.join(" AND ") + " " +
  "ORDER BY timestamp DESC LIMIT ?",
  ...bind
);
return rows.map(r => ({
  source: String(r.source || "unknown"),
  tool: String(r.tool || ""),
  filePath: String(r.filePath || ""),
  timestamp: String(r.timestamp || ""),
  sessionId: String(r.sessionId || ""),
  projectPath: String(r.projectPath || ""),
}));
`;
  return runQueryScript<ObeliskFileTrailHit[]>(cfg, "file_trails", script);
}

/**
 * 跨 Agent 报错账本（Failure Ledger）：
 * 支持按关键词/来源过滤历史 is_error=1 的工具失败记录，并附带紧邻后续回复线索（当时如何修复）。
 */
export async function queryObeliskFailures(
  cfg: MemoryConfig,
  opts: { query?: string; source?: string; limit?: number } = {},
): Promise<ObeliskRunResult<ObeliskFailureHit[]>> {
  const limit = Math.min(Math.max(1, opts.limit ?? 8), 20);
  const query = (opts.query || "").trim().toLowerCase();
  const source = opts.source?.trim() || "";

  const script = `
const params = ${JSON.stringify({ query, source, limit })};
if (!params.query) {
  const failOpts = { limit: params.limit };
  if (params.source) failOpts.source = params.source;
  const rows = failures(failOpts);
  const list = Array.isArray(rows) ? rows : [];
  return list.slice(0, params.limit).map(item => {
    const tr = item.toolResult || item.result || {};
    const tc = item.toolCall || {};
    const ses = item.session || {};
    const nexts = Array.isArray(item.nextMessages) ? item.nextMessages : [];
    const nextText = nexts
      .map(m => String(m.text || "").trim())
      .find(t => t.length > 0) || "";
    return {
      source: String(ses.source || item.source || "unknown"),
      tool: String(tc.name || item.tool_name || ""),
      filePath: String(tr.file_path || tc.file_path || ""),
      timestamp: String(item.timestamp || ses.ended_at || ses.started_at || ""),
      sessionId: String(ses.id || tr.session_id || ""),
      projectPath: String(ses.project_path || ""),
      excerpt: String(tr.content || item.error || "").replace(/\\s+/g, " ").trim().slice(0, 260),
      nextHint: nextText.replace(/\\s+/g, " ").trim().slice(0, 160),
    };
  });
}
const where = [
  "tr.is_error = 1",
  "(LOWER(COALESCE(tr.content, '')) LIKE ? OR LOWER(COALESCE(tr.file_path, '')) LIKE ? OR LOWER(COALESCE(tc.name, '')) LIKE ?)",
];
const pat = "%" + params.query + "%";
const bind = [pat, pat, pat];
if (params.source) {
  where.push("s.source = ?");
  bind.push(params.source);
}
bind.push(params.limit);
const rows = sql(
  "SELECT s.source, COALESCE(tc.name, '') AS tool, COALESCE(tr.file_path, tc.file_path, '') AS filePath, COALESCE(m.timestamp, s.ended_at, s.started_at, '') AS timestamp, s.id AS sessionId, COALESCE(s.project_path, m.cwd, '') AS projectPath, COALESCE(tr.content, '') AS content " +
  "FROM tool_results tr " +
  "JOIN sessions s ON tr.session_id = s.id " +
  "LEFT JOIN tool_calls tc ON tr.tool_use_id = tc.id " +
  "LEFT JOIN messages m ON tr.message_uuid = m.uuid " +
  "WHERE " + where.join(" AND ") + " " +
  "ORDER BY timestamp DESC LIMIT ?",
  ...bind
);
return rows.map(r => ({
  source: String(r.source || "unknown"),
  tool: String(r.tool || ""),
  filePath: String(r.filePath || ""),
  timestamp: String(r.timestamp || ""),
  sessionId: String(r.sessionId || ""),
  projectPath: String(r.projectPath || ""),
  excerpt: String(r.content || "").replace(/\\s+/g, " ").trim().slice(0, 260),
  nextHint: "",
}));
`;
  return runQueryScript<ObeliskFailureHit[]>(cfg, "failures", script);
}

// ── 人类/模型可读格式化 ───────────────────────────────────────

export function formatOverviewText(data: ObeliskOverviewData): string {
  const mb = (data.dbBytes / (1024 * 1024)).toFixed(1);
  const srcLines = data.sources
    .map((s) => `  - ${s.source}: ${s.sessions} 会话 / ${s.messages} 消息`)
    .join("\n");
  const projLines = data.recentProjects
    .map((p) => `  - ${p.project_path ?? "(未知)"}（${p.session_count} 会话，最近 ${(p.last_session_at ?? "").slice(0, 16).replace("T", " ")}）`)
    .join("\n");
  return [
    LEDGER_DISCLAIMER,
    "",
    `库路径: ${data.dbPath}（${mb} MB）`,
    `总计: ${data.totalSessions} 会话 / ${data.totalMessages} 消息 / ${data.totalToolCalls} 工具调用 / ${data.totalFailures} 报错记录`,
    "按来源分布:",
    srcLines || "  （空）",
    "近期活跃项目:",
    projLines || "  （空）",
  ].join("\n");
}

export function formatSearchText(query: string, hits: ObeliskSearchHit[]): string {
  if (hits.length === 0) return `${LEDGER_DISCLAIMER}\n\n未找到与「${query}」匹配的跨 Agent 历史记录。`;
  const lines = hits.map((h, i) => {
    const ts = h.timestamp.slice(0, 16).replace("T", " ") || "?";
    return `${i + 1}. [${h.source} | ${ts} | ${h.role}] ${h.projectPath}\n   session: ${h.sessionId}\n   ${h.snippet}`;
  });
  return `${LEDGER_DISCLAIMER}\n\n命中 ${hits.length} 条（query="${query}"）：\n${lines.join("\n")}`;
}

export function formatFileTrailsText(filePath: string, hits: ObeliskFileTrailHit[]): string {
  if (hits.length === 0) return `${LEDGER_DISCLAIMER}\n\n未找到匹配路径「${filePath}」的文件轨迹。`;
  const lines = hits.map((h, i) => {
    const ts = h.timestamp.slice(0, 16).replace("T", " ") || "?";
    return `${i + 1}. [${h.source} | ${ts} | ${h.tool}] ${h.filePath}\n   session: ${h.sessionId}`;
  });
  return `${LEDGER_DISCLAIMER}\n\n文件轨迹 ${hits.length} 条（path~="${filePath}"）：\n${lines.join("\n")}`;
}

export function formatFailuresText(query: string | undefined, hits: ObeliskFailureHit[]): string {
  if (hits.length === 0) return `${LEDGER_DISCLAIMER}\n\n未找到匹配的历史报错记录${query ? `（filter="${query}"）` : ""}。`;
  const lines = hits.map((h, i) => {
    const ts = h.timestamp.slice(0, 16).replace("T", " ") || "?";
    const filePart = h.filePath ? ` file=${h.filePath}` : "";
    const nextPart = h.nextHint ? `\n   后续线索: ${h.nextHint}` : "";
    return `${i + 1}. [${h.source} | ${ts} | ${h.tool || "tool"}]${filePart}\n   session: ${h.sessionId}\n   报错: ${h.excerpt}${nextPart}`;
  });
  return `${LEDGER_DISCLAIMER}\n\n历史报错 ${hits.length} 条${query ? `（filter="${query}"）` : ""}：\n${lines.join("\n")}`;
}

export function formatObeliskStatusLine(cfg: MemoryConfig): string {
  if (!cfg.obelisk.enabled) return "obelisk ledger: disabled — OBELISK_DISABLED=1 或配置禁用";
  if (!isObeliskInstalled(cfg)) {
    return `obelisk ledger: not-installed — 未找到 ${cfg.obelisk.cli}（可安装 @obelisk-apps/cli 到 .runtime/obelisk-cli）`;
  }
  const db = fileStat(obeliskDbPath(cfg));
  if (!db.exists) {
    return `obelisk ledger: unindexed — CLI 已就绪，尚未建库（运行 /ledger build 或 node .pi-agent-joye/scripts/ledger-cli.ts build）`;
  }
  const mb = (db.bytes / (1024 * 1024)).toFixed(1);
  return `obelisk ledger: ok — SQLite ${mb} MB（${dirname(obeliskDbPath(cfg))}，只读按需下钻）`;
}
