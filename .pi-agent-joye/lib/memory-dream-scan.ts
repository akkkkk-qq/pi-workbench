import { existsSync, lstatSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { inspectClassifiedRecords, memoryDigest, openClassifiedMemory, type MemoryRecord, type MemoryRef } from "./classified-memory.ts";
import { readLegacy, SOURCES, splitLegacy } from "./memory-migration.ts";

const DOCS = ["AGENTS.md", "README.md", "agent-workspace/README.md"] as const;
const MAX_DOC_BYTES = 512 * 1024;
const SKIP_TOP_DIRS = new Set(["node_modules", ".git", ".runtime", "runtimes", "pi-current", "tmp", "backups", "downloads"]);
const SKIP_JOYE_SUBDIRS = new Set(["tmp", "sessions", "recaps", "mem0-data", "session-search", "knowledge-search", "memories", "npm", "cache", "delivery-goals", "delegation-results"]);

type Location = { path: string; revision: string; line?: number; section?: number };
type Evidence = Location & { key?: string; value?: string };
export type DreamFinding = {
  id: string;
  kind: "expired" | "duplicate" | "source-conflict" | "stale-path" | "needs-review" | "legacy-date";
  action: "revoke" | "review";
  target: Location & { ref?: MemoryRef };
  evidence: Evidence[];
  diff?: string;
};

const asLocation = ({ type, id, revision }: MemoryRecord) => ({
  path: `memories/${type}/${id}.md`, revision, ref: { type, id, revision },
});
const compareText = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const isMissing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

function factMarkers(text: string) {
  const claims: { key: string; value: string; line: number }[] = [];
  let fence: string | undefined;
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = undefined;
      continue;
    }
    if (marker) { fence = marker[1]; continue; }
    const claim = /^ {0,3}<!-- memory-fact: ([a-z][a-z0-9._-]{0,63})\s*=\s*([\p{L}\p{N} _./:+-]{1,120}) -->\s*$/u.exec(line);
    if (claim?.[2].trim()) claims.push({ key: claim[1], value: claim[2].trim(), line: index + 1 });
  }
  return claims;
}

/**
 * 提取记忆正文中明确指向当前工作区既有子目录的代码/文档文件锚点，核对目标文件是否已被删除或迁移。
 * 只检查反引号包裹的具体相对文件路径（含已知扩展名且首段为工作区真实子目录），避免把命令参数或示例误判为路径。
 */
function findMissingWorkspacePaths(body: string, workspace: string): string[] {
  const missing: string[] = [];
  const seen = new Set<string>();
  let fence: string | undefined;
  for (const line of body.split(/\r?\n/)) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = undefined;
      continue;
    }
    if (marker) { fence = marker[1]; continue; }
    for (const m of line.matchAll(/`([^`\r\n]{4,160})`/g)) {
      const token = m[1].trim().replace(/\\/g, "/");
      if (seen.has(token)) continue;
      if (/[\s:*?<>|${}]|\.\./.test(token)) continue;
      if (!/^(?:[A-Za-z0-9_-]+|\.(?:pi-agent-joye|agents|github))\/[A-Za-z0-9_./-]+\.(?:ts|tsx|mts|cts|js|mjs|cjs|py|ps1|sh|md|json|jsonc|yaml|yml)$/i.test(token)) {
        continue;
      }
      const segments = token.split("/");
      const top = segments[0];
      if (SKIP_TOP_DIRS.has(top.toLowerCase())) continue;
      if (top === ".pi-agent-joye" && segments[1] && SKIP_JOYE_SUBDIRS.has(segments[1].toLowerCase())) continue;
      try {
        const topStat = lstatSync(join(workspace, top));
        if (!topStat.isDirectory() || topStat.isSymbolicLink()) continue;
      } catch {
        continue;
      }
      const targetPath = resolve(workspace, token);
      const rel = relative(workspace, targetPath);
      if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) continue;
      seen.add(token);
      if (!existsSync(targetPath)) missing.push(token);
    }
  }
  return missing;
}

function docFacts(workspace: string, diagnostics: string[]) {
  const claims = new Map<string, Evidence[]>();
  let unreadable = false;
  for (const name of DOCS) {
    const path = join(workspace, name);
    try {
      if (name.includes("/") && !lstatSync(dirname(path)).isDirectory()) throw new Error("来源目录不是常规目录");
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.size > MAX_DOC_BYTES) throw new Error("来源文件类型或大小无效");
      const source = readFileSync(path, "utf8");
      const revision = memoryDigest(source);
      for (const claim of factMarkers(source)) {
        const list = claims.get(claim.key) ?? [];
        list.push({ ...claim, path: name, revision });
        claims.set(claim.key, list);
      }
    } catch (error) {
      if (isMissing(error)) continue;
      unreadable = true;
      diagnostics.push(`未能核验来源：${name}`);
    }
  }
  for (const [key, list] of claims) {
    if (new Set(list.map(e => e.value)).size !== 1) {
      diagnostics.push(`来源对 ${key} 的声明不一致：${list.map(e => `${e.path}:${e.line}`).join("、")}`);
      claims.delete(key);
    }
  }
  // 来源不完整时不依据其中一部分作冲突结论。
  return unreadable ? new Map<string, Evidence[]>() : claims;
}

function groupDuplicates<T>(values: T[], keyOf: (value: T) => string): T[][] {
  const groups = new Map<string, T[]>();
  for (const value of values) {
    const key = keyOf(value);
    const group = groups.get(key) ?? [];
    group.push(value);
    groups.set(key, group);
  }
  return [...groups.values()].filter(group => group.length > 1);
}

export function scanMemoryDream(dir: string, workspace: string, now: Date) {
  const diagnostics: string[] = [];
  const findings: DreamFinding[] = [];
  const propose = (
    kind: DreamFinding["kind"],
    action: DreamFinding["action"],
    target: DreamFinding["target"],
    evidence: Evidence[],
    fromStatus: "active" | "needs_review" = "active",
  ) => {
    const item = {
      kind, action, target, evidence,
      ...(action === "revoke" ? { diff: `- status: "${fromStatus}"\n+ status: "revoked"` } : {}),
    };
    findings.push({ id: memoryDigest(JSON.stringify(item)).slice(0, 24), ...item });
  };
  const facts = docFacts(workspace, diagnostics);
  const conflicts = (body: string, target: DreamFinding["target"]) => factMarkers(body).flatMap(claim => {
    const source = facts.get(claim.key);
    if (!source || source[0].value === claim.value) return [];
    return [{ key: claim.key, value: claim.value, path: target.path, revision: target.revision, section: target.section }, ...source];
  });

  let root: string | null = null;
  let storeInvalid = false;
  try { root = openClassifiedMemory(dir); }
  catch { storeInvalid = true; diagnostics.push("分类记忆索引不可读取；未生成可应用条目"); }
  let classifiedCount = 0;
  if (root) {
    const { records, invalid } = inspectClassifiedRecords(root);
    classifiedCount = records.length;
    if (invalid) diagnostics.push(`${invalid} 个分类条目或目录不可读取`);
    const inCurrentWorkspace = (record: MemoryRecord) =>
      record.scope === null || relative(workspace, record.scope) === "";
    for (const record of records) {
      if (record.status !== "needs_review" || !inCurrentWorkspace(record)) continue;
      const target = asLocation(record);
      propose(
        "needs-review",
        "revoke",
        target,
        [{ path: target.path, revision: record.revision, key: "status", value: "needs_review" }],
        "needs_review",
      );
    }
    const active = records.filter(record => record.status === "active" && inCurrentWorkspace(record));
    const duplicates: MemoryRecord[] = [];
    for (const record of active) {
      const target = asLocation(record);
      if (record.expires_at !== null && Date.parse(record.expires_at) <= now.getTime()) {
        propose("expired", "revoke", target, [{ path: target.path, revision: record.revision, key: "expires_at", value: record.expires_at }]);
        continue;
      }
      const evidence = conflicts(record.content, target);
      if (evidence.length) {
        // 仅能判断单一声明是否过时；条目夹带正文、全局偏好或多个声明时保留人工核对。
        const lines = record.content.split(/\r?\n/).map(line => line.trim()).filter(line => line && !/^#{1,6}\s+/.test(line));
        const eligible = lines.length === 1 && factMarkers(lines[0]).length === 1 && record.scope !== null &&
          (record.type === "reference" || record.type === "traps");
        propose("source-conflict", eligible ? "revoke" : "review", target, evidence);
        continue;
      }
      const missingPaths = findMissingWorkspacePaths(record.content, workspace);
      if (missingPaths.length > 0) {
        propose(
          "stale-path",
          "review",
          target,
          missingPaths.map(value => ({ path: target.path, revision: record.revision, key: "missing_path", value })),
        );
        continue;
      }
      duplicates.push(record);
    }
    const scopeKey = (scope: string | null) => process.platform === "win32" ? scope?.toLowerCase() ?? null : scope;
    const trustRank = { unverified: 0, legacy: 1, user: 2 };
    for (const group of groupDuplicates(duplicates, record => JSON.stringify([record.type, scopeKey(record.scope), record.expires_at, record.content]))) {
      group.sort((a, b) => trustRank[b.verified_by] - trustRank[a.verified_by] || compareText(a.id, b.id));
      const [keep, ...rest] = group;
      const evidence = { path: asLocation(keep).path, revision: keep.revision };
      for (const duplicate of rest) propose("duplicate", "revoke", asLocation(duplicate), [evidence]);
    }
  }

  // 旧文件是唯一原文或迁移回滚副本。扫描只提示，不把标题日期当作可信 TTL，也不改写任何旧文件。
  const old: { target: Location; content: string }[] = [];
  for (const path of SOURCES) {
    try {
      if (lstatSync(join(dir, path)).size > MAX_DOC_BYTES) throw new Error("旧文件超过扫描上限");
      const source = readLegacy(dir, path);
      if (source === null) continue;
      const revision = memoryDigest(source);
      for (const [index, content] of splitLegacy(source).entries()) {
        const target = { path, revision, section: index + 1 };
        old.push({ target, content });
        const heading = content.split("\n", 1)[0];
        const date = /^(?:#{1,6}\s*)?(?:未完成事项|待办|提醒)[：:\s]+(\d{4}-\d{2}-\d{2})(?:\D|$)/.exec(heading)?.[1];
        const parsed = date ? Date.parse(`${date}T00:00:00Z`) : NaN;
        if (date && Number.isFinite(parsed) && new Date(parsed).toISOString().startsWith(date) && date < now.toISOString().slice(0, 10)) {
          propose("legacy-date", "review", target, [{ ...target, key: "标题日期", value: date }]);
        }
        const evidence = conflicts(content, target);
        if (evidence.length) propose("source-conflict", "review", target, evidence);
      }
    } catch (error) {
      if (!isMissing(error)) diagnostics.push(`未扫描旧文件：${path}`);
    }
  }
  for (const group of groupDuplicates(old, item => JSON.stringify([item.target.path, item.content]))) {
    const [keep, ...rest] = group;
    for (const duplicate of rest) propose("duplicate", "review", duplicate.target, [keep.target]);
  }

  return {
    mode: storeInvalid ? "degraded" as const : root ? "classified" as const : "legacy" as const,
    classifiedCount, legacySections: old.length, factKeys: facts.size, findings, diagnostics,
  };
}
