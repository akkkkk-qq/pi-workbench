#!/usr/bin/env node
// ledger-cli.ts — L3 跨 Agent 只读工程账本共享 CLI（供主 Agent 与所有派发 Worker 直接调用）。
//
// 用法（默认读取 D:\Game\work-pi\.pi-agent-joye\memory-config.json，支持 PI_CODING_AGENT_DIR / OBELISK_HOME 覆盖）：
//   node .pi-agent-joye/scripts/ledger-cli.ts overview [--json]
//   node .pi-agent-joye/scripts/ledger-cli.ts search <关键词> [--source pi|claude|codex|...] [--limit 6] [--json]
//   node .pi-agent-joye/scripts/ledger-cli.ts files <路径片段> [--edits] [--source ...] [--limit 10] [--json]
//   node .pi-agent-joye/scripts/ledger-cli.ts failures [关键词] [--source ...] [--limit 8] [--json]
//   node .pi-agent-joye/scripts/ledger-cli.ts build [--json]
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { loadMemoryConfig } from "../lib/memory-runtime.ts";
import {
  buildObeliskLedger,
  formatFailuresText,
  formatFileTrailsText,
  formatOverviewText,
  formatSearchText,
  queryObeliskFailures,
  queryObeliskFileTrails,
  queryObeliskOverview,
  queryObeliskSearch,
} from "../lib/obelisk-ledger.ts";

// 当外部 Worker（如 Claude Code / Codex）在未设 PI_CODING_AGENT_DIR 时直接调用本脚本，
// 自动按脚本自身位置推导本仓库的 .pi-agent-joye 目录，避免错落到 ~/.pi/agent。
if (!process.env.PI_CODING_AGENT_DIR) {
  const scriptDir = dirname(fileURLToPath(import.meta.url));
  process.env.PI_CODING_AGENT_DIR = dirname(scriptDir);
}

function parseFlags(argv: string[]): {
  positional: string[];
  source?: string;
  limit?: number;
  edits: boolean;
  json: boolean;
} {
  const positional: string[] = [];
  let source: string | undefined;
  let limit: number | undefined;
  let edits = false;
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") { json = true; continue; }
    if (a === "--edits") { edits = true; continue; }
    if (a === "--source" && i + 1 < argv.length) { source = argv[++i]; continue; }
    if (a === "--limit" && i + 1 < argv.length) { limit = Number(argv[++i]); continue; }
    positional.push(a);
  }
  return { positional, source, limit, edits, json };
}

function usage(): string {
  return [
    "用法: node .pi-agent-joye/scripts/ledger-cli.ts <command> [args] [options]",
    "  overview                      查看跨 Agent 工程账本总览",
    "  search <关键词>               跨 Agent 全文检索（Pi/Claude/Codex/Antigravity 等）",
    "  files <路径片段> [--edits]     Windows 路径归一化文件轨迹查询",
    "  failures [关键词]             跨 Agent 历史报错账本与后续线索",
    "  build                         全量重建或初始化 Obelisk 索引库",
    "选项: --source <agent>  --limit <N>  --edits  --json",
  ].join("\n");
}

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === "-h" || cmd === "--help") {
    console.log(usage());
    return;
  }
  const cfg = loadMemoryConfig();
  const flags = parseFlags(rest);
  const queryText = flags.positional.join(" ").trim();

  if (cmd === "overview") {
    const res = await queryObeliskOverview(cfg);
    if (!res.ok || !res.data) {
      console.error(flags.json ? JSON.stringify(res) : `查询失败 (${res.errorClass}): ${res.error}`);
      process.exit(1);
    }
    console.log(flags.json ? JSON.stringify(res.data, null, 2) : formatOverviewText(res.data));
    return;
  }

  if (cmd === "search") {
    if (!queryText) {
      console.error("缺少检索关键词。\n" + usage());
      process.exit(2);
    }
    const res = await queryObeliskSearch(cfg, { query: queryText, source: flags.source, limit: flags.limit });
    if (!res.ok || !res.data) {
      console.error(flags.json ? JSON.stringify(res) : `检索失败 (${res.errorClass}): ${res.error}`);
      process.exit(1);
    }
    console.log(flags.json ? JSON.stringify(res.data, null, 2) : formatSearchText(queryText, res.data));
    return;
  }

  if (cmd === "files") {
    if (!queryText) {
      console.error("缺少文件路径片段。\n" + usage());
      process.exit(2);
    }
    const res = await queryObeliskFileTrails(cfg, {
      filePath: queryText,
      source: flags.source,
      editsOnly: flags.edits,
      limit: flags.limit,
    });
    if (!res.ok || !res.data) {
      console.error(flags.json ? JSON.stringify(res) : `文件轨迹查询失败 (${res.errorClass}): ${res.error}`);
      process.exit(1);
    }
    console.log(flags.json ? JSON.stringify(res.data, null, 2) : formatFileTrailsText(queryText, res.data));
    return;
  }

  if (cmd === "failures") {
    const res = await queryObeliskFailures(cfg, { query: queryText || undefined, source: flags.source, limit: flags.limit });
    if (!res.ok || !res.data) {
      console.error(flags.json ? JSON.stringify(res) : `报错账本查询失败 (${res.errorClass}): ${res.error}`);
      process.exit(1);
    }
    console.log(flags.json ? JSON.stringify(res.data, null, 2) : formatFailuresText(queryText || undefined, res.data));
    return;
  }

  if (cmd === "build") {
    const res = await buildObeliskLedger(cfg);
    if (!res.ok || !res.data) {
      console.error(flags.json ? JSON.stringify(res) : `建库失败 (${res.errorClass}): ${res.error}`);
      process.exit(1);
    }
    const mb = (res.data.dbBytes / (1024 * 1024)).toFixed(1);
    console.log(
      flags.json
        ? JSON.stringify({ ...res.data, durationMs: res.durationMs }, null, 2)
        : `建库完成: ${res.data.db}（${mb} MB，耗时 ${res.durationMs}ms）`,
    );
    return;
  }

  console.error(`未知子命令: ${cmd}\n` + usage());
  process.exit(2);
}

void main();
