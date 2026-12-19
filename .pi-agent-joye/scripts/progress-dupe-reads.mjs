#!/usr/bin/env node
// progress-dupe-reads — 统计会话里「同一文件被反复读取」的路径，用于评估进展文件实验。
//
// 动机：主会话压缩（context-budget.json triggerTokens=262144）后，若没有进展文件，
// 主 Agent 往往重读同一批文件来重建上下文。这里的「重复读取」定义为：
// 同一路径在**没有被写入（edit/write）打断的连续阅读段内**被读取 ≥3 次。
// 段的意义：改过文件之后再看一遍是正常的，不算重复调查。
//
// 数据来源：Pi 会话 jsonl（.pi-agent-joye/sessions/<cwd-slug>/*.jsonl）里的 toolCall 块。
// 只统计 read 工具与 bash 命令里出现的文件路径；bash 里的动态路径（变量、通配符）会漏，
// 所以这是**下限估算**，结论要人工判断，不能当验收证据。
//
// 用法：
//   node .pi-agent-joye/scripts/progress-dupe-reads.mjs                  # 今天
//   node .pi-agent-joye/scripts/progress-dupe-reads.mjs --date 2026-11-27
//   node .pi-agent-joye/scripts/progress-dupe-reads.mjs --file <会话.jsonl> --top 20
//   node .pi-agent-joye/scripts/progress-dupe-reads.mjs --min 2          # 阈值（默认 3）

import { readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const piDir = process.env.PI_CODING_AGENT_DIR || resolve(scriptDir, "..");

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const minHits = Number(arg("min", "3"));
const topN = Number(arg("top", "15"));
const onlyFile = arg("file", "");
const dateArg = arg("date", "");

function localDate(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function collectSessionFiles() {
  if (onlyFile) return [resolve(onlyFile)];
  const root = join(piDir, "sessions");
  const want = dateArg || localDate(Date.now());
  const out = [];
  let dirents = [];
  try {
    dirents = readdirSync(root, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const d of dirents) {
    if (!d.isDirectory()) continue;
    const dir = join(root, d.name);
    let files = [];
    try {
      files = readdirSync(dir).filter((f) => f.endsWith(".jsonl"));
    } catch {
      continue;
    }
    for (const f of files) {
      const full = join(dir, f);
      try {
        if (localDate(statSync(full).mtimeMs) === want) out.push(full);
      } catch {
        // 单文件 stat 失败不影响其余
      }
    }
  }
  return out;
}

// 从 bash 命令里抠出文件路径。刻意保守：只认带已知扩展名的 token。
const PATH_RE = /(?:[A-Za-z]:)?[\\/\w.@\-]+\.(?:ts|tsx|mts|mjs|js|json|jsonl|md|ps1|py|html|txt|log|csv|yml|yaml)\b/g;

function normalizePath(p) {
  let s = String(p).replace(/\\/g, "/").trim();
  if (!s) return s;
  const m = s.match(/^([A-Za-z]):\//);
  if (m) s = `${m[1].toLowerCase()}:${s.slice(2)}`;
  return s;
}

// 命令里常见的 `W=/d/Game/x` + `$W/file.md` 会让路径抠不出来，先把简单赋值展开一次。
// 只处理单层、无引号的绝对路径赋值；复杂 shell 仍然会漏（下限估算）。
function expandShellVars(command) {
  const vars = new Map();
  for (const m of command.matchAll(/(?:^|\n)\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=([\/\w.\-]+)/g)) {
    vars.set(m[1], m[2]);
  }
  let out = command;
  for (const [k, v] of vars) {
    out = out.split(`\${${k}}`).join(v).split(`$${k}`).join(v);
  }
  return out;
}

function eventsFrom(file) {
  const events = [];
  let raw;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return events;
  }
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    if (rec?.type !== "message") continue;
    const content = rec.message?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (!block || block.type !== "toolCall") continue;
      const name = block.name;
      const args = block.arguments || {};
      if (name === "read" && typeof args.path === "string") {
        events.push({ kind: "read", path: normalizePath(args.path) });
      } else if ((name === "edit" || name === "write") && typeof args.path === "string") {
        events.push({ kind: "write", path: normalizePath(args.path) });
      } else if (name === "bash" && typeof args.command === "string") {
        const found = new Set();
        for (const m of expandShellVars(args.command).matchAll(PATH_RE)) found.add(normalizePath(m[0]));
        for (const p of found) events.push({ kind: "read", path: p });
      }
    }
  }
  return events;
}

function analyze(files) {
  const perPath = new Map(); // path -> { segment, hits:[segment...], readCount, writes }
  for (const file of files) {
    const events = eventsFrom(file);
    const seg = new Map(); // 单会话内的段号，避免跨会话串号
    for (const ev of events) {
      if (!ev.path) continue;
      const cur = seg.get(ev.path) || 0;
      const entry = perPath.get(ev.path) || { reads: 0, writes: 0, perSegment: new Map() };
      if (ev.kind === "write") {
        entry.writes += 1;
        seg.set(ev.path, cur + 1);
      } else {
        entry.reads += 1;
        entry.perSegment.set(cur, (entry.perSegment.get(cur) || 0) + 1);
      }
      perPath.set(ev.path, entry);
    }
  }
  const rows = [];
  for (const [path, e] of perPath) {
    const maxInSegment = Math.max(0, ...e.perSegment.values());
    if (maxInSegment >= minHits) rows.push({ path, reads: e.reads, writes: e.writes, maxInSegment });
  }
  rows.sort((a, b) => b.maxInSegment - a.maxInSegment || b.reads - a.reads);
  return rows;
}

const files = collectSessionFiles();
if (!files.length) {
  console.log("没有找到匹配的会话文件（检查 --date / PI_CODING_AGENT_DIR）。");
  process.exit(0);
}
const rows = analyze(files);
console.log(`会话文件 ${files.length} 个；判定阈值：同一路径在未被打断的阅读段内读取 ≥${minHits} 次`);
if (!rows.length) {
  console.log("未发现达到阈值的重复读取。");
} else {
  console.log("");
  console.log("reads  段内最多  写入  路径");
  for (const r of rows.slice(0, topN)) {
    console.log(`${String(r.reads).padEnd(6)}${String(r.maxInSegment).padEnd(10)}${String(r.writes).padEnd(6)}${r.path}`);
  }
  console.log("");
  console.log(`合计 ${rows.length} 个路径达到阈值（只作线索，需人工判断是否是重复调查）。`);
}
