import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { hasClassifiedMemory, memoryWriteError, updateCoreMemory, validateMemoryContent, withMemoryWriteLock, type CoreMemoryOperation } from "./core-memory.ts";

export const MEMORY_TYPES = ["user", "feedback", "traps", "reference"] as const;
export type MemoryType = typeof MEMORY_TYPES[number];
export type MemoryRef = { type: MemoryType; id: string; revision: string };
export type MemoryRecord = MemoryRef & {
  title: string;
  scope: string | null;
  updated_at: string;
  expires_at: string | null;
  verified_by: "user" | "legacy" | "unverified";
  status: "active" | "needs_review" | "revoked";
  content: string;
};
export type MemoryWrite = Omit<CoreMemoryOperation, "target"> & {
  target?: CoreMemoryOperation["target"];
  type?: MemoryType;
  id?: string;
  expected_revision?: string;
  title?: string;
  scope?: string;
  expires_at?: string;
  verified_by?: "user" | "unverified";
};

const PINNED_LIMIT = 2400;
const TRAP_CATALOG_LIMIT = 800;
const BODY_LIMIT = 4000;
const MAX_FILE_BYTES = 128 * 1024;
const META_FIELDS = new Set(["id", "type", "revision", "title", "scope", "updated_at", "expires_at", "verified_by", "status"]);
const idPattern = /^[a-z0-9][a-z0-9-]{0,63}$/;
const reservedName = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;
const validId = (id: unknown): id is string => typeof id === "string" && idPattern.test(id) && !reservedName.test(id);
const validType = (type: unknown): type is MemoryType => MEMORY_TYPES.some(value => value === type);
const errorCode = (error: unknown) => (error as NodeJS.ErrnoException).code;
const cleanText = (content: string) => content.replace(/\r\n/g, "\n").trim();

export function memoryDigest(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

function timestamp(value: string): number {
  const match = /^(\d{4}-\d\d-\d\d)T(\d\d:\d\d:\d\d)(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.exec(value);
  if (!match) throw new Error("日期必须为带时区的 ISO 8601 时间（含秒）");
  const calendar = new Date(`${match[1]}T${match[2]}Z`);
  const at = Date.parse(value);
  if (Number.isNaN(at) || Number.isNaN(calendar.getTime()) || calendar.toISOString().slice(0, 19) !== `${match[1]}T${match[2]}`) {
    throw new Error("日期无效");
  }
  return at;
}

function assertDirectory(path: string): void {
  // 拒绝符号链接和 Windows 目录联接，避免记忆目录指向其它项目或私有文件。
  if (!lstatSync(path).isDirectory()) throw new Error("分类记忆目录必须是实际目录");
}

function readLocalFile(path: string): string {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size > MAX_FILE_BYTES) throw new Error("分类记忆文件类型或大小无效");
  return readFileSync(path, "utf8");
}

export function openClassifiedMemory(dir: string): string | null {
  if (!hasClassifiedMemory(dir)) return null;
  const root = join(dir, "memories");
  assertDirectory(root);
  const manifest = JSON.parse(readLocalFile(join(root, "index.json")));
  if (manifest?.schema !== 1) throw new Error("分类记忆索引版本无效");
  return root;
}

export function serializeMemory(record: MemoryRecord): string {
  const { content, ...fields } = record;
  const metadata = Object.entries(fields).map(([key, value]) => `${key}: ${JSON.stringify(value)}`).join("\n");
  return `---\n${metadata}\n---\n${content}\n`;
}

function readRecord(root: string, type: MemoryType, id: string): MemoryRecord {
  const source = readMemorySource(root, { type, id });
  const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(source.replace(/\r\n/g, "\n"));
  if (!match) throw new Error("分类记忆缺少 Frontmatter");
  // 只接受固定字段及 JSON 标量写法，避免 YAML 的隐式日期和类型转换。
  const fields = new Map<string, unknown>();
  for (const line of match[1].split("\n")) {
    const field = /^([a-z_]+): (.+)$/.exec(line);
    if (!field || !META_FIELDS.has(field[1]) || fields.has(field[1])) throw new Error("分类记忆元数据无效");
    const value: unknown = JSON.parse(field[2]);
    if (typeof value !== "string" && value !== null) throw new Error("分类记忆元数据必须是字符串或 null");
    fields.set(field[1], value);
  }
  const record = { ...Object.fromEntries(fields), content: cleanText(match[2]) } as unknown as MemoryRecord;
  if (record.id !== id || record.type !== type || typeof record.title !== "string" || !record.title.trim() || /[\r\n]/.test(record.title) ||
      typeof record.revision !== "string" || !record.revision || typeof record.updated_at !== "string" ||
      !(record.scope === null || (typeof record.scope === "string" && isAbsolute(record.scope))) ||
      !(record.expires_at === null || typeof record.expires_at === "string") ||
      !["active", "needs_review", "revoked"].includes(record.status) || !["user", "legacy", "unverified"].includes(record.verified_by)) {
    throw new Error("分类记忆元数据无效");
  }
  timestamp(record.updated_at);
  if (record.expires_at !== null) timestamp(record.expires_at);
  if (record.status === "active") {
    validateMemoryContent(record.title);
    validateMemoryContent(record.content);
  }
  // 文档被手工修改时也让旧回执失效，不能只依赖可编辑的 revision 字段。
  return { ...record, revision: memoryDigest(source) };
}

function inScope(scope: string | null, cwd?: string): boolean {
  if (scope === null) return true;
  if (!cwd || !isAbsolute(cwd)) return false;
  const inside = relative(scope, cwd);
  return inside !== ".." && !inside.startsWith(`..${sep}`) && !isAbsolute(inside);
}

function isActive(record: MemoryRecord, now: number, cwd?: string): boolean {
  return record.status === "active" && (record.expires_at === null || Date.parse(record.expires_at) > now) && inScope(record.scope, cwd);
}

function listRecords(root: string, types: readonly MemoryType[], strict = false) {
  const records: MemoryRecord[] = [];
  let invalid = 0;
  for (const type of types) {
    const dir = join(root, type);
    try {
      assertDirectory(dir);
      for (const file of readdirSync(dir).sort()) {
        if (!/\.md$/i.test(file)) continue;
        const id = file.slice(0, -3);
        try {
          if (!file.endsWith(".md") || !validId(id)) throw new Error("条目文件名无效");
          records.push(readRecord(root, type, id));
        } catch (error) {
          if (strict) throw new Error(`无法校验分类记忆 ${type}/${file}`, { cause: error });
          invalid++;
        }
      }
    } catch (error) {
      if (strict) throw error;
      invalid++;
    }
  }
  return { records, invalid };
}

/** 供本机体检使用；包含已到期、撤销及待核验记录，不作为在线召回入口。 */
export function inspectClassifiedRecords(root: string) {
  return listRecords(root, MEMORY_TYPES);
}

function memoryPath(root: string, ref: Pick<MemoryRef, "type" | "id">): string {
  if (!validType(ref.type) || !validId(ref.id)) throw new Error("分类条目身份无效");
  const dir = join(root, ref.type);
  assertDirectory(dir);
  return join(dir, `${ref.id}.md`);
}

export function readMemorySource(root: string, ref: Pick<MemoryRef, "type" | "id">): string {
  return readLocalFile(memoryPath(root, ref));
}

function publishMemorySource(path: string, source: string): void {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, source, { encoding: "utf8", flag: "wx", flush: true });
    renameSync(temporary, path);
  } finally { rmSync(temporary, { force: true }); }
}

/** 调用者须持有 .write.lock；替换前再次检查当前字节，避免覆盖人工改动。 */
export function replaceMemorySource(root: string, ref: MemoryRef, source: string): void {
  const path = memoryPath(root, ref);
  if (memoryDigest(readLocalFile(path)) !== ref.revision) throw new Error("条目版本已变化；未修改记忆");
  publishMemorySource(path, source);
}

export function renderClassifiedIndex(root: string): { content: string; invalid: number; truncated: number } {
  const { records, invalid } = listRecords(root, MEMORY_TYPES);
  const now = Date.now();
  const refCount = records.filter(record => record.type === "reference" && record.status === "active" &&
    (record.expires_at === null || Date.parse(record.expires_at) > now)).length;
  const intro = `分类记忆：user（用户偏好）、feedback（协作纠偏）、traps（踩坑索引）、reference（参考卡 ${refCount} 条）。查阅详情用 memory_lookup。`;
  const pinned = records.filter(record =>
    (record.type === "user" || record.type === "feedback") &&
    record.expires_at === null &&
    record.verified_by !== "unverified" &&
    isActive(record, now),
  );
  pinned.sort((a, b) => Number(b.verified_by === "user") - Number(a.verified_by === "user") || a.id.localeCompare(b.id));
  let content = intro;
  let truncated = 0;
  for (const record of pinned) {
    const line = `\n\n[${record.type}/${record.id}] ${record.content}`;
    if (content.length + line.length <= PINNED_LIMIT) content += line;
    else truncated++;
  }
  // 附带全局无期限 traps 的单行标题指针，使模型在操作前能感知已知环境陷阱并按 ID 查阅正文，同时不暴露冗长细节。
  const traps = records
    .filter(record => record.type === "traps" && record.expires_at === null && isActive(record, now))
    .sort((a, b) => a.id.localeCompare(b.id));
  if (traps.length > 0) {
    const header = "\n\n踩坑目录（触及以下领域前用 memory_lookup 按 ID 查阅）：";
    let catalog = "";
    for (const trap of traps) {
      const item = `\n- [traps/${trap.id}] ${trap.title}`;
      if (header.length + catalog.length + item.length <= TRAP_CATALOG_LIMIT) catalog += item;
      else truncated++;
    }
    if (catalog) content += header + catalog;
  }
  return { content, invalid, truncated };
}

const normalized = (text: string) => text.normalize("NFKC").toLowerCase().trim();
function searchScore(text: string, query: string): number {
  if (text.includes(query)) return 100 + query.length;
  const words = query.match(/[\p{Script=Han}]+|[a-z0-9_./-]+/gu) ?? [];
  let score = 0;
  for (const word of new Set(words)) {
    if (word.length < 2) continue;
    if (text.includes(word)) { score += word.length * 3; continue; }
    if (!/^\p{Script=Han}/u.test(word)) continue;
    const chars = [...word];
    const hits = chars.slice(1).filter((char, i) => text.includes(chars[i] + char)).length;
    if (hits >= 2) score += hits;
  }
  return score;
}

export function lookupClassifiedMemory(root: string, request: { id?: string; query?: string; type?: MemoryType }, cwd?: string, now = Date.now()) {
  const query = normalized(request.query ?? "");
  if ((!request.id && !query) || (request.id && !validId(request.id)) || (request.type !== undefined && !validType(request.type))) {
    throw new Error("请提供有效的记忆 ID 或关键词");
  }
  const { records, invalid } = listRecords(root, request.type ? [request.type] : MEMORY_TYPES);
  const results = records.filter(record => isActive(record, now, cwd))
    .map(record => ({ record, score: request.id ? Number(record.id === request.id) :
      searchScore(normalized(`${record.id} ${record.title}`), query) * 3 + searchScore(normalized(record.content), query) }))
    .filter(item => item.score > 0)
    .sort((a, b) => b.score - a.score || a.record.id.localeCompare(b.record.id))
    .slice(0, 4).map(item => item.record);
  return { records: results, invalid };
}

export function readActiveMemoryRef(root: string | null, ref: MemoryRef, cwd?: string, now = Date.now()): MemoryRecord | null {
  if (!root || !validId(ref.id) || !validType(ref.type)) return null;
  try {
    const record = readRecord(root, ref.type, ref.id);
    return record.revision === ref.revision && isActive(record, now, cwd) ? record : null;
  } catch { return null; }
}

export function formatMemoryRecord(record: MemoryRecord): string {
  return `[${record.type}/${record.id}] ${record.title}\n版本：${record.revision}\n来源：${record.verified_by}${record.expires_at ? `；有效至 ${record.expires_at}` : ""}\n${record.content.slice(0, BODY_LIMIT)}`;
}

export function writeClassifiedMemory(dir: string, op: MemoryWrite, cwd?: string, now = new Date()) {
  try {
    const root = openClassifiedMemory(dir);
    if (!root) {
      if (!op.target || op.type || op.id || op.expected_revision || op.title || op.scope !== undefined || op.expires_at !== undefined || op.verified_by) {
        throw new Error("分类记忆尚未启用；请先预览并确认迁移");
      }
      return updateCoreMemory(dir, { ...op, target: op.target });
    }
    return withMemoryWriteLock(join(root, ".write.lock"), () => {
      if (!["add", "replace", "remove"].includes(op.action) || (op.type !== undefined && !validType(op.type)) ||
          (op.target !== undefined && !["memory", "user"].includes(op.target))) throw new Error("无效的记忆操作");
      const { records } = listRecords(root, MEMORY_TYPES, true);
      const candidates = records.filter(record => inScope(record.scope, cwd));
      const content = cleanText(op.content ?? "");
      const type = op.type ?? (op.target === "user" ? "user" : "reference");
      if (op.action === "add" && !op.id && !op.target) throw new Error("新增分类条目须提供稳定的 id");
      const id = op.id ?? `entry-${memoryDigest(`${type}\n${content}`).slice(0, 20)}`;
      if (!validId(id)) throw new Error("记忆 ID 须使用小写字母、数字或短横线，且不能是 Windows 保留文件名");
      const existing = op.id || op.action === "add"
        ? records.find(record => record.id === id)
        : undefined;
      let prev: MemoryRecord | undefined;
      if (op.action !== "add") {
        if (op.id) {
          if (!existing || !candidates.includes(existing) || (op.type && op.type !== existing.type) || existing.status === "revoked") throw new Error("未找到可修改的记忆条目");
          if (op.expected_revision !== existing.revision) throw new Error("记忆版本已变化或未提供版本；请重新查阅后再操作");
          prev = existing;
        } else {
          const old = cleanText(op.old_text ?? "");
          const matching = candidates.filter(record => record.content === old && isActive(record, now.getTime(), cwd) &&
            (op.target === "user" ? record.type === "user" : record.type !== "user"));
          if (matching.length !== 1) throw new Error("old_text 须精确匹配唯一有效的完整条目；也可按 ID 和版本修改");
          prev = matching[0];
        }
      }
      if (op.verified_by !== undefined && !["user", "unverified"].includes(op.verified_by)) throw new Error("核验来源无效");
      const scope = op.scope === undefined ? prev?.scope ?? null : (op.scope ? resolve(op.scope) : null);
      if (op.scope && (!isAbsolute(op.scope) || !inScope(scope, cwd))) throw new Error("scope 须为覆盖当前工作目录的绝对项目路径");
      const expires = op.expires_at === undefined ? prev?.expires_at ?? null : (op.expires_at || null);
      if (expires !== null && timestamp(expires) <= now.getTime() && op.action !== "remove") throw new Error("有效期须晚于当前时间");
      const title = (op.title ?? prev?.title ?? content.split("\n")[0].slice(0, 80)).trim();
      if (op.action !== "remove") {
        validateMemoryContent(content);
        validateMemoryContent(title);
        if (content.length > BODY_LIMIT || title.length > 120 || /[\r\n]/.test(title)) throw new Error("分类条目正文或标题超过长度限制");
      }
      const effectiveType = prev?.type ?? type;
      // 主 Agent 显式保存 user/feedback 时若未传可选 verified_by，默认记为 user；replace 未传时继承原记录核验等级，避免把既有常驻条目降级挤出系统提示。
      const verifiedBy: MemoryRecord["verified_by"] = op.verified_by
        ?? prev?.verified_by
        ?? (effectiveType === "user" || effectiveType === "feedback" ? "user" : "unverified");
      if (op.action === "add" && existing) {
        if (isActive(existing, now.getTime(), cwd) && existing.content === content && existing.type === type && existing.title === title && existing.scope === scope && existing.expires_at === expires && existing.verified_by === verifiedBy) {
          return { success: true, changed: false, id: existing.id, type: existing.type, revision: existing.revision };
        }
        throw new Error("该 ID 已存在；请查阅后使用 replace 或选择新 ID");
      }
      const next: MemoryRecord = {
        id: prev?.id ?? id, type: effectiveType, revision: randomUUID(),
        title, scope, expires_at: expires, updated_at: now.toISOString(),
        verified_by: verifiedBy, status: "active", content,
      };
      if (prev && op.action === "remove") Object.assign(next, { ...prev, revision: next.revision, updated_at: next.updated_at, status: "revoked" });
      const source = serializeMemory(next);
      if (prev) replaceMemorySource(root, prev, source);
      else publishMemorySource(memoryPath(root, next), source);
      return { success: true, changed: true, id: next.id, type: next.type, revision: memoryDigest(source), status: next.status };
    });
  } catch (error) { return memoryWriteError(error); }
}
