/**
 * 无感基线快照与新鲜产物哈希核验模块。
 *
 * 目标：在不拦截脏工作树、不强迫 Worker 手写结果 JSON 的前提下，
 * 自动在每轮 Run 启动前记录工作区基线（Git HEAD + 脏文件哈希 + 关注产物路径），
 * 在 Worker 停下后自动计算出相对本轮基线真实新建或内容变化的文件清单与 SHA-256，
 * 并在主 Agent 验收和真实投递前复核哈希，杜绝把旧文件或被篡改文件当成本轮成果。
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { canonicalPath } from "./fs-paths.mjs";

const MAX_HASH_BYTES = 20 * 1024 * 1024;
const MAX_SCAN_FILES = 800;
const MAX_SCAN_DEPTH = 6;

const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  ".npm-cache",
  ".venv",
  "__pycache__",
  ".next",
  ".cache",
  "dist",
  "build",
  "delivery-goals",
  "simple-worktrees",
  "worktrees",
]);

/** 排除凭据、本机数据库与会话文件，不将其误列为业务产物。 */
function isExcludedPath(relPath: string): boolean {
  const norm = relPath.replace(/\\/gu, "/");
  if (!norm || norm.startsWith("../")) return true;
  const segments = norm.split("/");
  if (segments.some((s) => IGNORED_DIRS.has(s))) return true;
  if (/\.(db|db-wal|db-shm|sqlite|env|pem|key)$/iu.test(norm)) return true;
  if (/(^|\/)(auth|telegram|local-secrets|mcp-auth)\.json$/iu.test(norm)) return true;
  return false;
}

export interface FileHashEntry {
  readonly path: string;
  readonly relativePath: string;
  readonly size: number;
  readonly sha256: string;
  readonly mtimeMs: number;
}

export interface RunBaseline {
  readonly schemaVersion: 1;
  readonly capturedAt: number;
  readonly cwd: string;
  readonly isGit: boolean;
  readonly gitRoot: string | null;
  readonly gitHead: string | null;
  /** 启动前已存在的改动/未跟踪文件与受监控路径的哈希表（key 为规范化绝对路径）。 */
  readonly files: Record<string, { size: number; sha256: string; mtimeMs: number }>;
  /** 明确需要持续关注的产物路径（含可能被 .gitignore 忽略的输出路径）。 */
  readonly watchedPaths: readonly string[];
  readonly truncated: boolean;
}

export interface FreshArtifact extends FileHashEntry {
  readonly change: "added" | "modified";
}

export interface FreshArtifactsReport {
  readonly computedAt: number;
  readonly baselineHead: string | null;
  readonly currentHead: string | null;
  readonly headChanged: boolean;
  readonly artifacts: readonly FreshArtifact[];
  readonly artifactsHash: string;
}

function normKey(absPath: string): string {
  const resolved = resolve(absPath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function safeHashFile(absPath: string): { size: number; sha256: string; mtimeMs: number } | undefined {
  try {
    const st = lstatSync(absPath);
    // 不跟随符号链接读取外部文件，防止路径逃逸。
    if (!st.isFile() || st.isSymbolicLink() || st.size <= 0 || st.size > MAX_HASH_BYTES) return undefined;
    const data = readFileSync(absPath);
    const sha256 = createHash("sha256").update(data).digest("hex");
    return { size: data.length, sha256, mtimeMs: Math.trunc(st.mtimeMs) };
  } catch {
    return undefined;
  }
}

function runGit(cwd: string, args: string[]): string | undefined {
  try {
    return execFileSync("git", ["-C", cwd, ...args], {
      encoding: "utf8",
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return undefined;
  }
}

function parsePorcelainEntries(repoRoot: string, raw: string): Array<{ abs: string; change: "added" | "modified" }> {
  const out: Array<{ abs: string; change: "added" | "modified" }> = [];
  for (const line of raw.split(/\r?\n/u)) {
    if (line.length < 4) continue;
    const code = line.slice(0, 2);
    let filePart = line.slice(3).trim();
    // 重命名格式 `old -> new` 取新路径
    const arrow = filePart.lastIndexOf(" -> ");
    if (arrow >= 0) filePart = filePart.slice(arrow + 4).trim();
    if (filePart.startsWith('"') && filePart.endsWith('"')) {
      filePart = filePart.slice(1, -1);
    }
    if (!filePart || isExcludedPath(filePart)) continue;
    const change: "added" | "modified" = code === "??" || code.includes("A") ? "added" : "modified";
    out.push({ abs: resolve(repoRoot, filePart), change });
  }
  return out;
}

function scanNonGitDirectory(root: string): { paths: string[]; truncated: boolean } {
  const paths: string[] = [];
  let truncated = false;
  const walk = (dir: string, depth: number) => {
    if (depth > MAX_SCAN_DEPTH || truncated) return;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (paths.length >= MAX_SCAN_FILES) { truncated = true; return; }
      const full = join(dir, entry.name);
      const rel = relative(root, full);
      if (isExcludedPath(rel)) continue;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        walk(full, depth + 1);
      } else if (entry.isFile()) {
        paths.push(full);
      }
    }
  };
  walk(root, 0);
  return { paths, truncated };
}

/** 从任务文本中提取显式提及的绝对文件路径，确保即使位于 .gitignore 目录（如 tmp/）也能纳入新鲜产物追踪。 */
export function extractMentionedFilePaths(taskText: string, cwd: string, deliverFile?: string | null): string[] {
  const found = new Set<string>();
  if (deliverFile?.trim()) {
    found.add(resolve(cwd, deliverFile.trim()));
  }
  // 匹配常见 Windows 绝对路径（如 D:/foo/bar.md、D:\foo\bar.html）
  const winRe = /[A-Za-z]:[\\/][^\s"'`<>|，。；：、（）()【】\[\]]+\.[A-Za-z0-9]{1,10}/gu;
  for (const match of taskText.matchAll(winRe)) {
    const raw = match[0].replace(/[.,;:!?)]+$/u, "");
    try {
      const abs = resolve(raw);
      if (isAbsolute(abs) && !isExcludedPath(relative(cwd, abs).startsWith("..") ? abs.split(/[\\/]/u).at(-1) ?? "" : relative(cwd, abs))) {
        found.add(abs);
      }
    } catch { /* 忽略非法路径文本 */ }
  }
  return [...found].slice(0, 20);
}

/** 在本轮 Run 启动前拍摄轻量目录基线快照（毫秒级，不拦截脏目录）。 */
export function captureRunBaseline(cwd: string, watchedPaths: readonly string[] = [], now = Date.now()): {
  baseline: RunBaseline;
  baselineHash: string;
} {
  const root = resolve(cwd);
  const gitRootRaw = runGit(root, ["rev-parse", "--show-toplevel"])?.trim();
  const gitRoot = gitRootRaw ? resolve(gitRootRaw) : null;
  const gitHead = gitRoot ? (runGit(gitRoot, ["rev-parse", "HEAD"])?.trim() || null) : null;
  const files: Record<string, { size: number; sha256: string; mtimeMs: number }> = {};
  let truncated = false;

  if (gitRoot) {
    const statusRaw = runGit(gitRoot, ["status", "--porcelain", "-uall"]) ?? "";
    const candidates = parsePorcelainEntries(gitRoot, statusRaw);
    if (candidates.length > MAX_SCAN_FILES) truncated = true;
    for (const entry of candidates.slice(0, MAX_SCAN_FILES)) {
      const info = safeHashFile(entry.abs);
      if (info) files[normKey(entry.abs)] = info;
    }
  } else if (existsSync(root)) {
    const scanned = scanNonGitDirectory(root);
    truncated = scanned.truncated;
    for (const abs of scanned.paths) {
      const info = safeHashFile(abs);
      if (info) files[normKey(abs)] = info;
    }
  }

  const normalizedWatch = [...new Set(watchedPaths.map((p) => resolve(p)))];
  for (const abs of normalizedWatch) {
    const info = safeHashFile(abs);
    if (info) files[normKey(abs)] = info;
  }

  const baseline: RunBaseline = {
    schemaVersion: 1,
    capturedAt: now,
    cwd: root,
    isGit: Boolean(gitRoot),
    gitRoot,
    gitHead,
    files,
    watchedPaths: normalizedWatch,
    truncated,
  };
  const baselineHash = createHash("sha256").update(JSON.stringify(baseline)).digest("hex");
  return { baseline, baselineHash };
}

/** 计算本轮相对基线的新鲜产物（仅包含真实新建或内容哈希发生变化且非空的文件）。 */
export function computeFreshArtifacts(baseline: RunBaseline, now = Date.now()): FreshArtifactsReport {
  const candidateMap = new Map<string, { abs: string; hint?: "added" | "modified" }>();
  const addCandidate = (absPath: string, hint?: "added" | "modified") => {
    const abs = resolve(absPath);
    const key = normKey(abs);
    const prev = candidateMap.get(key);
    candidateMap.set(key, { abs, hint: prev?.hint ?? hint });
  };

  let currentHead: string | null = null;
  if (baseline.isGit && baseline.gitRoot) {
    currentHead = runGit(baseline.gitRoot, ["rev-parse", "HEAD"])?.trim() || null;
    // 1. 当前工作区新增或修改的跟踪/未跟踪文件
    const statusRaw = runGit(baseline.gitRoot, ["status", "--porcelain", "-uall"]) ?? "";
    for (const entry of parsePorcelainEntries(baseline.gitRoot, statusRaw).slice(0, MAX_SCAN_FILES)) {
      addCandidate(entry.abs, entry.change);
    }
    // 2. 若本轮内 Worker 做了新提交，补入 HEAD 相对基线提交变更过的文件
    if (baseline.gitHead && currentHead && baseline.gitHead !== currentHead) {
      const diffRaw = runGit(baseline.gitRoot, ["diff", "--name-status", `${baseline.gitHead}..${currentHead}`]) ?? "";
      for (const line of diffRaw.split(/\r?\n/u).map((l) => l.trim()).filter(Boolean)) {
        const parts = line.split(/\t+/u);
        const status = parts[0] ?? "";
        const rel = parts.at(-1) ?? "";
        if (rel && !isExcludedPath(rel)) {
          addCandidate(resolve(baseline.gitRoot, rel), status.startsWith("A") ? "added" : "modified");
        }
      }
    }
  } else if (existsSync(baseline.cwd)) {
    for (const abs of scanNonGitDirectory(baseline.cwd).paths) {
      addCandidate(abs);
    }
  }

  // 3. 受监控产物路径（覆盖 .gitignore 下的明确目标文件）
  for (const abs of baseline.watchedPaths) {
    addCandidate(abs);
  }

  const artifacts: FreshArtifact[] = [];
  // Git 与 Worker 可能用不同拼写指向同一工作区。展示路径按实际目录算相对位置。
  const canonicalCwd = canonicalPath(baseline.cwd);
  for (const [key, { abs, hint }] of candidateMap) {
    const current = safeHashFile(abs);
    if (!current) continue;
    const prev = baseline.files[key];
    if (prev && prev.sha256 === current.sha256 && prev.size === current.size) {
      // 文件内容相对本轮启动前毫无变化，不是新鲜产物。
      continue;
    }
    const rel = relative(canonicalCwd, canonicalPath(abs)).replace(/\\/gu, "/");
    artifacts.push({
      path: abs,
      relativePath: rel.startsWith("..") ? abs : rel,
      size: current.size,
      sha256: current.sha256,
      mtimeMs: current.mtimeMs,
      change: prev ? "modified" : (hint ?? "added"),
    });
  }

  artifacts.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  const digestPayload = {
    baselineHead: baseline.gitHead,
    currentHead,
    artifacts: artifacts.map((a) => ({ path: a.relativePath, size: a.size, sha256: a.sha256, change: a.change })),
  };
  const artifactsHash = createHash("sha256").update(JSON.stringify(digestPayload)).digest("hex");
  return {
    computedAt: now,
    baselineHead: baseline.gitHead,
    currentHead,
    headChanged: Boolean(baseline.gitHead && currentHead && baseline.gitHead !== currentHead),
    artifacts,
    artifactsHash,
  };
}

/** 验收/投递前复核新鲜产物哈希，若文件被删除或内容发生变化则返回具体漂移项。 */
export function verifyFreshArtifactsIntegrity(artifacts: readonly FreshArtifact[]): {
  ok: boolean;
  drifts: string[];
} {
  const drifts: string[] = [];
  for (const item of artifacts) {
    const current = safeHashFile(item.path);
    if (!current) {
      drifts.push(`${item.relativePath}（文件已不存在或为空）`);
    } else if (current.sha256 !== item.sha256 || current.size !== item.size) {
      drifts.push(`${item.relativePath}（内容哈希已变化：预期 ${item.sha256.slice(0, 10)}，当前 ${current.sha256.slice(0, 10)}）`);
    }
  }
  return { ok: drifts.length === 0, drifts };
}
