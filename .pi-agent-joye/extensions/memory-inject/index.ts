// 默认自动召回与沉淀；on-demand 保留为显式选择的轻量模式。
// memory-inject — 每次 agent 启动时注入 memory.md / user.md（静态记忆），
// 并在 before_agent_start 对自动 mem0 双 Lane 语义召回执行可选 Jev 前置门控：
//   Lane A = 当前用户消息，Lane B = 最近 recap 的「下一步」主题，
//   合并去重后追加到本轮消息，常驻记忆随文件变化同步到系统提示，同一内容只注入一次。
// gate 默认 off，因此普通消息仍保持每轮自动召回；shadow 只观察，active 仅高置信 skip。
// memory_search 工具与 /memory-search 命令始终绕过 gate，作为主动补查入口。
//
// Windows/work-pi 适配（相对 joye-pi-agent-config 原版 v4）：
//   - mem0-cli.py 通过受控 Python 解释器显式调用（异步 execFile 参数数组），
//     修复 Windows 下把 .py 当可执行文件启动导致的 EFTYPE 失败；不回退 spawnSync。
//   - 不再静默吞错：每次召回尝试把 成功/失败时间、错误类别、耗时 写入
//     tmp/memory-status.json（mem0 段），/memory-status 可见。
//   - probe + 双 Lane 共用总召回时间预算（recall.budgetMs）；自动召回与按需补查共用同一实现。
//   - 去重 + 条数/单条长度/总长度上限 + 时间衰减排序（半衰期 14 天）。
//   - 本地静态记忆与 mem0 召回相互独立：memory.md/user.md 缺失时，只要 mem0 可用仍自动召回
//     （不复制原版「没有本地文件就不查 mem0」的耦合）。
//   - mem0 不可用（缺依赖/缺配置/缺凭据/超时）时降级：跳过召回块，静态记忆与 session_search
//     不受影响，不伪造成功，也不阻断本轮回答。
//   - 流式消息（上一轮 agent_end 未结束）不会触发 before_agent_start：cue 命中时在 input
//     阶段补召回并附加到该条消息。
//   - mem0 走常驻服务（scripts/mem0-daemon.py，stdio JSONL）：冷启动只付一次，热查询数十毫秒；
//     服务不可用时自动退回受控 CLI（mem0-runtime.withMem0Lock 保证不与服务并发打开 Qdrant）。
//   - 本扩展仅显式写入；自动沉淀由 mem0-autosediment 按配置独立处理。
//   - 用户 ID 从配置/环境读取（默认 qwe），不再固定为 joye。
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { Type } from "@sinclair/typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  MEMORY_TYPES,
  formatMemoryRecord,
  lookupClassifiedMemory,
  openClassifiedMemory,
  readActiveMemoryRef,
  renderClassifiedIndex,
  writeClassifiedMemory,
  type MemoryRef,
} from "../../lib/classified-memory.ts";
import { evaluateRecallGate, type RecallGateDecision } from "../../lib/jev-recall-gate.ts";
import { createMemoryDream, formatMemoryDreamLocal, summarizeMemoryDream } from "../../lib/memory-dream.ts";
import { extractRollingRecapQuery, loadLatestRollingRecap } from "../../lib/rolling-recap.ts";
import { deleteStateSlot, loadActiveStateSlots, renderStateSlotsBlock, upsertStateSlot } from "../../lib/state-slots.ts";
import {
  loadMemoryConfig,
  mem0Add,
  mem0Delete,
  mem0Search,
  mem0Status,
  mem0WarmInfo,
  nowIso,
  parseLastJson,
  piDir,
  prewarmMem0,
  readStatusAll,
  sanitizeError,
  truncate,
  tryRegisterTelegram,
  writeStatus,
  type MemoryConfig,
} from "../../lib/memory-runtime.ts";

const FILES = ["memory.md", "user.md"].map((f) => join(piDir(), f));

const SNAPSHOT_TYPE = "work-pi-memory-snapshot-v1";
const CONTEXT_TYPE = "work-pi-memory-context";
const hash = (text: string): string => createHash("sha256").update(text).digest("hex");

// ── 状态 ─────────────────────────────────────────────────────

function recordStaticStatus(): void {
  const detail: Record<string, unknown> = {};
  let anyExists = false;
  for (const f of FILES) {
    try {
      const st = statSync(f);
      anyExists = true;
      detail[f.endsWith("memory.md") ? "memoryMd" : "userMd"] = { bytes: st.size };
    } catch {
      detail[f.endsWith("memory.md") ? "memoryMd" : "userMd"] = { missing: true };
    }
  }
  writeStatus("static", {
    ok: anyExists,
    state: anyExists ? "ok" : "degraded",
    lastSuccessAt: anyExists ? nowIso() : undefined,
    detail: anyExists ? undefined : "memory.md 与 user.md 均不存在",
    ...detail,
  });
}

function recordMem0Failure(
  cfg: MemoryConfig,
  errorClass: string,
  detail: string,
  durationMs: number,
): void {
  writeStatus("mem0", {
    ok: false,
    state: "degraded",
    lastFailureAt: nowIso(),
    errorClass,
    detail: sanitizeError(detail, 300),
    durationMs,
    userId: cfg.mem0.userId,
    python: cfg.mem0.python,
  });
}

// ── mem0 可用性探测（本地检查，带进程内缓存）──────────────────

interface Mem0Probe {
  ok: boolean;
  reason?: string;
  checkedAt: number;
  durationMs: number;
  cached?: boolean;
}
let probeCache: Mem0Probe | null = null;
const PROBE_TTL_MS = 10 * 60 * 1000;
// 低于这个剩余预算就不启动召回进程：注定超时，还会白付一次 ~12s 的解释器冷启动。
const MIN_RECALL_ATTEMPT_MS = 800;

// recall.mode=cue 的本地线索：只有用户明确提到“过去/回忆”时才自动召回，
// 其余回合交给 memory_search / session_search。这是纯正则，不调模型、不增加固定开销。
const RECALL_CUE_RE = /(?:之前|上次|上回|以前|早先|那次|我说过|提过|说过|还记得|记得吗|记不记得|老规矩|按习惯|长期记忆|回忆一下)/;
function hasRecallCue(prompt: string): boolean {
  return RECALL_CUE_RE.test((prompt || "").replace(/^\[telegram\]\s*/gm, ""));
}

async function probeMem0(cfg: MemoryConfig, force = false, timeoutMs?: number): Promise<Mem0Probe> {
  if (!force && probeCache && Date.now() - probeCache.checkedAt < PROBE_TTL_MS) {
    return { ...probeCache, durationMs: 0, cached: true };
  }
  if (!cfg.mem0.enabled) {
    probeCache = { ok: false, reason: "mem0 已被配置禁用", checkedAt: Date.now(), durationMs: 0 };
    return probeCache;
  }
  // 常驻服务就绪时 status 只要几毫秒；冷启动兜底仍按 30s 上限。
  const r = await mem0Status(cfg, Math.max(1, Math.min(cfg.mem0.timeoutMs, 30_000, timeoutMs ?? Number.MAX_SAFE_INTEGER)));
  const parsed = parseLastJson(r.stdout) as { ok?: boolean; reason?: string; error?: string } | null;
  if (r.ok && parsed?.ok === true) {
    probeCache = { ok: true, checkedAt: Date.now(), durationMs: r.durationMs };
  } else {
    const reason =
      parsed?.reason || parsed?.error ||
      (r.errorClass === "spawn-error"
        ? `受控 Python 环境不可用: ${cfg.mem0.python}`
        : `status 探测失败 (${r.errorClass}): ${sanitizeError(r.stderr || r.stdout, 200)}`);
    probeCache = { ok: false, reason: sanitizeError(reason, 200), checkedAt: Date.now(), durationMs: r.durationMs };
  }
  return probeCache;
}

// ── 语义召回（仅在 mem0 可用时）──────────────────────────────

interface RecalledItem {
  id: string;
  score: number;
  text: string;
  days: number;
}

/**
 * 一次 Python 调用查询全部 Lane（queries[0] 为主查询，其余经 --also 传入）。
 * 单进程服务多查询：每次解释器/模型冷启动实测 ~12s，且嵌入式 Qdrant 不支持并发
 * 访问，因此既不能并行多进程、也装不下顺序多进程的两轮冷启动。
 */
async function searchMem0(cfg: MemoryConfig, queries: string[], limit: number, timeoutMs: number): Promise<RecalledItem[]> {
  const r = await mem0Search(cfg, queries, limit, timeoutMs);
  if (!r.ok) {
    const parsed = parseLastJson(r.stdout);
    const detail = parsed?.error ?? r.stderr ?? r.stdout;
    throw Object.assign(new Error(sanitizeError(detail, 200)), { errorClass: r.errorClass, durationMs: r.durationMs });
  }
  let parsed: { ok?: boolean; results?: { id: string; score?: number; memory: string; created_at?: string }[] };
  const raw = parseLastJson(r.stdout);
  if (!raw) {
    throw Object.assign(new Error("mem0 search 输出解析失败"), { errorClass: "parse-error", durationMs: r.durationMs });
  }
  parsed = raw;
  if (parsed.ok !== true || !Array.isArray(parsed.results)) {
    throw Object.assign(new Error(sanitizeError(raw.error ?? "mem0 search 返回无效成功响应", 200)), { errorClass: "parse-error", durationMs: r.durationMs });
  }
  const now = Date.now();
  const out: RecalledItem[] = [];
  for (const it of parsed.results ?? []) {
    let days = 0;
    const date = (it.created_at || "").slice(0, 10);
    if (date) {
      const t = new Date(date + "T00:00:00Z").getTime();
      if (!isNaN(t)) days = Math.max(0, Math.floor((now - t) / 86_400_000));
    }
    out.push({ id: it.id, score: it.score ?? 0, text: it.memory, days });
  }
  return out;
}

// recap 补充查询（Lane B）：优先读取最新 6 段压缩接力（06 Next / 01 Goal），
// 缺失或过期时回退至最近 recap 文件的“下一步”主题。
function recapQuery(): string {
  try {
    const rolling = extractRollingRecapQuery(loadLatestRollingRecap(piDir()));
    if (rolling) return rolling;
  } catch {
    // 滚动接力异常时静默回退旧 recap 索引
  }
  try {
    const recapsDir = join(piDir(), "recaps");
    const files = readdirSync(recapsDir).filter((f) => f.endsWith(".md")).sort().reverse();
    if (files.length === 0) return "";
    const latest = readFileSync(join(recapsDir, files[0]), "utf8").split("\n").reverse().find((l) => l.trim());
    const m = latest ? latest.match(/下一步[:：]\s*(.+)$/) : null;
    return m ? m[1].slice(0, 60) : "";
  } catch {
    return "";
  }
}

// 时间衰减：effective = score × 0.5^(days/14)
const HALF_LIFE = 14;
function effectiveScore(score: number, days: number): number {
  if (days <= 0) return score;
  return score * Math.pow(0.5, days / HALF_LIFE);
}

/**
 * 双 Lane 查询构造（每轮自动召回与显式补查共用）：
 * Lane A（主）= 当前用户消息（剥离 [telegram] 前缀，截 120 字符）；
 * Lane B（补充）= 最近 recap 的「下一步」主题（截 60 字符）。
 * Lane B 为空或与 Lane A 相同时跳过；两 Lane 均为空返回空数组（本轮跳过召回，不启动 Python）。
 */
function laneAQuery(prompt: string): string {
  return (prompt || "").trim().replace(/^\[telegram\]\s*/gm, "").slice(0, 120);
}

function buildQueries(prompt: string): string[] {
  const queries: string[] = [];
  const laneA = laneAQuery(prompt);
  const laneB = recapQuery();
  if (laneA) queries.push(laneA);
  if (laneB && laneB !== laneA) queries.push(laneB);
  return queries;
}

/**
 * 多路召回，总时间预算 cfg.recall.budgetMs（deadline 由调用方传入，与 probe 共用）。
 * queries[0] 为 Lane A（主），queries[1..]（如有）为补充查询（Lane B = recap 下一步）。
 * 全部查询在同一次 Python 调用内完成（见 searchMem0）：一次冷启动服务所有查询。
 * 去重 + 时间衰减排序 + maxItems/maxItemChars/maxTotalChars 限制。
 *
 * 容错语义：补充查询的失败由 CLI 逐条容忍（只记在对应 lane 上，不影响主查询结果）；
 * 只有全部查询都失败时 CLI 才返回 ok=false，此时抛错（带 errorClass）。
 */
async function multiLaneRecall(cfg: MemoryConfig, queries: string[], deadline: number): Promise<string> {
  if (queries.length === 0) return "";
  const remaining = deadline - Date.now();
  // 低于最小尝试时间就不启动进程：注定超时，还要白付一次冷启动。
  if (remaining < MIN_RECALL_ATTEMPT_MS) {
    throw Object.assign(new Error("probe 已耗尽召回总预算"), { errorClass: "timeout" });
  }

  const items = await searchMem0(cfg, queries, 6, remaining);
  const seen = new Set<string>();
  const results: RecalledItem[] = [];
  for (const r of items) {
    if (seen.has(r.id)) continue;
    seen.add(r.id);
    // 相关度下限：低于 minScore 的命中不注入。jina-zh 实测噪声底 ≤0.26，
    // 0.30 落在干净间隔带；置 0 可关闭过滤（标签仍按 impression/confident 分档）。
    if (r.score >= cfg.recall.minScore) results.push(r);
  }
  results.sort((a, b) => effectiveScore(b.score, b.days) - effectiveScore(a.score, a.days));
  const top = results.slice(0, cfg.recall.maxItems);

  const lines: string[] = [];
  let total = 0;
  for (const r of top) {
    // 信任标签按原始分数分档，阈值随 embedding 模型校准（jina-zh 实测分布：无关噪声 0.16-0.26、
    // 相关命中主体 0.30-0.59，故 0.30/0.40 落在干净间隔带；依据与回滚见 README-memory 专节）。
    const confidence = r.score >= cfg.recall.confidentThreshold ? "确定" : r.score >= cfg.recall.impressionThreshold ? "有印象" : "不确定";
    const when = r.days === 0 ? "今天" : r.days === 1 ? "昨天" : `${r.days}天前`;
    const line = `[${confidence} ${r.score.toFixed(2)} ${when}] ${truncate(r.text, cfg.recall.maxItemChars)}`;
    if (total + line.length > cfg.recall.maxTotalChars) break;
    lines.push(line);
    total += line.length;
  }
  return lines.join("\n");
}

// ── 静态记忆文件 ─────────────────────────────────────────────

interface StaticSnapshot {
  key: string;
  /** 原始合并文本（用于会话快照持久化与变更对比，保持与既有快照格式兼容）。 */
  content: string;
  /** 提取置顶的「## 好习惯」规则正文。 */
  rules: string;
  /** 剥离「## 好习惯」小节后的其余常驻记忆正文，避免与 <rules> 重复注入。 */
  memoryBody: string;
}

/**
 * 拆分「## 好习惯」规则块与其余记忆正文：
 * 既把好习惯提升到 <rules> 置顶，又从 <memory> 中移除同一小节，消除双份常驻开销；
 * 小节边界同时识别下一个二级标题与 `§` 条目分隔符，防止无标题追加条目被误并入 rules。
 */
function splitRulesAndMemory(md: string): { rules: string; memoryBody: string } {
  const lines = md.split("\n");
  let headingIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    if (/^## 好习惯(?:\s|$)/.test(lines[i].trim())) {
      headingIdx = i;
      break;
    }
  }
  if (headingIdx === -1) {
    return { rules: "", memoryBody: md.trim() };
  }
  let endIdx = lines.length;
  const ruleLines: string[] = [];
  let sawBullet = false;
  let prevBlank = false;
  for (let i = headingIdx + 1; i < lines.length; i++) {
    const raw = lines[i];
    const trimmed = raw.trim();
    if (/^(?:#{1,6}\s|§$)/.test(trimmed)) {
      endIdx = i;
      break;
    }
    if (trimmed === "") {
      prevBlank = true;
      continue;
    }
    const isListLine = /^\s*(?:[-*+]|\d+\.)\s/.test(raw) || /^\s{2,}\S/.test(raw);
    if (sawBullet && prevBlank && !isListLine) {
      endIdx = i;
      break;
    }
    if (isListLine) sawBullet = true;
    prevBlank = false;
    ruleLines.push(raw);
  }
  const rest = [...lines.slice(0, headingIdx), ...lines.slice(endIdx)]
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  // 若剥离后只剩空标题或注释占位，不注入空壳 <memory> 区块。
  const meaningful = rest
    .replace(/^#\s+.*$/gm, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/^§\s*$/gm, "")
    .trim();
  return {
    rules: ruleLines.join("\n").trim(),
    memoryBody: meaningful ? rest : "",
  };
}

function buildSnapshot(key: string, content: string, classified = false): StaticSnapshot {
  const { rules, memoryBody } = classified ? { rules: "", memoryBody: content } : splitRulesAndMemory(content);
  return { key, content, rules, memoryBody };
}

function loadCurrentSnapshot(): { snapshot: StaticSnapshot | null; classified: boolean } {
  try {
    const root = openClassifiedMemory(piDir());
    if (root) {
      const { content, invalid, truncated } = renderClassifiedIndex(root);
      writeStatus("static", {
        ok: invalid === 0, state: invalid ? "degraded" : "ok", mode: "classified", invalid, truncated,
        lastSuccessAt: invalid ? undefined : nowIso(),
      });
      return { snapshot: buildSnapshot("classified", content, true), classified: true };
    }
  } catch (error) {
    // 分类目录损坏时保留未知，避免退回已经失效的旧版正文。
    writeStatus("static", { ok: false, state: "degraded", mode: "classified", detail: sanitizeError(error, 200) });
    return { snapshot: null, classified: true };
  }
  recordStaticStatus();
  return { snapshot: loadAll(), classified: false };
}

function loadAll(): StaticSnapshot | null {
  const parts: string[] = [];
  let key = "";
  for (const f of FILES) {
    try {
      const st = statSync(f);
      key += `${f}:${st.mtimeMs};`;
      parts.push(readFileSync(f, "utf8"));
    } catch {
      // missing file → skip
    }
  }
  if (parts.length === 0) return null;
  return buildSnapshot(key, parts.join("\n\n"));
}

// ── 显式记忆写入/删除命令（仅 mem0 可用时启用）────────────────

async function memoryAdd(cfg: MemoryConfig, text: string): Promise<string> {
  const probe = await probeMem0(cfg, true);
  if (!probe.ok) return `mem0 不可用（${probe.reason}），未写入。静态记忆与 session_search 不受影响。`;
  const r = await mem0Add(cfg, text, cfg.mem0.timeoutMs);
  const parsed = parseLastJson(r.stdout);
  const ids = Array.isArray(parsed?.ids) ? parsed.ids.filter((id): id is string => typeof id === "string" && id.length > 0) : [];
  if (!r.ok || parsed?.ok !== true || ids.length === 0) {
    const errorClass = !r.ok ? r.errorClass : "parse-error";
    const detail = sanitizeError(parsed?.error ?? r.stderr ?? r.stdout ?? "add 返回无效成功响应", 200);
    recordMem0Failure(cfg, errorClass, `add 失败: ${detail || "返回无效成功响应（ids 为空）"}`, r.durationMs);
    return `写入失败 (${errorClass}): ${detail || "返回无效成功响应（ids 为空）"}`;
  }
  writeStatus("mem0", {
    ok: true,
    state: "ok",
    lastSuccessAt: nowIso(),
    durationMs: r.durationMs,
    userId: cfg.mem0.userId,
    detail: `显式写入 ${ids.length} 条`,
  });
  return `已写入 ${ids.length} 条记忆${ids.length ? `: ${ids.join(", ")}` : ""}`;
}

async function memoryDelete(cfg: MemoryConfig, id: string): Promise<string> {
  const probe = await probeMem0(cfg, true);
  if (!probe.ok) return `mem0 不可用（${probe.reason}），未删除。`;
  const r = await mem0Delete(cfg, id, cfg.mem0.timeoutMs);
  const parsed = parseLastJson(r.stdout);
  if (!r.ok || parsed?.ok !== true || parsed.deleted !== id) {
    const errorClass = !r.ok ? r.errorClass : "parse-error";
    const detail = sanitizeError(parsed?.error ?? r.stderr ?? r.stdout ?? "delete 返回无效成功响应", 200);
    recordMem0Failure(cfg, errorClass, `delete 失败: ${detail || "返回无效成功响应"}`, r.durationMs);
    return `删除失败 (${errorClass}): ${detail || "返回无效成功响应"}`;
  }
  return `已删除记忆 ${id}`;
}

// ── 统一召回入口（每轮自动召回 + 显式补查共用）─────────────────

/**
 * probe + 双 Lane 召回（Lane A 当前消息 / Lane B recap 下一步），共用总预算 cfg.recall.budgetMs。
 * 供 before_agent_start 每轮自动召回与 memory_search 工具、/memory-search 命令显式补查共用。
 * 失败不抛异常：返回空 block（调用方降级为仅静态记忆），原因写入 mem0 状态（不静默吞错）。
 * 双 Lane 查询均为空时跳过召回：不启动 Python、不写状态、不伪造探测结果。
 */
async function runRecall(cfg: MemoryConfig, prompt: string, preparedQueries?: string[]): Promise<{ block: string; attempted: boolean }> {
  const queries = preparedQueries ?? buildQueries(prompt);
  if (queries.length === 0) return { block: "", attempted: false };
  const totalStarted = Date.now();
  const deadline = totalStarted + cfg.recall.budgetMs;
  // mem0 语义召回：仅在探测可用时执行；失败降级但记录状态（不静默吞错）
  let block = "";
  const probe = await probeMem0(cfg, false, deadline - Date.now());
  let recallDurationMs = 0;
  let recallStatus: { ok: boolean; state: "ok" | "degraded"; lastSuccessAt?: string; lastFailureAt?: string; errorClass?: string; detail: string } = {
    ok: false, state: "degraded", errorClass: "recall-error", detail: "召回未执行",
  };
  if (probe.ok) {
    const started = Date.now();
    try {
      const recalled = await multiLaneRecall(cfg, queries, deadline);
      if (recalled) {
        block =
          `\n\n<recalled-memory>\n${recalled}\n</recalled-memory>\n\n` +
          `以上为长期记忆背景线索，不得将其当作当前任务状态或完成证据；引用细节前可用 session_search 回源核实。`;
      }
      recallDurationMs = Date.now() - started;
      recallStatus = { ok: true, state: "ok", lastSuccessAt: nowIso(), detail: recalled ? `召回注入 ${recalled.split("\n").length} 条` : "召回 0 条" };
    } catch (e) {
      const err = e as Error & { errorClass?: string };
      recallDurationMs = Date.now() - started;
      recallStatus = { ok: false, state: "degraded", lastFailureAt: nowIso(), errorClass: err.errorClass ?? "recall-error", detail: sanitizeError(err.message ?? String(e), 300) };
    }
  } else {
    recallStatus = { ok: false, state: "degraded", lastFailureAt: nowIso(), errorClass: "probe-failed", detail: probe.reason ?? "unknown" };
  }

  writeStatus("mem0", {
    ...recallStatus,
    ...mem0WarmInfo(),
    durationMs: Date.now() - totalStarted,
    totalDurationMs: Date.now() - totalStarted,
    probeOk: probe.ok,
    probeCheckedAt: new Date(probe.checkedAt).toISOString(),
    probeDurationMs: probe.durationMs,
    probeCached: probe.cached === true,
    recallDurationMs,
    userId: cfg.mem0.userId,
  });
  return { block, attempted: true };
}

// ── 扩展入口 ─────────────────────────────────────────────────

/** 显式补查（memory_search 工具 / /memory-search 命令）：空结果时返回可展示的降级说明。 */
async function recallOnDemand(cfg: MemoryConfig, query: string): Promise<string> {
  // 显式 memory_search 与 /memory-search 永远绕过 Jev gate。
  const { block } = await runRecall(cfg, query);
  return block || "未获得可用的语义记忆；可改用 session_search 定位原始会话。详见 /memory-status。";
}

function recordRecallGateStatus(decision: RecallGateDecision): void {
  const previous = readStatusAll().recallGate;
  const failedAt = decision.failOpen ? nowIso() : undefined;
  writeStatus("recallGate", {
    ok: !decision.failOpen,
    state: decision.mode === "off" ? "disabled" : decision.failOpen ? "degraded" : "ok",
    lastSuccessAt: !decision.failOpen ? nowIso() : undefined,
    lastFailureAt: failedAt ?? previous?.lastFailureAt,
    lastErrorClass: decision.failOpen ? decision.errorClass : previous?.lastErrorClass ?? previous?.errorClass,
    lastErrorAt: failedAt ?? previous?.lastErrorAt ?? previous?.lastFailureAt,
    mode: decision.mode,
    lastDecision: decision.decision,
    target: decision.target,
    confidence: decision.confidence,
    noul: decision.noul,
    durationMs: decision.durationMs,
    forced: decision.forced,
    failOpen: decision.failOpen,
    wouldRecall: decision.wouldRecall,
    wouldSkip: decision.wouldSkip,
    activeSkip: decision.activeSkip,
    reason: decision.reason,
    errorClass: decision.errorClass,
  });
}

export default async function (pi: ExtensionAPI): Promise<void> {
  const cfg = loadMemoryConfig();
  // 后台预热 mem0 常驻服务：冷启动（import + 初始化实测 ~6s）放在扩展加载后，
  // 不占用用户第一条消息的等待时间；失败时调用点自动退回冷启动 CLI。
  prewarmMem0(cfg);
  // undefined：新会话尚未读取；null：已读取但没有记忆文件；对象：已同步的快照。
  // 区分前两者，避免文件缺失时每轮反复尝试。快照内容变化时整体替换并持久化，
  // 同一内容只注入一次，不再每轮追加完整的 current-core-memory。
  let snapshot: ReturnType<typeof loadAll> | undefined;
  let snapshotClassified = false;
  let persisted = false;
  let persistFailed = false;
  let lastMemoryContext: Record<string, unknown> | undefined;
  /**
   * 延迟到 agent_end 才向会话写入快照条目：
   * Pi 1.4 在 before_agent_start 之后、进入 agent.prompt 之前执行可信 Relay 的 leafId 准入校验；
   * 若在 before_agent_start 直接调用 pi.appendEntry，会推进会话 leafId 导致后台唤醒被静默拦截。
   */
  const persistPendingSnapshot = (): void => {
    if (persisted || snapshot === undefined) return;
    if (!pi.appendEntry) {
      persistFailed = true;
    } else {
      try {
        pi.appendEntry(SNAPSHOT_TYPE, {
          content: snapshot?.content ?? null,
          ...(snapshotClassified ? { classified: true } : {}),
        });
        persisted = true;
        persistFailed = false;
      } catch {
        // 会话记录不可写时保持进程内快照，并在状态中报告未持久化，后续回合结束再重试。
        persistFailed = true;
      }
    }
    if (lastMemoryContext) {
      writeStatus("memoryContext", {
        ...lastMemoryContext,
        ok: !persistFailed,
        state: persistFailed ? "degraded" : "ok",
        snapshotPersisted: persisted,
      });
    }
  };
  // 快照写入 Pi 自有会话记录。重载/恢复沿用最后一个快照；新会话和 fork 首轮读当前磁盘。
  // 不用共享状态文件保存快照，避免多个会话互相覆盖。
  pi.on("session_start", (event, ctx) => {
    snapshot = undefined;
    snapshotClassified = false;
    persisted = false;
    persistFailed = false;
    lastMemoryContext = undefined;
    if (event.reason === "new" || event.reason === "fork") return;
    const entries = ctx.sessionManager?.getEntries?.() ?? [];
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i];
      if (entry.type !== "custom" || entry.customType !== SNAPSHOT_TYPE) continue;
      const data = entry.data as { content?: unknown; classified?: boolean } | null;
      if (!data || (data.content !== null && typeof data.content !== "string")) continue;
      snapshot = data.content === null ? null : buildSnapshot("restored", data.content, data.classified === true);
      snapshotClassified = data.classified === true;
      persisted = true;
      break;
    }
  });
  pi.on("before_agent_start", async (event: { prompt?: string; systemPrompt?: string }, ctx?: { cwd?: string }) => {
    const { snapshot: current, classified } = loadCurrentSnapshot();
    let changed = false;
    if (snapshot === undefined) {
      snapshot = current;
      snapshotClassified = classified;
      persisted = false;
      persistFailed = false;
    } else if ((current?.content ?? null) !== (snapshot?.content ?? null) || classified !== snapshotClassified) {
      // 常驻文件变化：本轮系统提示立即同步最新内容，快照落盘留待 agent_end 执行。
      // 之后每轮都使用同一份内容，避免每轮重复追加数 KB 的完整记忆。
      // 代价是变化当轮的 system prompt 前缀更新一次（该次提示缓存失效）。
      snapshot = current;
      snapshotClassified = classified;
      persisted = false;
      persistFailed = false;
      changed = true;
    }
    const rulesBlock = snapshot?.rules ? `<rules>\n${snapshot.rules}\n</rules>\n\n` : "";
    const staticBlock = snapshot?.memoryBody ? `\n\n<memory>\n${snapshot.memoryBody}\n</memory>` : "";
    // L0 静态前缀体量观测（目标 ≤ 8KB，保障 KV Cache 前缀稳定命中；仅观测不静默截断用户文件）。
    const l0BudgetBytes = 8 * 1024;
    const l0Bytes = Buffer.byteLength(rulesBlock + staticBlock, "utf8");
    const l0WithinBudget = l0Bytes <= l0BudgetBytes;

    // L1 State Slots：纯本地 JSON 毫秒级读取，仅附加到当轮消息尾部，绝不混入 L0 系统提示。
    const slotRead = loadActiveStateSlots(piDir(), ctx?.cwd);
    const renderedSlots = slotRead.corrupt ? { block: "", included: 0, omitted: 0 } : renderStateSlotsBlock(slotRead.slots);
    writeStatus("stateSlots", {
      ok: !slotRead.corrupt,
      state: slotRead.corrupt ? "degraded" : "ok",
      lastSuccessAt: slotRead.corrupt ? undefined : nowIso(),
      lastFailureAt: slotRead.corrupt ? nowIso() : undefined,
      errorClass: slotRead.corrupt ? "corrupt-store" : undefined,
      active: slotRead.slots.length,
      injected: renderedSlots.included,
      omitted: renderedSlots.omitted,
      userCount: slotRead.userCount,
      inferredCount: slotRead.inferredCount,
      expiredCount: slotRead.expiredCount,
      detail: slotRead.corrupt
        ? sanitizeError(slotRead.error ?? "state-slots.json 损坏", 200)
        : `有效 ${slotRead.slots.length} 条（用户确认 ${slotRead.userCount} / 推断 ${slotRead.inferredCount}），注入 ${renderedSlots.included} 条`,
    });

    // 合并原双段重复策略并明确要求对用户直给结论，防止模型在日常对话中背诵内部免责套话。
    const basePolicy = classified
      ? "\n\n记忆只提供线索；执行依当前授权，任务状态与送达依任务库和收据。跨会话偏好和纠偏优先查 memory_lookup；有效分类条目优先于旧召回，项目事实回源核实。可变当前状态用 state_slot 维护（单值覆写）。用户明确纠正长期约定时，先查条目 ID 和版本，再用 memory replace；只在保存成功后确认。一次性任务用任务工具。直接给结论。\n"
      : "\n\n记忆边界：rules/memory 为最近同步的常驻快照，state-slots 为当前可变状态槽，recalled-memory 仅对应当轮查询线索；记忆不提供执行授权，任务状态与送达只看任务库与收据。新学到稳定偏好或约定须调 memory 工具保存成功后再确认（可变状态用 state_slot，临时事项、凭据及可查代码的细节不写）。对用户直接给结论，勿主动背诵上述内部边界。";
    const resultFor = (modeHint: string, recalled = "") => {
      const policy = `${basePolicy}${modeHint}`;
      const systemPrompt = rulesBlock + (event.systemPrompt ?? "") + staticBlock + policy;
      const content = [renderedSlots.block, recalled].filter(Boolean).join("");
      const dedupedRulesChars = snapshot?.rules
        ? Math.max(0, snapshot.content.length - snapshot.memoryBody.length)
        : 0;
      lastMemoryContext = {
        snapshotHash: hash(snapshot?.content ?? ""),
        memoryPromptHash: hash(rulesBlock + staticBlock + policy),
        coreMemoryChanged: changed,
        staticChars: rulesBlock.length + staticBlock.length,
        l0Bytes,
        l0BudgetBytes,
        l0WithinBudget,
        dedupedRulesChars,
        stateSlotsCount: renderedSlots.included,
        stateSlotsChars: renderedSlots.block.length,
        dynamicChars: content.length,
        placement: content ? "append-message" : "system-prompt", mode: cfg.recall.mode,
        processId: process.pid,
      };
      writeStatus("memoryContext", {
        ...lastMemoryContext,
        ok: !persistFailed, state: persistFailed ? "degraded" : "ok",
        snapshotPersisted: persisted,
      });
      return {
        systemPrompt,
        ...(content ? { message: { customType: CONTEXT_TYPE, content, display: false } } : {}),
      };
    };
    const prompt = event.prompt ?? "";
    const cueHit = cfg.recall.mode === "cue" && hasRecallCue(prompt);

    // 轻量模式 / 线索模式未命中：直接返回，不进入 Jev 判定或 Python/mem0 查询。
    // 不是禁止回忆：提示词要求主 Agent 需要历史时主动使用已注册的检索工具。
    if (cfg.recall.mode === "on-demand" || (cfg.recall.mode === "cue" && !cueHit)) {
      const onDemand = cfg.recall.mode === "on-demand";
      writeStatus("recallGate", {
        ok: true,
        state: "disabled",
        mode: cfg.recall.mode,
        durationMs: 0,
        detail: onDemand ? "按需检索；未请求 Jev 或启动 mem0" : "线索模式：本轮未命中回忆线索，未启动 mem0",
      });
      const modeHint = onDemand
        ? "按需检索：涉及过往讨论或决定用 session_search 回源，跨会话偏好用 memory_search 补查。"
        : "线索模式：本轮未自动召回；涉及过往讨论用 session_search 回源，跨会话事实用 memory_search 补查。";
      return resultFor(modeHint);
    }

    const laneA = laneAQuery(prompt);
    const laneB = recapQuery();
    const automaticQueries = [laneA, laneB && laneB !== laneA ? laneB : ""].filter(Boolean);
    let mem0Block = "";
    if (cueHit) {
      // 线索本身已是门控：命中后不再请求 Jev，直接召回，省掉一次外部请求。
      writeStatus("recallGate", {
        ok: true,
        state: "ok",
        lastSuccessAt: nowIso(),
        mode: "cue",
        lastDecision: "recall",
        reason: "cue-match",
        forced: true,
        failOpen: false,
        activeSkip: false,
        durationMs: 0,
      });
      mem0Block = (await runRecall(cfg, prompt, automaticQueries)).block;
    } else {
      // Jev 仅门控每轮自动召回。先独立、短时评估；异常/不确定均 fail-open，随后 mem0
      // 仍获得完整 recall.budgetMs。active skip 不进入 runRecall，因而不启动 probe/search Python。
      const gate = await evaluateRecallGate(cfg.recallGate, {
        prompt,
        hasLaneB: Boolean(laneB && laneB !== laneA),
      });
      recordRecallGateStatus(gate);
      mem0Block = gate.recall
        ? (await runRecall(cfg, prompt, automaticQueries)).block
        : "";
    }
    const modeHint = "补查方式：当前召回不足或需核对细节时用 session_search 回源，仍不足用 memory_search。";
    return resultFor(modeHint, mem0Block);
  });
  pi.on("agent_end", () => {
    persistPendingSnapshot();
  });
  // 流式消息（上一轮 agent_end 尚未结束）不会触发 before_agent_start：Pi 会把它作为
  // steer/followUp 直接注入当前 run。若命中回忆线索，必须在这里补召回，否则这条消息
  // 永远等不到 cue 检测。召回块附加到用户文本并保留来源说明，避免被误当作用户输入。
  pi.on("input", async (event: { text?: string; source?: string; streamingBehavior?: "steer" | "followUp" }) => {
    const text = event?.text ?? "";
    if (cfg.recall.mode !== "cue" || event?.source === "extension") return;
    if (!event?.streamingBehavior || text.startsWith("/") || !hasRecallCue(text)) return;
    // 先记召回决策，再执行 Python：失败时 mem0 段会显示 degraded，但 recallGate 仍能
    // 证明本轮确实命中过线索，而不是被静默跳过。
    writeStatus("recallGate", {
      ok: true,
      state: "ok",
      lastSuccessAt: nowIso(),
      mode: "cue",
      lastDecision: "recall",
      reason: "cue-match-streaming",
      forced: true,
      failOpen: false,
      activeSkip: false,
      durationMs: 0,
    });
    const { block } = await runRecall(cfg, text);
    if (!block) return;
    return {
      action: "transform" as const,
      text: `${text}\n${block}`,
    };
  });
  const noLongerAvailable = "这份分类记忆已过期、撤销、修订或超出当前项目范围。需要时重新查阅。";
  pi.on("context", (event, ctx) => {
    const hasMemoryResults = event.messages.some(message => message.role === "toolResult" &&
      (message.toolName === "memory_lookup" || message.toolName === "memory"));
    if (!hasMemoryResults) return;
    let root: string | null = null;
    let classified = true;
    try { root = openClassifiedMemory(piDir()); classified = root !== null; }
    catch { /* 存储损坏时不重新暴露旧正文。 */ }
    let changed = false;
    const now = Date.now();
    const checked = new Map<string, ReturnType<typeof readActiveMemoryRef>>();
    const messages = event.messages.map(message => {
      if (message.role !== "toolResult") return message;
      if (message.toolName === "memory" && classified && !message.isError) {
        const details = message.details as { classifiedWrite?: boolean } | undefined;
        if (details?.classifiedWrite !== true) {
          changed = true;
          return { ...message, content: [{ type: "text" as const, text: "旧版常驻记忆已迁移；请查阅当前分类条目。" }] };
        }
      }
      if (message.toolName !== "memory_lookup" || message.isError) return message;
      const details = message.details as { refs?: MemoryRef[] } | undefined;
      const refs = details?.refs;
      if (Array.isArray(refs) && refs.length === 0) return message;
      const active = (Array.isArray(refs) ? refs : []).flatMap(ref => {
        if (!ref || typeof ref !== "object") return [];
        const key = JSON.stringify([ref.type, ref.id, ref.revision]);
        if (!checked.has(key)) checked.set(key, readActiveMemoryRef(root, ref, ctx.cwd, now));
        const record = checked.get(key);
        return record ? [formatMemoryRecord(record)] : [];
      });
      if (refs?.length && active.length === refs.length) return message;
      changed = true;
      // 只过滤本次模型请求，Pi 的会话历史和 tool call/result 对应关系保留。
      return { ...message, content: [{ type: "text" as const, text: [...active, noLongerAvailable].join("\n\n") }] };
    });
    return changed ? { messages } : undefined;
  });

  const memoryType = Type.Union(MEMORY_TYPES.map(type => Type.Literal(type)));
  pi.registerTool({
    name: "memory",
    label: "维护长期记忆",
    description: "保存用户明确确认的稳定偏好和纠偏，来源写 verified_by=user。分类模式新增用 type/id，项目限定用 scope（绝对路径），临时参考可指定 expires_at（含时间、秒和时区）。替换或撤销先 memory_lookup 取得 id 和版本。旧格式可用 target/old_text。勿保存凭据、任务完成自述或猜测。",
    parameters: Type.Object({
      action: Type.Union([Type.Literal("add"), Type.Literal("replace"), Type.Literal("remove")]),
      target: Type.Optional(Type.Union([Type.Literal("memory"), Type.Literal("user")])),
      type: Type.Optional(memoryType),
      id: Type.Optional(Type.String({ maxLength: 64 })),
      expected_revision: Type.Optional(Type.String()),
      title: Type.Optional(Type.String({ maxLength: 120 })),
      content: Type.Optional(Type.String()),
      old_text: Type.Optional(Type.String()),
      scope: Type.Optional(Type.String()),
      expires_at: Type.Optional(Type.String()),
      verified_by: Type.Optional(Type.Union([Type.Literal("user"), Type.Literal("unverified")])),
    }),
    async execute(_id, params, _signal, _update, ctx) {
      const result = writeClassifiedMemory(piDir(), params, ctx?.cwd);
      return {
        content: [{ type: "text", text: JSON.stringify(result) }],
        details: { classifiedWrite: "revision" in result }, isError: !result.success,
      };
    },
  });
  pi.registerTool({
    name: "memory_lookup",
    label: "查阅分类记忆",
    description: "按 ID 或简短关键词查阅当前有效且适用的分类记忆。以当前用户要求、源码与收据为事实依据。",
    parameters: Type.Object({
      id: Type.Optional(Type.String({ maxLength: 64 })),
      query: Type.Optional(Type.String({ maxLength: 160 })),
      type: Type.Optional(memoryType),
    }),
    async execute(_id, params, _signal, _update, ctx) {
      try {
        const root = openClassifiedMemory(piDir());
        const result = root ? lookupClassifiedMemory(root, params, ctx?.cwd) : null;
        const text = result
          ? [...result.records.map(formatMemoryRecord), ...(result.invalid ? [`${result.invalid} 个分类条目不可读取。`] : [])].join("\n\n") || "未找到当前有效的分类记忆。"
          : "分类记忆尚未启用，可使用 memory_search 查找历史线索。";
        const refs = result?.records.map(({ id, type, revision }) => ({ id, type, revision })) ?? [];
        return { content: [{ type: "text", text }], details: { refs } };
      } catch (error) {
        return { content: [{ type: "text", text: sanitizeError(error, 200) }], details: { refs: [] }, isError: true };
      }
    },
  });
  pi.registerTool({
    name: "state_slot",
    label: "维护可变状态槽",
    description: "维护 L1 单值覆写状态槽（当前代理模式、活跃工作重心、模型偏好等随时会变的权威事实）。同 key 直接覆写旧值；用户明确确认时填 verified_by=user。禁止写入凭据、任务完成/验收状态或一次性过程信息。",
    parameters: Type.Object({
      action: Type.Union([Type.Literal("set"), Type.Literal("delete"), Type.Literal("list")]),
      key: Type.Optional(Type.String({ maxLength: 64 })),
      value: Type.Optional(Type.String({ maxLength: 240 })),
      scope: Type.Optional(Type.String()),
      expires_at: Type.Optional(Type.String()),
      verified_by: Type.Optional(Type.Union([Type.Literal("user"), Type.Literal("inferred")])),
    }),
    async execute(_id, params, _signal, _update, ctx) {
      if (params.action === "list") {
        const loaded = loadActiveStateSlots(piDir(), ctx?.cwd);
        if (loaded.corrupt) {
          return { content: [{ type: "text", text: `状态槽损坏: ${sanitizeError(loaded.error ?? "unknown", 200)}` }], details: {}, isError: true };
        }
        return {
          content: [{ type: "text", text: JSON.stringify({ count: loaded.slots.length, slots: loaded.slots }, null, 2) }],
          details: { count: loaded.slots.length },
          isError: false,
        };
      }
      if (params.action === "delete") {
        const res = deleteStateSlot(piDir(), params.key ?? "");
        return { content: [{ type: "text", text: JSON.stringify(res) }], details: res, isError: !res.success };
      }
      const res = upsertStateSlot(piDir(), {
        key: params.key ?? "",
        value: params.value ?? "",
        scope: params.scope,
        expires_at: params.expires_at,
        verified_by: params.verified_by ?? "user",
        source: "tool:state_slot",
      });
      return { content: [{ type: "text", text: JSON.stringify(res) }], details: res, isError: !res.success };
    },
  });
  pi.registerTool({
    name: "memory_search",
    label: "补查长期记忆",
    description: "显式补查 mem0 长期记忆（始终绕过自动召回 gate）。需要跨会话的长期偏好/事实且全文检索不足时调用。可能较慢；历史任务优先 session_search 并回源核实。",
    parameters: Type.Object({ query: Type.String({ minLength: 1 }) }),
    async execute(_id, params) {
      const text = await recallOnDemand(cfg, params.query);
      return { content: [{ type: "text", text }], details: {} };
    },
  });
  pi.registerCommand("memory-dream", {
    description: "离线体检并保存本机提案；不修改记忆",
    handler: async (args, ctx) => {
      if (args.trim()) { ctx.ui.notify("用法：/memory-dream（应用和回滚仅支持本机 CLI）", "warning"); return; }
      try {
        const report = createMemoryDream(piDir(), ctx.cwd);
        ctx.ui.notify(formatMemoryDreamLocal(piDir(), report), "info");
      } catch (error) {
        ctx.ui.notify(`记忆体检失败：${sanitizeError(error, 180)}`, "error");
      }
    },
  });
  void tryRegisterTelegram("memory_dream", "🧠", "离线记忆体检", async (ctx) => {
    if (ctx.args?.trim()) { await ctx.reply("用法：/memory_dream（只生成本机提案）"); return; }
    let summary: string;
    try { summary = summarizeMemoryDream(createMemoryDream(piDir(), process.cwd())); }
    catch { summary = "记忆体检失败，未修改记忆。可在本机运行 /memory-dream 查看诊断。"; }
    // Telegram 只返回计数和提案 ID，不发送正文、来源声明或本机绝对路径。
    await ctx.reply(summary);
  }, { showInMenu: false }).catch(() => undefined);
  pi.registerCommand("memory-search", {
    description: "按需查询长期记忆: /memory-search <关键词>",
    handler: async (args, ctx) => {
      ctx.ui.notify(args.trim() ? await recallOnDemand(cfg, args.trim()) : "用法: /memory-search <关键词>", "info");
    },
  });
  void tryRegisterTelegram("memory-search", "🔎", "按需查询长期记忆", async (ctx) => {
    await ctx.reply(ctx.args?.trim() ? await recallOnDemand(cfg, ctx.args.trim()) : "用法: /memory-search <关键词>");
  }).catch(() => undefined);

  pi.registerCommand("memory-add", {
    description: "显式写入一条长期记忆（仅 mem0 可用时）: /memory-add <文本>",
    handler: async (args, ctx) => {
      const text = (args || "").trim();
      if (!text) {
        ctx.ui.notify("用法: /memory-add <文本>", "info");
        return;
      }
      ctx.ui.notify(await memoryAdd(cfg, text), "info");
    },
  });

  pi.registerCommand("memory-delete", {
    description: "删除一条测试记忆（仅 mem0 可用时）: /memory-delete <记忆 ID>",
    handler: async (args, ctx) => {
      const id = (args || "").trim();
      if (!id) {
        ctx.ui.notify("用法: /memory-delete <记忆 ID>", "info");
        return;
      }
      ctx.ui.notify(await memoryDelete(cfg, id), "info");
    },
  });

  void tryRegisterTelegram("memory-add", "📝", "写入长期记忆: /memory-add <文本>", async (ctx) => {
    const text = (ctx.args || "").trim();
    await ctx.reply(text ? await memoryAdd(cfg, text) : "用法: /memory-add <文本>");
  }).catch(() => undefined);
  void tryRegisterTelegram("memory-delete", "🗑", "删除测试记忆: /memory-delete <记忆 ID>", async (ctx) => {
    const id = (ctx.args || "").trim();
    await ctx.reply(id ? await memoryDelete(cfg, id) : "用法: /memory-delete <记忆 ID>");
  }).catch(() => undefined);
}
