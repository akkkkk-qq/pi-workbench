import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hasClassifiedMemory, validateMemoryContent, withMemoryWriteLock } from "./core-memory.ts";
import { MEMORY_TYPES, memoryDigest, serializeMemory, type MemoryRecord, type MemoryType } from "./classified-memory.ts";

export const SOURCES = ["memory.md", "user.md"] as const;
type Source = typeof SOURCES[number];
const PLAN_VERSION = 1;

export function readLegacy(dir: string, name: Source): string | null {
  const path = join(dir, name);
  try {
    if (!lstatSync(path).isFile()) throw new Error(`${name} 必须是本地常规文件`);
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export function splitLegacy(text: string): string[] {
  const entries: string[] = [];
  let section: string[] = [];
  let fence: string | undefined;
  const flush = () => {
    // 剔除段落首尾独立的占位 HTML 注释（保留 <!-- memory-fact: ... --> 声明）；整段仅含占位注释则跳过。
    const raw = section.join("\n").trim();
    const cleaned = raw
      .replace(/^(?:<!--(?!\s*memory-fact:)[\s\S]*?-->\s*)+/g, "")
      .replace(/(?:\s*<!--(?!\s*memory-fact:)[\s\S]*?-->)+$/g, "")
      .trim();
    if (cleaned) entries.push(cleaned);
    section = [];
  };
  const markdown = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  for (const line of markdown.replace(/\r\n/g, "\n").split("\n")) {
    const marker = /^\s{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      section.push(line);
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = undefined;
      continue;
    }
    if (marker) fence = marker[1];
    if (/^ {0,3}#\s+/.test(line) && !section.length && !entries.length) continue;
    if (line.trim() === "§" || /^ {0,3}##\s+/.test(line)) flush();
    if (line.trim() !== "§") section.push(line);
  }
  flush();
  return entries;
}

function extractLegacyTitle(body: string, index: number): string {
  const firstLine = body.split("\n")[0].trim();
  if (/^#{1,6}\s+/.test(firstLine)) {
    return firstLine.replace(/^#{1,6}\s+/, "").trim().slice(0, 120) || `原文第 ${index + 1} 段`;
  }
  // 无标题的 § 分隔段落优先按首个全角冒号或句号提取主题短语，避免把 120 字正文截在半截单词上。
  const clause = /^([^：。\n]{4,76})[：。]/.exec(firstLine)?.[1]?.trim();
  if (clause) return clause;
  return firstLine.slice(0, 80).trim() || `原文第 ${index + 1} 段`;
}

function classification(name: Source, title: string, body: string): MemoryType {
  if (name === "user.md") return "user";
  if (/^(好习惯|协作约定|纠偏)(?:[：:（(\s]|$)/.test(title)) return "feedback";
  if (/^(?:未完成事项|待办|提醒)(?:[：:（(\s]|$)/.test(title)) return "reference";
  if (
    /^(教训|踩坑|避坑)(?:[：:（(\s]|$)/.test(title) ||
    /(?:陷阱|踩坑|避坑|沙箱限制)/.test(title) ||
    /(?:reconcile 报「|UnauthorizedAccessException|严禁夹带)/.test(body)
  ) {
    return "traps";
  }
  return "reference";
}

function buildPlan(dir: string) {
  if (hasClassifiedMemory(dir)) throw new Error("分类记忆目录已存在；迁移只允许发布一次");
  const sources = SOURCES.map(name => ({ name, content: readLegacy(dir, name) }));
  const fingerprints = sources.map(({ name, content }) => ({ name, sha256: content === null ? null : memoryDigest(content) }));
  if (sources.every(source => source.content === null)) throw new Error("未找到可迁移的 memory.md 或 user.md");
  const entries = sources.flatMap(({ name, content }) => splitLegacy(content ?? "").map((body, index) => {
    const title = extractLegacyTitle(body, index);
    const type = classification(name, title, body);
    let reason: string | null = /^(未完成事项|待办|提醒)(?:[：:（(\s]|$)/.test(title) ? "临时事项，需核验有效期" : null;
    try { validateMemoryContent(body); }
    catch { reason = "内容需要人工核验"; }
    const id = `legacy-${name === "user.md" ? "user" : "memory"}-${index + 1}`;
    return {
      id, type, title: reason === "内容需要人工核验" ? `待核验原文第 ${index + 1} 段` : title,
      content: body, source: name, reason,
    };
  }));
  const planId = memoryDigest(JSON.stringify({
    version: PLAN_VERSION, sources: fingerprints,
    entries: entries.map(({ content, ...entry }) => ({ ...entry, sha256: memoryDigest(content) })),
  }));
  return { planId, sources: fingerprints, entries };
}

export function previewMemoryMigration(dir: string) {
  const plan = buildPlan(dir);
  return {
    plan_id: plan.planId,
    sources: plan.sources,
    entries: plan.entries.map(({ content, ...entry }) => ({ ...entry, chars: content.length })),
  };
}

export function applyMemoryMigration(dir: string, planId: string, now = new Date()) {
  // 锁定旧版两处写入口后重算指纹。目录改名是唯一启用点，旧原文始终保留。
  return withMemoryWriteLock(join(dir, "memory.md.lock"), () => withMemoryWriteLock(join(dir, "user.md.lock"), () => {
    const plan = buildPlan(dir);
    if (planId !== plan.planId) throw new Error("原文已变化或迁移确认码无效；请重新预览");
    const stage = mkdtempSync(join(dir, ".memories-stage-"));
    try {
      for (const type of MEMORY_TYPES) mkdirSync(join(stage, type));
      for (const entry of plan.entries) {
        const record: MemoryRecord = {
          id: entry.id, type: entry.type, title: entry.title, content: entry.content,
          revision: randomUUID(), scope: null, updated_at: now.toISOString(), expires_at: null,
          verified_by: "legacy", status: entry.reason ? "needs_review" : "active",
        };
        writeFileSync(join(stage, entry.type, `${entry.id}.md`), serializeMemory(record), "utf8");
      }
      writeFileSync(join(stage, "index.json"), JSON.stringify({ schema: 1, migration: planId, sources: plan.sources }) + "\n", "utf8");
      renameSync(stage, join(dir, "memories"));
    } finally { rmSync(stage, { recursive: true, force: true }); }
    return { plan_id: plan.planId, migrated: plan.entries.length, needs_review: plan.entries.filter(entry => entry.reason).length };
  }));
}
