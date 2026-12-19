import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/**
 * 动态定位 Windows 上的 Git Bash 所在 bin 目录，避免默认命中不可用的 WSL bash.exe。
 * 优先级：WORK_PI_GIT_BASH 环境变量 > 标准 Git 安装位置 > 从 PATH 中的 git.exe 推导。
 */
function findGitBinDir(): string | undefined {
  const candidates: string[] = [];
  if (process.env.WORK_PI_GIT_BASH) {
    candidates.push(process.env.WORK_PI_GIT_BASH);
  }
  if (process.env.ProgramFiles) {
    candidates.push(join(process.env.ProgramFiles, "Git", "bin", "bash.exe"));
  }
  if (process.env.LOCALAPPDATA) {
    candidates.push(join(process.env.LOCALAPPDATA, "Programs", "Git", "bin", "bash.exe"));
  }
  for (const candidate of candidates) {
    if (existsSync(candidate)) return dirname(resolve(candidate));
  }
  try {
    const where = spawnSync("where.exe", ["git"], { encoding: "utf8", timeout: 2000, windowsHide: true });
    const gitExe = (where.stdout ?? "").split(/\r?\n/).map(line => line.trim()).find(Boolean);
    if (gitExe) {
      const bashFromGit = resolve(dirname(gitExe), "..", "bin", "bash.exe");
      if (existsSync(bashFromGit)) return dirname(bashFromGit);
    }
  } catch {
    // 探测失败时静默跳过，交由 Pi 原生 shellPath 处理。
  }
  return undefined;
}

export default function windowsBashPath() {
  if (process.platform !== "win32") return;
  const gitBinDir = findGitBinDir();
  if (!gitBinDir) return;
  const key = Object.keys(process.env).find(k => k.toLowerCase() === "path") ?? "PATH";
  const normalized = gitBinDir.replaceAll("/", "\\").toLowerCase();
  const parts = (process.env[key] ?? "").split(";");
  process.env[key] = [
    gitBinDir.replaceAll("/", "\\"),
    ...parts.filter(part => part.replaceAll("/", "\\").toLowerCase() !== normalized),
  ].join(";");
}
