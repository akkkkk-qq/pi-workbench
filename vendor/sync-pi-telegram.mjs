#!/usr/bin/env node
/**
 * Sync the patched pi-telegram source (vendor/pi-telegram worktree, branch
 * pi-joye/stop-pending-dispatch) into the runtime package directory that
 * run-pi-joye.ps1 actually loads:
 *
 *   .pi-agent-joye/npm/node_modules/@llblab/pi-telegram
 *
 * Copies exactly the published file set (package.json "files" + package.json).
 * The pi package manager only reinstalls "npm:@llblab/pi-telegram" when the
 * configured version range changes, so the synced tree persists across
 * restarts. Re-run this script after every vendor source change.
 *
 * 安全护栏：同步完成后自动调用 patches/pi-runtime-control-1.4/install.mjs
 * 恢复桥接补丁并执行 --verify；若缺少 --pi-root 且未探测到本地 Pi 1.4.0，
 * 则至少执行桥接补丁校验并在漂移时非零退出，防止同步静默抹掉隔离补丁。
 */
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");

const arg = (name) => {
  const index = process.argv.indexOf(`--${name}`);
  return index < 0 ? undefined : process.argv[index + 1];
};

const source = arg("source")
  ? resolve(arg("source"))
  : join(root, "vendor", "pi-telegram");
const target = arg("target")
  ? resolve(arg("target"))
  : join(
      root,
      ".pi-agent-joye",
      "npm",
      "node_modules",
      "@llblab",
      "pi-telegram",
    );
const backupRoot = arg("backup-root")
  ? resolve(arg("backup-root"))
  : join(root, ".runtime", "pi-telegram-sync-backup");
const noDetectPi = process.argv.includes("--no-detect-pi");

if (!existsSync(target)) {
  console.error(`Runtime package not found: ${target}`);
  process.exit(1);
}

const pkg = JSON.parse(readFileSync(join(source, "package.json"), "utf8"));
const entries = [...pkg.files, "package.json"];

for (const entry of entries) {
  const from = join(source, entry);
  const to = join(target, entry);
  if (!existsSync(from)) {
    console.error(`Missing published entry in vendor source: ${entry}`);
    process.exit(1);
  }
  if (entry.endsWith("/")) {
    rmSync(to, { recursive: true, force: true });
    cpSync(from, to, { recursive: true });
  } else {
    cpSync(from, to);
  }
  console.log(`synced ${entry}`);
}

// Verify the fix actually landed in the runtime tree.
const checks = {
  changelog: readFileSync(join(target, "CHANGELOG.md"), "utf8").includes(
    "Stop Cancellation",
  ),
  registry: existsSync(join(target, "lib", "pending-dispatch.ts")),
  queue: readFileSync(join(target, "lib", "queue.ts"), "utf8").includes(
    "getTelegramPendingDispatchQueueOrder",
  ),
  commands: readFileSync(join(target, "lib", "commands.ts"), "utf8").includes(
    "Cancellation requested for starting turn.",
  ),
};
const failed = Object.entries(checks).filter(([, ok]) => !ok);
if (failed.length > 0) {
  console.error(`verify: FAILED (${failed.map(([name]) => name).join(", ")})`);
  process.exit(1);
}
console.log(`verify: OK (version ${pkg.version})`);

/** 解析 Pi 1.4.0 包目录：显式 --pi-root 优先，否则按单运行时约定探测 pi-current / runtimes/pi-1.4.0。 */
function resolvePiRoot() {
  const explicit = arg("pi-root");
  if (explicit) {
    const resolved = resolve(explicit);
    if (!existsSync(join(resolved, "package.json"))) {
      console.error(`patch-guard: --pi-root package.json not found: ${resolved}`);
      process.exit(1);
    }
    return resolved;
  }
  if (noDetectPi) return undefined;
  const candidates = [
    join(root, "pi-current", "node_modules", "@earendil-works", "pi-coding-agent"),
    join(root, "runtimes", "pi-1.4.0", "node_modules", "@earendil-works", "pi-coding-agent"),
  ];
  for (const candidate of candidates) {
    const pkgFile = join(candidate, "package.json");
    if (!existsSync(pkgFile)) continue;
    try {
      if (JSON.parse(readFileSync(pkgFile, "utf8")).version === "1.4.0") {
        return candidate;
      }
    } catch {
      // 忽略损坏候选目录，继续尝试下一个。
    }
  }
  return undefined;
}

function runInstaller(args) {
  const installer = join(root, "patches", "pi-runtime-control-1.4", "install.mjs");
  if (!existsSync(installer)) {
    console.error(`patch-guard: installer not found: ${installer}`);
    process.exit(1);
  }
  const result = spawnSync(process.execPath, [installer, ...args], {
    encoding: "utf8",
  });
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  return result.status ?? 1;
}

const piRoot = resolvePiRoot();
if (piRoot) {
  // 同步后立即自动重装自包含补丁并二次校验，确保核心与桥接哈希完整收口。
  const installStatus = runInstaller([
    "--pi-root",
    piRoot,
    "--bridge-root",
    target,
    "--backup-root",
    backupRoot,
  ]);
  if (installStatus !== 0) {
    console.error("patch-guard: failed to re-apply patches/pi-runtime-control-1.4 after sync");
    process.exit(installStatus);
  }
  const verifyStatus = runInstaller([
    "--pi-root",
    piRoot,
    "--bridge-root",
    target,
    "--verify",
  ]);
  if (verifyStatus !== 0) {
    console.error("patch-guard: post-sync --verify failed");
    process.exit(verifyStatus);
  }
  console.log("patch-guard: OK (re-applied and verified)");
} else {
  // 未提供 --pi-root 且未探测到本地 Pi 1.4.0：只做桥接哈希校验，漂移即非零退出，绝不静默吞错。
  const verifyStatus = runInstaller([
    "--bridge-only",
    "--bridge-root",
    target,
    "--verify",
  ]);
  if (verifyStatus !== 0) {
    console.error(
      "patch-guard: bridge patch drift detected after sync and --pi-root was not found; " +
        "pass --pi-root <pi-1.4.0-package-dir> or re-run patches/pi-runtime-control-1.4/install.mjs",
    );
    process.exit(verifyStatus);
  }
  console.log("patch-guard: OK (bridge verified)");
}
