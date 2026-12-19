/**
 * 极简派活无副作用纯辅助函数与 Git 工作区/Prompt 构造工具。
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, parse, resolve } from "node:path";
import { samePath } from "../fs-paths.mjs";
import { SIMPLE_WORKER_KINDS, type SimpleWorkerKind } from "../herdr.ts";
import type { ChannelOrigin } from "../internal-control.ts";
import type { FreshArtifactsReport, RunBaseline } from "../simple-dispatch-artifacts.ts";
import type { SimpleDeliverMode, SimpleDispatchRun, SimpleDispatchTask } from "../simple-dispatch-store.ts";

export function hashTail(text: string): string {
  const tail = text.slice(-1500).replace(/\r\n/gu, "\n").trim();
  return createHash("sha256").update(tail).digest("hex").slice(0, 16);
}

export function isWorkerKind(value: string): value is SimpleWorkerKind {
  return (SIMPLE_WORKER_KINDS as readonly string[]).includes(value);
}

export function assertSafeDirectory(dir: string): string {
  const abs = resolve(dir);
  if (!isAbsolute(abs) || abs === parse(abs).root || samePath(abs, homedir())) {
    throw new Error(`工作目录不能为磁盘根目录或用户主目录：${dir}`);
  }
  return abs;
}

export function firstLineTitle(task: string): string {
  const line = task.split(/\r?\n/u).map((l) => l.trim()).find(Boolean) ?? "后台任务";
  return line.length <= 48 ? line : `${line.slice(0, 48)}…`;
}

export function tryGitRoot(cwd: string): string | undefined {
  try {
    const out = execFileSync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], {
      encoding: "utf8",
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out ? resolve(out) : undefined;
  } catch {
    return undefined;
  }
}

export function tryGitDirty(repoRoot: string): boolean {
  try {
    const out = execFileSync("git", ["-C", repoRoot, "status", "--porcelain"], {
      encoding: "utf8",
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out.length > 0;
  } catch {
    return false;
  }
}

export function createGitWorktree(repoRoot: string, stateRoot: string, taskId: string): {
  worktreePath: string;
  branchName: string;
  dirtySource: boolean;
} {
  const dirtySource = tryGitDirty(repoRoot);
  const worktreesDir = join(stateRoot, "simple-worktrees");
  mkdirSync(worktreesDir, { recursive: true });
  const worktreePath = join(worktreesDir, taskId);
  const branchName = `dispatch/${taskId}`;
  execFileSync("git", ["-C", repoRoot, "worktree", "add", "-b", branchName, worktreePath, "HEAD"], {
    encoding: "utf8",
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return { worktreePath, branchName, dirtySource };
}

export function buildWorkerPrompt(input: {
  task: string;
  cwd: string;
  acceptance?: readonly string[];
  worktreeBranch?: string | null;
  deliverMode: SimpleDeliverMode;
  deliverFile?: string | null;
}): string {
  const lines = [input.task.trim()];
  if (input.acceptance && input.acceptance.length > 0) {
    lines.push("", "验收要点：", ...input.acceptance.map((item, i) => `${i + 1}. ${item}`));
  }
  if (input.worktreeBranch) {
    lines.push("", `工作区：${input.cwd}（独立 Git worktree 分支 ${input.worktreeBranch}，只在此目录改动，不要自行合并或推送主分支）。`);
  }
  if (input.deliverMode === "file" && input.deliverFile) {
    lines.push("", `交付产物：请在当前工作区内产出名为 \`${input.deliverFile}\` 的非空文件，完成后在回复中给出文件的完整绝对路径与检查摘要。`);
  } else if (input.deliverMode === "html-link") {
    const file = input.deliverFile || "report.html";
    lines.push("", `交付产物：请产出手机可读的单页 HTML 文件 \`${file}\`（含 viewport 与响应式排版，不依赖外部未内联资源），完成后给出文件完整绝对路径与摘要。`);
  }
  return lines.join("\n");
}

export function clipText(text: string, max: number): string {
  const clean = text.trim();
  return clean.length <= max ? clean : `${clean.slice(0, max)}…`;
}

export function tailLines(text: string, count = 18): string {
  const lines = text.replace(/\r\n/gu, "\n").split("\n").filter((l) => l.trim().length > 0);
  return lines.slice(-count).join("\n");
}

export function parseFreshArtifacts(run?: SimpleDispatchRun): FreshArtifactsReport | undefined {
  if (!run?.freshArtifactsJson) return undefined;
  try { return JSON.parse(run.freshArtifactsJson) as FreshArtifactsReport; }
  catch { return undefined; }
}

export function parseBaseline(run?: SimpleDispatchRun): RunBaseline | undefined {
  if (!run?.baselineJson) return undefined;
  try { return JSON.parse(run.baselineJson) as RunBaseline; }
  catch { return undefined; }
}

export function taskOrigin(task: SimpleDispatchTask): ChannelOrigin {
  return {
    channel: task.originChannel,
    ...(task.originTarget ? { target: task.originTarget } : {}),
  };
}
