import { createHash } from 'node:crypto';
import { closeSync, fsyncSync, openSync, writeFileSync, linkSync, renameSync, unlinkSync, readFileSync, readlinkSync, readdirSync, lstatSync, realpath } from 'node:fs';
import { lstat, readFile, readlink } from 'node:fs/promises';
import { join, resolve, relative, isAbsolute, sep, extname } from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { canonicalPath as canonical, samePath } from './fs-paths.mjs';

const execFileAsync = promisify(execFile);
const realpathNativeAsync = promisify(realpath.native);
const realpathAsync = promisify(realpath);
const GIT_EXEC_OPTIONS = { encoding: 'utf8', windowsHide: true, timeout: 10_000, maxBuffer: 16 * 1024 * 1024 };
// 一次 rev-parse 同时获取仓根、HEAD commit 与 HEAD^{tree}；末尾 `--` 避免同名文件引发解析歧义。
const GIT_SNAPSHOT_REV_PARSE_ARGS = ['rev-parse', '--show-toplevel', 'HEAD', 'HEAD^{tree}', '--'];
// `-t` 给每个 NUL 分隔条目加状态前缀：tracked 为 `<tag> <mode> <oid> <stage>\t<path>`，untracked 为 `? <path>`。
// 这样单次 ls-files 就能同时拿到 tracked、index mode 与 untracked，不必分三次拉起 git。
const GIT_LIST_FILES_ARGS = ['ls-files', '-t', '--cached', '--stage', '--others', '--exclude-standard', '--full-name', '-z'];
// 受控文件 I/O 并发度：避免 Windows 上大量文件同时打开触发 EMFILE，同时保持事件循环让出。
const SNAPSHOT_IO_CONCURRENCY = 16;

const excludedDirectories = new Set(['node_modules', '.git', 'backups', '.npm-cache', '.pi-agent', '.runtime', 'worktrees', '.worktrees']);
const privateDirectory = '.pi-agent-joye';
const privateRuntimeDirectories = new Set([
  'sessions', 'cache', 'tmp', 'npm', 'recaps', 'workflows', 'delivery-goals', 'delegation-results',
  'relay-reviews', 'session-search', 'knowledge-search', 'mail', 'pi-control', 'browser', 'memories',
  'ego-lifecycle', 'feishu-agent', 'bin', 'logs', 'data', 'state', 'runtime', 'credentials', 'secrets', '__pycache__',
]);
const privateConfigs = new Set([
  'auth.json', 'mcp-auth.json', 'telegram.json', 'mcp.json', 'settings.json', 'models.json',
  'models-store.json', 'mem0-config.json', 'browser-routing.json', 'page-publishing.json',
  'my-pi-setup.json', 'runner-model.json', 'memory.md', 'user.md',
]);
const sourceDirectories = new Set(['extensions', 'lib', 'scripts', 'skills', 'tests']);
const sourceExtensions = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.py', '.ps1', '.sh', '.md']);

function inside(root, path) {
  const rel = relative(root, path);
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}
function privateParts(path) {
  const parts = path.split(/[\\/]/);
  const index = parts.findIndex(part => part.toLowerCase() === privateDirectory);
  return index < 0 ? null : parts.slice(index + 1);
}
/**
 * 私有目录判定只看工作区内部的相对路径。交付工作区本身可能位于
 * `.pi-agent-joye/delivery-goals/worktrees/<goal>` 之下，用绝对路径判定会把整个
 * 工作区都当成私有目录，导致任何产物都无法通过准入。
 */
function privateRelative(root, path) {
  const rel = relative(root, path);
  return rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel) ? rel : path;
}
function safePrivatePath(parts, allowHidden = false) {
  const names = parts.map(part => part.toLowerCase());
  if (names.some(part => (!allowHidden && part.startsWith('.')) || excludedDirectories.has(part)
    || privateRuntimeDirectories.has(part) || /^(?:mem0-data(?:$|-)|memories-archive-|\.memories-stage-)/.test(part))) return false;
  const name = names.at(-1) ?? '';
  return !privateConfigs.has(name)
    && !/(?:^|[._-])(?:auth|credentials?|secrets?|tokens?)(?:[._-]|$)/.test(name)
    && !/\.(?:env(?:\..*)?|db(?:-.*)?|sqlite(?:3)?(?:-.*)?|jsonl|log|pem|key|p12|pfx|bak(?:-.*)?)$/i.test(name);
}
function isNotGitRepositoryError(error) {
  return /not a git repository/i.test(String(error?.stderr));
}
async function canonicalAsync(path) {
  // 与 fs-paths.mjs 的 canonicalPath 保持一致：Windows 用 native realpath 展开 8.3 短路径。
  try { return await (process.platform === 'win32' ? realpathNativeAsync(path) : realpathAsync(path)); }
  catch { return resolve(path); }
}
function runGitSync(root, args) {
  return execFileSync('git', ['-C', root, ...args], {
    ...GIT_EXEC_OPTIONS, stdio: ['ignore', 'pipe', 'pipe'],
  });
}
async function runGitAsync(root, args) {
  const { stdout } = await execFileAsync('git', ['-C', root, ...args], GIT_EXEC_OPTIONS);
  return stdout;
}
function parseRevParseSnapshot(output) {
  const lines = output.replace(/\r?\n$/, '').split(/\r?\n/);
  // 末尾固定为 `--`，倒数第二行为 HEAD^{tree}，倒数第三行为 HEAD commit，前部还原为仓根路径。
  if (lines.length < 4 || lines.at(-1) !== '--') {
    throw Error(`Unexpected git rev-parse output: ${output.slice(0, 120)}`);
  }
  const tree = lines.at(-2).trim();
  const commit = lines.at(-3).trim();
  const toplevel = lines.slice(0, -3).join('\n').trim();
  if (!toplevel || !commit || !tree) {
    throw Error(`Incomplete git rev-parse output: ${output.slice(0, 120)}`);
  }
  return { toplevel, commit, tree };
}
function parseGitFilesOutput(output) {
  const tracked = [], untracked = [], indexModes = new Map();
  for (const entry of output.split('\0')) {
    if (!entry) continue;
    if (entry.startsWith('? ')) {
      untracked.push(entry.slice(2));
      continue;
    }
    const tab = entry.indexOf('\t');
    const modeEnd = entry.indexOf(' ', 2);
    if (tab < 8 || entry[1] !== ' ' || modeEnd <= 2 || modeEnd > tab) {
      throw Error(`Unexpected git ls-files entry: ${entry.slice(0, 64)}`);
    }
    const path = entry.slice(tab + 1);
    tracked.push(path);
    indexModes.set(path, entry.slice(2, modeEnd));
  }
  return { tracked, untracked, indexModes };
}
function gitFiles(root) {
  let gitRoot;
  try { gitRoot = canonical(runGitSync(root, ['rev-parse', '--show-toplevel']).trim()); }
  catch (error) {
    if (isNotGitRepositoryError(error)) return undefined;
    throw error;
  }
  const { tracked, untracked, indexModes } = parseGitFilesOutput(runGitSync(root, GIT_LIST_FILES_ARGS));
  return { gitRoot, tracked, untracked, indexModes };
}
function gitSnapshotSource(root) {
  let revOutput;
  try { revOutput = runGitSync(root, GIT_SNAPSHOT_REV_PARSE_ARGS); }
  catch (error) {
    if (isNotGitRepositoryError(error)) return undefined;
    throw error;
  }
  const { toplevel, commit, tree } = parseRevParseSnapshot(revOutput);
  const { tracked, untracked, indexModes } = parseGitFilesOutput(runGitSync(root, GIT_LIST_FILES_ARGS));
  return { gitRoot: canonical(toplevel), commit, tree, tracked, untracked, indexModes };
}
async function gitSnapshotSourceAsync(root) {
  // 并发执行 rev-parse 与 ls-files，用 allSettled 统一收口错误，避免非 Git 目录产生未捕获拒绝。
  const [revResult, filesResult] = await Promise.allSettled([
    runGitAsync(root, GIT_SNAPSHOT_REV_PARSE_ARGS),
    runGitAsync(root, GIT_LIST_FILES_ARGS),
  ]);
  if (revResult.status === 'rejected') {
    if (isNotGitRepositoryError(revResult.reason)) return undefined;
    throw revResult.reason;
  }
  if (filesResult.status === 'rejected') throw filesResult.reason;
  const { toplevel, commit, tree } = parseRevParseSnapshot(revResult.value);
  const { tracked, untracked, indexModes } = parseGitFilesOutput(filesResult.value);
  return { gitRoot: await canonicalAsync(toplevel), commit, tree, tracked, untracked, indexModes };
}
function filePolicy(root, source) {
  let privatePaths;
  function loadPrivatePaths() {
    const files = new Set(), directories = new Set();
    try {
      const listing = source ?? gitFiles(root);
      if (!listing) return { files, directories };
      const { gitRoot, tracked, untracked } = listing;
      // 新文件只沿用已受控的源码区域，不能因非 ignored 就放开整个私有目录。
      const sourceRoots = new Set(tracked.flatMap(path => {
        const parts = privateParts(path);
        return parts && safePrivatePath(parts) && sourceDirectories.has(parts[0])
          ? [path.slice(0, path.length - parts.join('/').length) + parts[0]] : [];
      }));
      for (const path of [...tracked, ...untracked.filter(path => {
        const parts = privateParts(path);
        return parts && sourceExtensions.has(extname(path).toLowerCase())
          && sourceRoots.has(path.slice(0, path.length - parts.join('/').length) + parts[0]);
      })]) {
        const parts = privateParts(path), absolute = resolve(gitRoot, path);
        if (!parts || !safePrivatePath(parts) || !inside(root, absolute)) continue;
        files.add(absolute);
        for (let parent = resolve(absolute, '..'); inside(root, parent) && parent !== root; parent = resolve(parent, '..')) directories.add(parent);
      }
    } catch {
      // 非 Git 目录或查询失败时保守关闭私有目录准入，不能退回无约束扫描。
      files.clear(); directories.clear();
    }
    return { files, directories };
  }
  return (path, directory = false) => {
    if (relative(root, path).split(/[\\/]/).some(part => excludedDirectories.has(part.toLowerCase()))) return false;
    if (!privateParts(privateRelative(root, path))) return true;
    privatePaths ??= loadPrivatePaths();
    return (directory ? privatePaths.directories : privatePaths.files).has(path);
  };
}
function hasSymlink(root, path, allowMissing = false, cache = null) {
  // 必须在 realpath 解引用之前检查各级路径，内部别名和外部 junction 都不作为产物。
  // 单次快照内可传入 Map 缓存各级目录的 lstat 状态，避免数百个文件重复检查相同父目录。
  let current = root;
  for (const part of relative(root, path).split(sep).filter(Boolean)) {
    current = join(current, part);
    let state = cache?.get(current);
    if (state === undefined) {
      let stat;
      try { stat = lstatSync(current); }
      catch (error) {
        if (allowMissing && error.code === 'ENOENT') {
          cache?.set(current, 'missing');
          return false;
        }
        throw error;
      }
      state = stat.isSymbolicLink() ? 'symlink' : 'ok';
      cache?.set(current, state);
    }
    if (state === 'symlink') return true;
    if (state === 'missing') return false;
  }
  return false;
}
async function lstatStateAsync(dir, allowMissing, cache) {
  let pending = cache?.get(dir);
  if (!pending) {
    pending = lstat(dir).then(
      stat => (stat.isSymbolicLink() ? 'symlink' : 'ok'),
      error => {
        if (allowMissing && error.code === 'ENOENT') return 'missing';
        // 非 ENOENT 错误不写入持久缓存，保持与同步版一致的抛错语义。
        cache?.delete(dir);
        throw error;
      },
    );
    cache?.set(dir, pending);
  }
  return pending;
}
async function hasSymlinkAsync(root, path, allowMissing = false, cache = null) {
  // 与同步版逐级语义一致；借助共享 Promise 缓存对同父目录的并发 lstat 去重。
  let current = root;
  for (const part of relative(root, path).split(sep).filter(Boolean)) {
    current = join(current, part);
    const state = await lstatStateAsync(current, allowMissing, cache);
    if (state === 'symlink') return true;
    if (state === 'missing') return false;
  }
  return false;
}
function collectSnapshotCandidates(root, source) {
  const { gitRoot, tracked, untracked } = source;
  const allowed = filePolicy(root, source);
  const trackedPaths = new Set(tracked);
  const candidates = [];
  for (const path of [...new Set([...tracked, ...untracked])].sort()) {
    const absolute = resolve(gitRoot, path), rel = relative(root, absolute);
    if (!inside(root, absolute) || !allowed(absolute)) continue;
    if (!privateParts(rel) && !safePrivatePath(rel.split(sep), true)) continue;
    candidates.push({
      path,
      absolute,
      rel,
      normalizedPath: rel.split(sep).join('/'),
      parentDir: resolve(absolute, '..'),
      isTracked: trackedPaths.has(path),
    });
  }
  return candidates;
}
function resolveFileMode(stat, path, indexModes) {
  return (stat.mode & 0o111) || (process.platform === 'win32' && indexModes.get(path) === '100755') ? '100755' : '100644';
}
async function mapWithConcurrency(items, concurrency, worker) {
  const results = new Array(items.length);
  let nextIndex = 0;
  let firstError = null;
  const workerCount = Math.min(concurrency, items.length);
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (!firstError) {
      const index = nextIndex++;
      if (index >= items.length) break;
      try {
        results[index] = await worker(items[index]);
      } catch (error) {
        firstError ??= error;
        break;
      }
    }
  }));
  if (firstError) throw firstError;
  return results;
}

export const hash = data => createHash('sha256').update(data).digest('hex');
export function immutable(path, value) {
  const temp = `${path}.${process.pid}.tmp`;
  const fd = openSync(temp, 'wx');
  try { writeFileSync(fd, JSON.stringify(value, null, 2)); fsyncSync(fd); } finally { closeSync(fd); }
  try { linkSync(temp, path); } finally { unlinkSync(temp); }
}
export function replace(path, value) {
  const temp = `${path}.${process.pid}.tmp`;
  const fd = openSync(temp, 'wx');
  try { writeFileSync(fd, JSON.stringify(value, null, 2)); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(temp, path);
}
export function appendLine(path, value) {
  const fd = openSync(path, 'a');
  try { writeFileSync(fd, `${JSON.stringify(value)}\n`); fsyncSync(fd); } finally { closeSync(fd); }
}
/** Content-hash diff of two baselines: this is what proves what a run changed. */
export function diffBaseline(before, after) {
  const changed = [], added = [], removed = [];
  for (const [path, sha256] of Object.entries(after)) {
    if (!(path in before)) added.push({ path, sha256 });
    else if (before[path] !== sha256) changed.push({ path, before: before[path], after: sha256 });
  }
  for (const [path, sha256] of Object.entries(before)) if (!(path in after)) removed.push({ path, sha256 });
  return { changed, added, removed, unchanged: Object.keys(after).length - changed.length - added.length };
}
export const read = path => JSON.parse(readFileSync(path, 'utf8'));
export function artifact(path, cwd) {
  const root = canonical(cwd), requested = resolve(root, path), textual = inside(root, requested);
  // 文字上位于工作区内的路径要先在解引用前逐级检查，内部别名和 junction 都不算产物。
  if (textual && hasSymlink(root, requested)) throw Error('Artifact symlink is not allowed');
  // 收据里的绝对路径可能是 8.3 短名；先取系统最终路径再判断归属。
  const absolute = canonical(requested);
  if (!inside(root, absolute)) throw Error('Artifact outside workspace');
  if (!filePolicy(root)(absolute)) throw Error('Artifact in excluded baseline directory');
  const stat = lstatSync(absolute);
  if (!stat.isFile() || !stat.size) throw Error('Artifact must be a nonempty file');
  return { path: absolute, size: stat.size, sha256: hash(readFileSync(absolute)) };
}
export function gitSourceSnapshot(cwd) {
  const root = canonical(cwd), source = gitSnapshotSource(root);
  if (!source) return undefined;
  const { commit, tree, indexModes } = source;
  const candidates = collectSnapshotCandidates(root, source);
  const files = [], symlinkCache = new Map();
  for (const candidate of candidates) {
    const { path, absolute, rel, normalizedPath, parentDir, isTracked } = candidate;
    // 只对链接本身取指纹；父目录若被链接替换则拒绝读取，避免越界访问。
    if (hasSymlink(root, parentDir, true, symlinkCache)) {
      if (isTracked) throw Error(`Git source parent symlink is not allowed: ${rel}`);
      // Windows Git 可能枚举 junction 下的非跟踪文件，不能追进链接目标。
      continue;
    }
    let stat;
    try { stat = lstatSync(absolute); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      // Git 仍跟踪的删除必须显式保留，否则删除会与枚举漏项混淆。
      if (isTracked) files.push({ path: normalizedPath, mode: 'deleted', sha256: 'deleted' });
      continue;
    }
    let mode, content;
    if (stat.isSymbolicLink()) { mode = '120000'; content = readlinkSync(absolute); }
    else if (stat.isFile()) {
      mode = resolveFileMode(stat, path, indexModes);
      content = readFileSync(absolute);
    } else throw Error(`Git source is not a file: ${rel}`);
    files.push({ path: normalizedPath, mode, sha256: hash(content) });
  }
  return { commit, tree, files };
}
export async function gitSourceSnapshotAsync(cwd) {
  const root = await canonicalAsync(cwd), source = await gitSnapshotSourceAsync(root);
  if (!source) return undefined;
  const { commit, tree, indexModes } = source;
  const candidates = collectSnapshotCandidates(root, source);
  const symlinkCache = new Map();
  const entries = await mapWithConcurrency(candidates, SNAPSHOT_IO_CONCURRENCY, async candidate => {
    const { path, absolute, rel, normalizedPath, parentDir, isTracked } = candidate;
    // 只对链接本身取指纹；父目录若被链接替换则拒绝读取，避免越界访问。
    if (await hasSymlinkAsync(root, parentDir, true, symlinkCache)) {
      if (isTracked) throw Error(`Git source parent symlink is not allowed: ${rel}`);
      // Windows Git 可能枚举 junction 下的非跟踪文件，不能追进链接目标。
      return null;
    }
    let stat;
    try { stat = await lstat(absolute); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      // Git 仍跟踪的删除必须显式保留，否则删除会与枚举漏项混淆。
      if (isTracked) return { path: normalizedPath, mode: 'deleted', sha256: 'deleted' };
      return null;
    }
    let mode, content;
    if (stat.isSymbolicLink()) { mode = '120000'; content = await readlink(absolute); }
    else if (stat.isFile()) {
      mode = resolveFileMode(stat, path, indexModes);
      content = await readFile(absolute);
    } else throw Error(`Git source is not a file: ${rel}`);
    return { path: normalizedPath, mode, sha256: hash(content) };
  });
  return { commit, tree, files: entries.filter(Boolean) };
}
export function baseline(cwd, excluded) {
  const result = {}, root = canonical(cwd), allowed = filePolicy(root);
  function walk(dir) {
    // 排除目录可能由短名拼出；按系统最终路径比较，否则会把运行数据扫进基线。
    if (samePath(dir, excluded)) return;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); }
    catch (e) { throw Error(`Baseline directory read failed: ${dir}: ${e.code ?? ''} ${e.message}`); }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const path = join(dir, entry.name);
      if (!allowed(path, entry.isDirectory())) continue;
      if (entry.isDirectory()) {
        if (inside(root, canonical(path))) walk(path);
      } else if (entry.isFile()) {
        try {
          const absolute = canonical(path);
          if (inside(root, absolute)) result[absolute] = hash(readFileSync(path));
        } catch (e) { throw Error(`Baseline file read failed: ${path}: ${e.code ?? ''} ${e.message}`); }
      }
    }
  }
  walk(root);
  return result;
}
