// workspace-deps.ts — 为独立 worktree / 全新 checkout 下的记忆测试提供受控的包解析回退。
//
// 背景：
// - 生产运行时，Pi 的 jiti 扩展加载器自带 @earendil-works/pi-coding-agent 与 @sinclair/typebox 别名；
// - 直接运行 `node --test .pi-agent-joye/tests/memory-extensions.test.ts` 时，原生 ESM 只会沿
//   `.pi-agent-joye/` 向上查找 `node_modules`，不会查找同级的 `agent-workspace/node_modules`，
//   在 GitHub Actions CI 或独立 git worktree 中若未手工建联接就会报 ERR_MODULE_NOT_FOUND。
// - 这里通过 Node 22.15+/24 原生 `module.registerHooks` 仅在默认解析抛 ERR_MODULE_NOT_FOUND 且为
//   bare package specifier 时回退到 `agent-workspace/node_modules`（优先当前仓库/worktree，其次
//   worktree 指向的主仓库公共目录），保留原生 ESM `?test=N` 缓存隔离，不修改运行目录或手工拷贝依赖。
import { existsSync, readFileSync, statSync } from "node:fs";
import { registerHooks } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HOOK_GUARD = Symbol.for("work-pi.memory-tests.workspace-deps-hook.v1");

function isBareSpecifier(specifier: string): boolean {
  return (
    specifier.length > 0 &&
    !specifier.startsWith(".") &&
    !specifier.startsWith("/") &&
    !specifier.startsWith("\\") &&
    !specifier.startsWith("#") &&
    !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(specifier)
  );
}

/** 若当前目录是 git worktree（.git 为文件），根据 gitdir 与 commondir 定位主仓库根目录。 */
function findMainRepoRootFromWorktree(repoRoot: string): string | null {
  try {
    const dotGit = join(repoRoot, ".git");
    if (!existsSync(dotGit) || !statSync(dotGit).isFile()) return null;
    const raw = readFileSync(dotGit, "utf8");
    const match = /^gitdir:\s*(.+)$/m.exec(raw);
    if (!match) return null;
    const gitDir = resolve(repoRoot, match[1].trim());
    const commonDirFile = join(gitDir, "commondir");
    const commonGitDir = existsSync(commonDirFile)
      ? resolve(gitDir, readFileSync(commonDirFile, "utf8").trim())
      : gitDir;
    const mainRoot = dirname(commonGitDir);
    return mainRoot !== repoRoot ? mainRoot : null;
  } catch {
    return null;
  }
}

/** 返回可用的 agent-workspace/package.json file:// URL 列表（优先当前 checkout，再回退主仓库）。 */
export function resolveWorkspaceDependencyAnchors(repoRoot?: string): string[] {
  const root = repoRoot ?? dirname(dirname(dirname(fileURLToPath(import.meta.url))));
  const candidates = [root];
  const mainRoot = findMainRepoRootFromWorktree(root);
  if (mainRoot) candidates.push(mainRoot);

  const anchors: string[] = [];
  for (const base of candidates) {
    const workspaceDir = join(base, "agent-workspace");
    const pkgPath = join(workspaceDir, "package.json");
    const nodeModulesDir = join(workspaceDir, "node_modules");
    if (existsSync(pkgPath) && existsSync(nodeModulesDir)) {
      anchors.push(pathToFileURL(pkgPath).href);
    }
  }
  return anchors;
}

export function installWorkspaceDependencyResolver(): void {
  const scope = globalThis as unknown as Record<symbol, boolean | undefined>;
  if (scope[HOOK_GUARD] || typeof registerHooks !== "function") return;
  scope[HOOK_GUARD] = true;

  const fallbackAnchors = resolveWorkspaceDependencyAnchors();
  if (fallbackAnchors.length === 0) return;

  registerHooks({
    resolve(specifier, context, nextResolve) {
      try {
        return nextResolve(specifier, context);
      } catch (err) {
        if (
          isBareSpecifier(specifier) &&
          (err as NodeJS.ErrnoException)?.code === "ERR_MODULE_NOT_FOUND"
        ) {
          for (const anchorUrl of fallbackAnchors) {
            try {
              return nextResolve(specifier, { ...context, parentURL: anchorUrl });
            } catch {
              // 继续尝试下一个候选锚点
            }
          }
        }
        throw err;
      }
    },
  });
}

installWorkspaceDependencyResolver();
