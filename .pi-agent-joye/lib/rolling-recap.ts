// rolling-recap — L2 压缩后 6 段滚动接力（Post-Compaction Rolling Recap）。
//
// 设计目的：
// - 长对话触发压缩（context-budget 提前压缩、手动 /compact 或原生阈值压缩）后，
//   用固定 6 段结构（Goal / Decisions / State / Artifacts / Risks / Next）承接上下文，
//   避免自由摘要丢掉“已拍板决策”“文件锚点”“已知风险”。
// - 最新接力原子落盘到 PI_DIR/recaps/rolling-latest.json，供 L1 Lane B 补充召回与排障读取；
//   同时追加一行精简索引到 PI_DIR/recaps/rolling-history.jsonl。
// - 信任边界：滚动接力只作近期上下文线索，绝不替代 SQLite 交付状态机或不可变收据。
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const ROLLING_RECAP_SECTIONS = [
  "goal",
  "decisions",
  "state",
  "artifacts",
  "risks",
  "next",
] as const;

export type RollingRecapSectionKey = typeof ROLLING_RECAP_SECTIONS[number];

export interface RollingRecapSections {
  goal: string;
  decisions: string;
  state: string;
  artifacts: string;
  risks: string;
  next: string;
}

export interface RollingRecapRecord {
  schema: 1;
  updatedAt: string;
  reason: string;
  sessionId: string | null;
  tokensBefore: number | null;
  summaryHash: string;
  structured: boolean;
  sectionsPresent: number;
  sections: RollingRecapSections;
  /** 非结构化摘要或兜底摘录（严格截断，便于排障且避免文件膨胀）。 */
  rawExcerpt: string;
}

const MAX_SECTION_CHARS = 800;
const MAX_RAW_EXCERPT_CHARS = 2400;
const MAX_FILE_BYTES = 64 * 1024;
/** 超过 7 天的旧接力不再作为本轮 Lane B 自动召回主题，避免跨周旧任务干扰当前对话。 */
const LANE_B_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * 传入 ctx.compact({ customInstructions }) 的 6 段接力压缩指令。
 * 保留原有 work-pi 交付与授权安全约束，同时强制输出 6 段结构化标题便于解析与接力。
 */
export const ROLLING_RECAP_COMPACT_INSTRUCTIONS = [
  "请严格按以下 6 段结构输出压缩接力摘要（无内容则写「无」，不要遗漏已确认决策、文件路径与风险）：",
  "## 01 Goal",
  "- 当前核心目标与对应 task/run（如无活跃任务则说明当前主题）",
  "## 02 Decisions",
  "- 已拍板的技术/业务决定、用户明确授权边界与已否决方案（不要反复推翻）",
  "## 03 State",
  "- 当前真实进展、待回复用户问题及原消息关联（严格区分历史失败与当前状态，不把已完成或已取消事项列为待执行）",
  "## 04 Artifacts",
  "- 关键文件、分支、配置与证据路径（保留可核对的具体路径）",
  "## 05 Risks",
  "- 已知风险、未解阻塞、待核验假设与环境限制",
  "## 06 Next",
  "- 紧接着要执行的下一步动作（简洁、可执行）",
].join("\n");

const SECTION_PATTERNS: Array<{ key: RollingRecapSectionKey; re: RegExp }> = [
  { key: "goal", re: /^(?:#{1,6}\s*|\*{2}\s*)?(?:0?1[\s.):：_-]*)?(?:goal|目标)(?:\s*[/／(（].*?[)）])?(?:\*{2})?[\s:：-]*(.*)$/i },
  { key: "decisions", re: /^(?:#{1,6}\s*|\*{2}\s*)?(?:0?2[\s.):：_-]*)?(?:decisions?|决策|已拍板(?:决定|决策)?)(?:\s*[/／(（].*?[)）])?(?:\*{2})?[\s:：-]*(.*)$/i },
  { key: "state", re: /^(?:#{1,6}\s*|\*{2}\s*)?(?:0?3[\s.):：_-]*)?(?:state|current\s*state|现状|当前状态|进展)(?:\s*[/／(（].*?[)）])?(?:\*{2})?[\s:：-]*(.*)$/i },
  { key: "artifacts", re: /^(?:#{1,6}\s*|\*{2}\s*)?(?:0?4[\s.):：_-]*)?(?:artifacts?|产物|文件与产物|关键产物)(?:\s*[/／(（].*?[)）])?(?:\*{2})?[\s:：-]*(.*)$/i },
  { key: "risks", re: /^(?:#{1,6}\s*|\*{2}\s*)?(?:0?5[\s.):：_-]*)?(?:risks?|风险|阻塞与风险|未知与风险)(?:\s*[/／(（].*?[)）])?(?:\*{2})?[\s:：-]*(.*)$/i },
  { key: "next", re: /^(?:#{1,6}\s*|\*{2}\s*)?(?:0?6[\s.):：_-]*)?(?:next|next\s*steps?|下一步|后续动作)(?:\s*[/／(（].*?[)）])?(?:\*{2})?[\s:：-]*(.*)$/i },
];

function trimBounded(text: string, max: number): string {
  const clean = text.replace(/\r\n/g, "\n").trim();
  if (clean.length <= max) return clean;
  return clean.slice(0, Math.max(0, max - 1)).trimEnd() + "…";
}

function normalizeSectionValue(lines: string[]): string {
  const joined = lines.join("\n").trim();
  if (!joined || /^[-*•]?\s*(?:无|none|n\/a|暂无)[。.]?$/i.test(joined)) return "";
  return trimBounded(joined, MAX_SECTION_CHARS);
}

/**
 * 解析压缩摘要中的 6 段结构。
 * 识别 Markdown 标题、编号行与加粗段头；若为非结构化自由摘要（如人工 /compact 未按模板输出），
 * 保留 rawExcerpt 且标记 structured=false，绝不伪造字段内容。
 */
export function parseRollingRecap(summary: string): {
  structured: boolean;
  sectionsPresent: number;
  sections: RollingRecapSections;
  rawExcerpt: string;
} {
  const normalized = (summary || "").replace(/\r\n/g, "\n").trim();
  const buckets: Record<RollingRecapSectionKey, string[]> = {
    goal: [],
    decisions: [],
    state: [],
    artifacts: [],
    risks: [],
    next: [],
  };
  let current: RollingRecapSectionKey | null = null;
  let matchedHeadings = 0;

  for (const rawLine of normalized.split("\n")) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      if (current && buckets[current].length > 0) buckets[current].push("");
      continue;
    }
    let matchedKey: RollingRecapSectionKey | null = null;
    let remainder = "";
    // 仅在看起来像段头（Markdown 标题、01..06 编号或加粗/冒号前缀）的行上匹配，避免正文误触。
    const looksLikeHeading =
      /^#{1,6}\s/.test(trimmed) ||
      /^0?[1-6][\s.):：_-]+/.test(trimmed) ||
      /^\*{2}[^*]+\*{2}/.test(trimmed) ||
      /^(?:goal|decisions?|state|artifacts?|risks?|next(?:\s*steps?)?|目标|决策|现状|产物|风险|下一步)\s*[:：]/i.test(trimmed);
    if (looksLikeHeading) {
      for (const { key, re } of SECTION_PATTERNS) {
        const m = re.exec(trimmed);
        if (m) {
          matchedKey = key;
          remainder = (m[1] ?? "").trim();
          break;
        }
      }
    }
    if (matchedKey) {
      current = matchedKey;
      matchedHeadings += 1;
      if (remainder) buckets[matchedKey].push(remainder);
      continue;
    }
    // 遇到未识别的同级标题时结束当前段，防止后续杂项污染上一个字段。
    if (/^#{1,3}\s/.test(trimmed)) {
      current = null;
      continue;
    }
    if (current) buckets[current].push(rawLine.trimEnd());
  }

  const sections: RollingRecapSections = {
    goal: normalizeSectionValue(buckets.goal),
    decisions: normalizeSectionValue(buckets.decisions),
    state: normalizeSectionValue(buckets.state),
    artifacts: normalizeSectionValue(buckets.artifacts),
    risks: normalizeSectionValue(buckets.risks),
    next: normalizeSectionValue(buckets.next),
  };

  const sectionsPresent = ROLLING_RECAP_SECTIONS.filter((k) => sections[k].length > 0).length;
  return {
    structured: matchedHeadings >= 2 && sectionsPresent >= 1,
    sectionsPresent,
    sections,
    rawExcerpt: trimBounded(normalized, MAX_RAW_EXCERPT_CHARS),
  };
}

export function rollingRecapLatestPath(dir: string): string {
  return join(dir, "recaps", "rolling-latest.json");
}

export function rollingRecapHistoryPath(dir: string): string {
  return join(dir, "recaps", "rolling-history.jsonl");
}

function ensureRecapsDir(dir: string): string {
  const recapsDir = join(dir, "recaps");
  mkdirSync(recapsDir, { recursive: true });
  if (!lstatSync(recapsDir).isDirectory()) {
    throw new Error("recaps 目录不能是符号链接或非目录");
  }
  return recapsDir;
}

/**
 * 原子保存最新 6 段滚动接力并追加历史索引行。
 * 同一 summaryHash 若与最新文件一致则幂等跳过，防止 onComplete 与 session_compact 重复写盘。
 */
export function saveRollingRecap(
  dir: string,
  input: {
    summary: string;
    reason?: string;
    sessionId?: string | null;
    tokensBefore?: number | null;
    now?: Date;
  },
): { saved: boolean; duplicate: boolean; record: RollingRecapRecord } {
  const summary = (input.summary || "").trim();
  if (!summary) {
    throw new Error("压缩摘要为空，未写入滚动接力");
  }
  ensureRecapsDir(dir);
  const summaryHash = createHash("sha256").update(summary).digest("hex").slice(0, 16);
  const existing = loadLatestRollingRecap(dir);
  if (existing && existing.summaryHash === summaryHash) {
    return { saved: false, duplicate: true, record: existing };
  }

  const parsed = parseRollingRecap(summary);
  const record: RollingRecapRecord = {
    schema: 1,
    updatedAt: (input.now ?? new Date()).toISOString(),
    reason: input.reason || "compact",
    sessionId: input.sessionId ?? null,
    tokensBefore: typeof input.tokensBefore === "number" && Number.isFinite(input.tokensBefore) ? input.tokensBefore : null,
    summaryHash,
    structured: parsed.structured,
    sectionsPresent: parsed.sectionsPresent,
    sections: parsed.sections,
    rawExcerpt: parsed.rawExcerpt,
  };

  const latestPath = rollingRecapLatestPath(dir);
  const tmpPath = `${latestPath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    writeFileSync(tmpPath, JSON.stringify(record, null, 2) + "\n", { encoding: "utf8", flag: "wx" });
    renameSync(tmpPath, latestPath);
  } finally {
    try { rmSync(tmpPath, { force: true }); } catch { /* already renamed */ }
  }

  // 追加精简历史行（best-effort，不保存过长原文，仅用于时间线核对）
  try {
    const historyEntry = {
      updatedAt: record.updatedAt,
      reason: record.reason,
      sessionId: record.sessionId,
      tokensBefore: record.tokensBefore,
      summaryHash: record.summaryHash,
      structured: record.structured,
      sectionsPresent: record.sectionsPresent,
      goal: trimBounded(record.sections.goal, 160),
      next: trimBounded(record.sections.next, 160),
    };
    appendFileSync(rollingRecapHistoryPath(dir), JSON.stringify(historyEntry) + "\n", "utf8");
  } catch {
    // 历史追加失败不影响最新快照生效
  }

  return { saved: true, duplicate: false, record };
}

/** 读取最新 6 段滚动接力；文件缺失或损坏返回 null，绝不抛异常阻断主流程。 */
export function loadLatestRollingRecap(dir: string): RollingRecapRecord | null {
  const path = rollingRecapLatestPath(dir);
  try {
    if (!existsSync(path)) return null;
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return null;
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<RollingRecapRecord>;
    if (!parsed || parsed.schema !== 1 || !parsed.sections || typeof parsed.updatedAt !== "string") {
      return null;
    }
    return {
      schema: 1,
      updatedAt: parsed.updatedAt,
      reason: typeof parsed.reason === "string" ? parsed.reason : "compact",
      sessionId: typeof parsed.sessionId === "string" ? parsed.sessionId : null,
      tokensBefore: typeof parsed.tokensBefore === "number" ? parsed.tokensBefore : null,
      summaryHash: typeof parsed.summaryHash === "string" ? parsed.summaryHash : "",
      structured: parsed.structured === true,
      sectionsPresent: typeof parsed.sectionsPresent === "number" ? parsed.sectionsPresent : 0,
      sections: {
        goal: typeof parsed.sections.goal === "string" ? parsed.sections.goal : "",
        decisions: typeof parsed.sections.decisions === "string" ? parsed.sections.decisions : "",
        state: typeof parsed.sections.state === "string" ? parsed.sections.state : "",
        artifacts: typeof parsed.sections.artifacts === "string" ? parsed.sections.artifacts : "",
        risks: typeof parsed.sections.risks === "string" ? parsed.sections.risks : "",
        next: typeof parsed.sections.next === "string" ? parsed.sections.next : "",
      },
      rawExcerpt: typeof parsed.rawExcerpt === "string" ? parsed.rawExcerpt : "",
    };
  } catch {
    return null;
  }
}

/**
 * 为 L1 Lane B 补充召回提取查询词：优先取 06 Next 首行，其次 01 Goal 首行。
 * 超过 7 天的过期压缩接力返回空串，避免过时话题污染当轮召回。
 */
export function extractRollingRecapQuery(recap: RollingRecapRecord | null, nowMs = Date.now()): string {
  if (!recap) return "";
  const updatedMs = Date.parse(recap.updatedAt);
  if (Number.isNaN(updatedMs) || nowMs - updatedMs > LANE_B_MAX_AGE_MS) return "";
  const cleanFirstLine = (text: string): string => {
    const line = text
      .split("\n")
      .map((l) => l.replace(/^\s*(?:[-*•+]|\d+\.)\s*/, "").trim())
      .find((l) => l.length > 0 && !/^(?:无|none|n\/a|暂无)[。.]?$/i.test(l));
    return line ? line.slice(0, 60) : "";
  };
  return cleanFirstLine(recap.sections.next) || cleanFirstLine(recap.sections.goal);
}
