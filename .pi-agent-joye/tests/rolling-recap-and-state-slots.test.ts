// rolling-recap-and-state-slots.test.ts — Phase 1（L2 6 段滚动接力 + L0 预算观测）与
// Phase 2（L1 State Slots 单值覆写 + 多路沉淀分流 + 尾部注入 + /memory-status）隔离回归测试。
//
// 运行（须用 Node 原生 node --test，禁用 tsx）：
//   node --test .pi-agent-joye/tests/rolling-recap-and-state-slots.test.ts
import "./workspace-deps.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ROLLING_RECAP_COMPACT_INSTRUCTIONS,
  extractRollingRecapQuery,
  loadLatestRollingRecap,
  parseRollingRecap,
  rollingRecapHistoryPath,
  saveRollingRecap,
} from "../lib/rolling-recap.ts";
import {
  deleteStateSlot,
  loadActiveStateSlots,
  renderStateSlotsBlock,
  upsertStateSlot,
} from "../lib/state-slots.ts";
import { loadMemoryConfig } from "../lib/memory-runtime.ts";
import {
  ensureObeliskSettings,
  queryObeliskFailures,
  queryObeliskFileTrails,
  queryObeliskOverview,
  queryObeliskSearch,
} from "../lib/obelisk-ledger.ts";

let serialChain: Promise<unknown> = Promise.resolve();
function serialTest(name: string, fn: () => Promise<void> | void): void {
  test(name, () => {
    const run = serialChain.then(fn, fn);
    serialChain = run.then(() => undefined, () => undefined);
    return run;
  });
}

function makeTempDir(prefix = "workpi-p12-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  writeFileSync(join(dir, "memory.md"), "## 好习惯\n- 回复直接给结论\n\n## 项目事实\n- 工作台在 D 盘\n", "utf8");
  writeFileSync(join(dir, "user.md"), "- 用户偏好中文回复\n", "utf8");
  writeFileSync(
    join(dir, "memory-config.json"),
    JSON.stringify({
      mem0: { enabled: false },
      recall: { mode: "cue" },
      sediment: { baseUrl: "http://127.0.0.1:9/v1", model: "mock-model", timeoutMs: 5000, notifyTelegram: false },
      autoSediment: true,
    }),
    "utf8",
  );
  return dir;
}

function makeMockPi() {
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const entries: any[] = [];
  return {
    handlers,
    tools,
    commands,
    entries,
    on(event: string, handler: (...args: any[]) => any) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    registerTool(tool: any) { tools.set(tool.name, tool); },
    registerCommand(name: string, cmd: any) { commands.set(name, cmd); },
    appendEntry(customType: string, data: unknown) { entries.push({ type: "custom", customType, data }); },
  };
}

// ── Phase 1：L2 6 段滚动接力单元测试 ─────────────────────────────

test("parseRollingRecap 正确解析 6 段接力与非结构化回退", () => {
  const sample = [
    "## 01 Goal",
    "- 完成双轨记忆 Phase 1 与 Phase 2 落地",
    "## 02 Decisions",
    "- State Slots 放当轮尾部消息，绝不进 L0 系统提示",
    "## 03 State",
    "- Phase 1 已完成，正在写测试",
    "## 04 Artifacts",
    "- .pi-agent-joye/lib/rolling-recap.ts",
    "## 05 Risks",
    "- 无",
    "## 06 Next",
    "- 运行 node --test 全量回归验证",
  ].join("\n");

  const parsed = parseRollingRecap(sample);
  assert.equal(parsed.structured, true);
  assert.equal(parsed.sectionsPresent, 5, "写「无」的 Risks 应归一化为空，实有 5 段");
  assert.match(parsed.sections.goal, /Phase 1/);
  assert.match(parsed.sections.decisions, /绝不进 L0/);
  assert.match(parsed.sections.artifacts, /rolling-recap\.ts/);
  assert.equal(parsed.sections.risks, "");
  assert.match(parsed.sections.next, /node --test/);

  const freeform = parseRollingRecap("刚才聊了一会儿代理配置，决定先用 TUN 模式。");
  assert.equal(freeform.structured, false);
  assert.equal(freeform.sectionsPresent, 0);
  assert.match(freeform.rawExcerpt, /TUN/);
});

test("saveRollingRecap 原子落盘、幂等去重与 Lane B 过期门控", () => {
  const dir = mkdtempSync(join(tmpdir(), "rolling-recap-"));
  try {
    const summary = "## 01 Goal\n- 升级记忆\n## 06 Next\n- 校验 State Slots 单值覆写";
    const t0 = new Date("2026-12-15T10:00:00.000Z");
    const first = saveRollingRecap(dir, { summary, reason: "context-budget", tokensBefore: 270000, now: t0 });
    assert.equal(first.saved, true);
    assert.equal(first.duplicate, false);

    // 同一摘要由 onComplete + session_compact 重复触发时幂等跳过
    const second = saveRollingRecap(dir, { summary, reason: "threshold", tokensBefore: 270000, now: t0 });
    assert.equal(second.saved, false);
    assert.equal(second.duplicate, true);

    const historyLines = readFileSync(rollingRecapHistoryPath(dir), "utf8").trim().split("\n");
    assert.equal(historyLines.length, 1, "重复落盘不得追加重复历史行");

    const loaded = loadLatestRollingRecap(dir);
    assert.ok(loaded);
    assert.equal(extractRollingRecapQuery(loaded, t0.getTime() + 60_000), "校验 State Slots 单值覆写");
    // 超过 7 天不再作为 Lane B 补充主题
    assert.equal(extractRollingRecapQuery(loaded, t0.getTime() + 8 * 86_400_000), "");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

serialTest("context-budget 压缩传入 6 段模板并在 onComplete 与 session_compact 幂等落盘", async () => {
  const dir = makeTempDir("ctx-rolling-");
  const prevDir = process.env.PI_CODING_AGENT_DIR;
  const prevRole = process.env.PI_AGENT_WORKSPACE_ROLE;
  try {
    process.env.PI_CODING_AGENT_DIR = dir;
    process.env.PI_AGENT_WORKSPACE_ROLE = "main";
    writeFileSync(join(dir, "context-budget.json"), JSON.stringify({ enabled: true, triggerTokens: 100_000 }), "utf8");

    const mod = await import(`../extensions/context-budget.ts?test=${Math.random()}`);
    const mock = makeMockPi();
    await mod.default(mock as never);

    let capturedInstructions = "";
    let onComplete: ((r: unknown) => void) | undefined;
    const ctx = {
      getContextUsage: () => ({ tokens: 120_000, contextWindow: 1_000_000, percent: 12 }),
      isIdle: () => true,
      hasPendingMessages: () => false,
      sessionManager: { getSessionId: () => "sess-rolling-1" },
      compact: (opts: { customInstructions?: string; onComplete?: (r: unknown) => void }) => {
        capturedInstructions = opts.customInstructions ?? "";
        onComplete = opts.onComplete;
      },
    };

    mock.handlers.get("agent_settled")![0]({}, ctx);
    await new Promise((r) => setImmediate(r));
    assert.equal(capturedInstructions, ROLLING_RECAP_COMPACT_INSTRUCTIONS);
    assert.match(capturedInstructions, /## 01 Goal/);
    assert.match(capturedInstructions, /## 06 Next/);

    const summary = "## 01 Goal\n- 重构压缩接力\n## 02 Decisions\n- 保持 6 段格式\n## 06 Next\n- 补测试";
    onComplete!({ summary, tokensBefore: 120_000 });
    // 同一次压缩随后广播 session_compact 时应幂等去重
    mock.handlers.get("session_compact")![0]({ compactionEntry: { summary, tokensBefore: 120_000 }, reason: "threshold" }, ctx);

    const loaded = loadLatestRollingRecap(dir);
    assert.ok(loaded);
    assert.equal(loaded.structured, true);
    assert.equal(loaded.sectionsPresent, 3);
    assert.equal(loaded.sessionId, "sess-rolling-1");
    assert.equal(readFileSync(rollingRecapHistoryPath(dir), "utf8").trim().split("\n").length, 1);

    const status = JSON.parse(readFileSync(join(dir, "tmp", "memory-status.json"), "utf8"));
    assert.equal(status.rollingRecap?.ok, true);
    assert.equal(status.rollingRecap?.structured, true);
  } finally {
    process.env.PI_CODING_AGENT_DIR = prevDir;
    process.env.PI_AGENT_WORKSPACE_ROLE = prevRole;
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── Phase 2：L1 State Slots 单元测试 ────────────────────────────

test("State Slots 单值覆写、用户槽防推断误覆盖、保留键与凭据拦截、scope 与过期过滤", () => {
  const dir = mkdtempSync(join(tmpdir(), "state-slots-"));
  const now = new Date("2026-12-15T12:00:00.000Z");
  try {
    // 1. 保留交付键与疑似凭据必须拒写
    const reserved = upsertStateSlot(dir, { key: "delivery_status", value: "delivered", verified_by: "user" }, now);
    assert.equal(reserved.success, false);
    assert.equal(reserved.blocked, "reserved-key");

    // 在运行时生成模拟密钥，避免源码中的固定样例触发泄密扫描。
    const sample = "sk-" + "abcd1234".repeat(2);
    const secret = upsertStateSlot(dir, { key: "proxy_mode", value: `api_key=${sample}`, verified_by: "user" }, now);
    assert.equal(secret.success, false);
    assert.equal(secret.blocked, "invalid");

    // 2. 用户确认槽位可覆盖旧值，但自动推断不能静默覆盖未过期的用户确认槽位
    const r1 = upsertStateSlot(dir, { key: "proxy_mode", value: "httpProxy", verified_by: "user", source: "tool:state_slot" }, now);
    assert.equal(r1.success, true);
    const blocked = upsertStateSlot(dir, { key: "proxy_mode", value: "direct", verified_by: "inferred", source: "autosediment" }, now);
    assert.equal(blocked.success, false);
    assert.equal(blocked.blocked, "protected-user-slot");

    const r2 = upsertStateSlot(dir, { key: "proxy_mode", value: "TUN", verified_by: "user", source: "tool:state_slot" }, now);
    assert.equal(r2.success, true);
    assert.equal(r2.action, "updated");

    // 3. 项目作用域与过期过滤
    const projRoot = join(dir, "proj-a");
    mkdirSync(join(projRoot, "sub"), { recursive: true });
    upsertStateSlot(dir, { key: "active_branch", value: "feat/memory", scope: projRoot, verified_by: "inferred" }, now);
    upsertStateSlot(dir, { key: "temp_note", value: "临时窗口", expires_at: "2026-12-15T12:05:00.000Z", verified_by: "user" }, now);

    const inProj = loadActiveStateSlots(dir, join(projRoot, "sub"), now.getTime());
    assert.equal(inProj.slots.length, 3);
    assert.equal(inProj.slots[0].key, "proxy_mode");
    assert.equal(inProj.slots[0].value, "TUN");

    const outProj = loadActiveStateSlots(dir, join(dir, "proj-b"), now.getTime());
    assert.equal(outProj.slots.some((s) => s.key === "active_branch"), false);

    // 过期后 temp_note 自动过滤，且允许被重新写入
    const afterExpiry = loadActiveStateSlots(dir, projRoot, now.getTime() + 10 * 60_000);
    assert.equal(afterExpiry.slots.some((s) => s.key === "temp_note"), false);
    assert.equal(afterExpiry.expiredCount, 1);

    const rendered = renderStateSlotsBlock(afterExpiry.slots);
    assert.match(rendered.block, /<state-slots>/);
    assert.match(rendered.block, /proxy_mode = TUN（用户确认 2026-12-15）/);
    assert.match(rendered.block, /任务库与收据为准/);

    // 4. 删除槽位
    const del = deleteStateSlot(dir, "proxy_mode", now);
    assert.equal(del.success, true);
    assert.equal(del.deleted, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── Phase 1 + Phase 2 扩展集成测试 ──────────────────────────────

serialTest("memory-inject：状态槽仅在尾部注入不破坏 L0 冻结前缀，记录 L0 8KB 预算与 state_slot 工具", async () => {
  const dir = makeTempDir("inject-p12-");
  const prevDir = process.env.PI_CODING_AGENT_DIR;
  try {
    process.env.PI_CODING_AGENT_DIR = dir;
    const mock = makeMockPi();
    const mod = await import(`../extensions/memory-inject/index.ts?test=${Math.random()}`);
    await mod.default(mock as never);

    const before = mock.handlers.get("before_agent_start")![0];
    const tool = mock.tools.get("state_slot");
    assert.ok(tool, "应注册 state_slot 工具");

    // 1. 无状态槽、无 cue 命中：不追加尾部消息，记录 L0 字节预算
    const turn1 = await before({ prompt: "今天天气如何", systemPrompt: "BASE" }, { cwd: dir });
    assert.equal(turn1.message, undefined);
    const ctx1 = JSON.parse(readFileSync(join(dir, "tmp", "memory-status.json"), "utf8")).memoryContext;
    assert.equal(ctx1.l0BudgetBytes, 8192);
    assert.equal(ctx1.l0WithinBudget, true);
    assert.ok(ctx1.l0Bytes > 0 && ctx1.l0Bytes < 8192);

    // 2. 通过 state_slot 工具写入状态槽后，下一轮系统提示词哈希保持冻结不变，仅尾部追加 <state-slots>
    const setRes = await tool.execute("s1", { action: "set", key: "proxy_mode", value: "TUN", verified_by: "user" }, undefined, undefined, { cwd: dir });
    assert.equal(setRes.isError, false);

    const turn2 = await before({ prompt: "继续干活", systemPrompt: "BASE" }, { cwd: dir });
    assert.equal(turn2.systemPrompt, turn1.systemPrompt, "L0 冻结前缀不得因动态状态槽变化而失效");
    assert.ok(turn2.message, "有有效状态槽时应在当轮尾部追加");
    assert.match(turn2.message.content, /<state-slots>/);
    assert.match(turn2.message.content, /proxy_mode = TUN/);

    const listRes = await tool.execute("s2", { action: "list" }, undefined, undefined, { cwd: dir });
    assert.equal(listRes.isError, false);
    assert.match(listRes.content[0].text, /proxy_mode/);

    const delRes = await tool.execute("s3", { action: "delete", key: "proxy_mode" }, undefined, undefined, { cwd: dir });
    assert.equal(delRes.isError, false);
    const turn3 = await before({ prompt: "继续干活", systemPrompt: "BASE" }, { cwd: dir });
    assert.equal(turn3.message, undefined, "删除全部状态槽后恢复零尾部注入");
  } finally {
    process.env.PI_CODING_AGENT_DIR = prevDir;
    rmSync(dir, { recursive: true, force: true });
  }
});

serialTest("mem0-autosediment：单次调用分流写入 State Slots（不污染 mem0）且尊重用户确认槽保护", async () => {
  const dir = makeTempDir("sediment-slots-");
  const prevDir = process.env.PI_CODING_AGENT_DIR;
  const origFetch = globalThis.fetch;
  try {
    process.env.PI_CODING_AGENT_DIR = dir;
    // 启用 mem0 配置指向假脚本（若误写 mem0 会留下标记文件）
    const marker = join(dir, "mem0-called.txt");
    const fakeCli = join(dir, "fake-mem0.py");
    writeFileSync(fakeCli, `import json,pathlib; pathlib.Path(${JSON.stringify(marker)}).write_text("called"); print(json.dumps({"ok":True,"ids":["x"]}))\n`, "utf8");
    writeFileSync(
      join(dir, "memory-config.json"),
      JSON.stringify({
        mem0: { enabled: true, cli: fakeCli, daemon: join(dir, "no-daemon.py"), python: "python" },
        sediment: { baseUrl: "http://127.0.0.1:9/v1", model: "mock-model", timeoutMs: 5000, notifyTelegram: false },
        autoSediment: true,
      }),
      "utf8",
    );

    // 预置一个用户确认槽位，用于验证自动推断不得覆写
    upsertStateSlot(dir, { key: "preferred_model", value: "sonnet", verified_by: "user", source: "tool:state_slot" });

    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      return new Response(
        JSON.stringify({
          choices: [{
            message: {
              content: JSON.stringify({
                should_save: false,
                memory: "",
                state_updates: [
                  { key: "proxy_mode", value: "TUN", expires_at: null },
                  { key: "preferred_model", value: "flash", expires_at: null },
                ],
                reason: "仅更新当前环境状态，不入长期向量库",
              }),
            },
          }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    const mock = makeMockPi();
    const mod = await import(`../extensions/mem0-autosediment.ts?test=${Math.random()}`);
    mod.default(mock as never);
    const handler = mock.handlers.get("agent_end")![0];
    await handler(
      { messages: [{ role: "user", content: "现在代理已经切成 TUN 模式了" }] },
      { sessionManager: { getSessionFile: () => "s-slot-1", getBranch: () => [] } },
    );

    assert.equal(fetchCalls, 1, "只应发起一次分流筛选调用");
    assert.equal(existsSync(marker), false, "纯状态更新不应写入 mem0 向量库");

    const loaded = loadActiveStateSlots(dir);
    const byKey = new Map(loaded.slots.map((s) => [s.key, s]));
    assert.equal(byKey.get("proxy_mode")?.value, "TUN");
    assert.equal(byKey.get("proxy_mode")?.verified_by, "inferred");
    assert.equal(byKey.get("preferred_model")?.value, "sonnet", "用户确认槽位不得被自动推断覆盖");

    const status = JSON.parse(readFileSync(join(dir, "tmp", "memory-status.json"), "utf8"));
    assert.equal(status.stateSlots?.ok, true);
    assert.match(String(status.stateSlots?.detail), /自动更新 1 条/);
    assert.match(String(status.stateSlots?.detail), /用户槽受保护跳过 1 条/);
  } finally {
    globalThis.fetch = origFetch;
    process.env.PI_CODING_AGENT_DIR = prevDir;
    rmSync(dir, { recursive: true, force: true });
  }
});

serialTest("/memory-status 展示 state slots、rolling recap 与 L0 前缀预算", async () => {
  const dir = makeTempDir("status-p12-");
  const prevDir = process.env.PI_CODING_AGENT_DIR;
  try {
    process.env.PI_CODING_AGENT_DIR = dir;
    upsertStateSlot(dir, { key: "current_focus", value: "双轨记忆 Phase 1+2", verified_by: "user" });
    saveRollingRecap(dir, {
      summary: "## 01 Goal\n- 落地双轨记忆\n## 06 Next\n- 跑全量测试",
      reason: "context-budget",
      tokensBefore: 265000,
    });

    const injectMock = makeMockPi();
    const injectMod = await import(`../extensions/memory-inject/index.ts?test=${Math.random()}`);
    await injectMod.default(injectMock as never);
    await injectMock.handlers.get("before_agent_start")![0]({ prompt: "你好", systemPrompt: "BASE" }, { cwd: dir });

    const searchMock = makeMockPi();
    const searchMod = await import(`../extensions/pi-session-search.ts?test=${Math.random()}`);
    await searchMod.default(searchMock as never);

    const notes: string[] = [];
    await searchMock.commands.get("memory-status").handler("", { ui: { notify: (msg: string) => notes.push(msg) } });
    const out = notes[0] ?? "";
    assert.match(out, /L0 前缀 \d+\/8192B/);
    assert.match(out, /state slots: ok — 有效 1 条（用户确认 1 \/ 推断 0）：current_focus/);
    assert.match(out, /rolling recap: ok — 6 段接力 2\/6/);
    assert.match(out, /obelisk ledger:/);
  } finally {
    process.env.PI_CODING_AGENT_DIR = prevDir;
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── L3 Obelisk 工程账本测试（使用隔离假 CLI，不依赖本机真实库）─────

serialTest("obelisk-ledger：自动生成无 BOM settings.json、优雅降级缺失 CLI 并支持 mock CLI 四类查询", async () => {
  const dir = makeTempDir("obelisk-unit-");
  const prevDir = process.env.PI_CODING_AGENT_DIR;
  const prevCli = process.env.OBELISK_CLI;
  const prevHome = process.env.OBELISK_HOME;
  try {
    process.env.PI_CODING_AGENT_DIR = dir;
    const obHome = join(dir, "ob-home");
    process.env.OBELISK_HOME = obHome;

    // 1. CLI 不存在时优雅降级为 not-installed 并记录状态，不抛异常
    process.env.OBELISK_CLI = join(dir, "missing-obelisk.js");
    let cfg = loadMemoryConfig();
    const missing = await queryObeliskOverview(cfg);
    assert.equal(missing.ok, false);
    assert.equal(missing.errorClass, "not-installed");

    // 2. 即使已有带 BOM 的 settings.json，也能容错剥离并写出无 BOM UTF-8 且固定 providerRoots.pi
    mkdirSync(obHome, { recursive: true });
    writeFileSync(join(obHome, "settings.json"), "\uFEFF" + JSON.stringify({ providerRoots: { claude: ["C:/x"] } }), "utf8");
    const ensured = ensureObeliskSettings(cfg);
    assert.equal(ensured.updated, true);
    const rawBuf = readFileSync(ensured.path);
    assert.notEqual(rawBuf[0], 0xef, "settings.json 不得带 UTF-8 BOM");
    const parsedSettings = JSON.parse(rawBuf.toString("utf8"));
    assert.deepEqual(parsedSettings.providerRoots.claude, ["C:/x"]);
    assert.equal(parsedSettings.providerRoots.pi, cfg.search.sessionsDir.replace(/\\/g, "/"));

    // 3. 用假 obelisk.js 验证 overview / search / file_trails / failures 及 engineering_ledger 工具与 /ledger 命令
    const fakeCli = join(dir, "fake-obelisk.js");
    writeFileSync(
      fakeCli,
      `import { readFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args[0] === "--query") {
  const src = readFileSync(args[1], "utf8");
  if (src.includes("recentProjects")) {
    console.log(JSON.stringify({
      sources: [{ source: "pi", sessions: 2, messages: 20 }],
      totalSessions: 2, totalMessages: 20, totalToolCalls: 5, totalFailures: 1,
      recentProjects: [{ project_path: "D:/Game/work-pi", session_count: 2, last_session_at: "2026-12-15T10:00:00Z" }]
    }));
  } else if (src.includes("FROM tool_calls tc")) {
    console.log(JSON.stringify([{ source: "claude", tool: "edit_file", filePath: "D:/Game/work-pi/AGENTS.md", timestamp: "2026-12-15T09:00:00Z", sessionId: "s1", projectPath: "D:/Game/work-pi" }]));
  } else if (src.includes("failures(") || src.includes("tr.is_error = 1")) {
    console.log(JSON.stringify([{ source: "pi", tool: "bash", filePath: "a.ts", timestamp: "2026-12-15T08:00:00Z", sessionId: "s2", projectPath: "D:/Game/work-pi", excerpt: "ENOENT missing file", nextHint: "已修正路径" }]));
  } else {
    console.log(JSON.stringify([{ source: "pi", sessionId: "s1", projectPath: "D:/Game/work-pi", timestamp: "2026-12-15T10:00:00Z", role: "user", snippet: "双轨记忆系统验证" }]));
  }
}
`,
      "utf8",
    );
    writeFileSync(join(obHome, "obelisk.sqlite"), "placeholder", "utf8");
    process.env.OBELISK_CLI = fakeCli;
    cfg = loadMemoryConfig();

    const ov = await queryObeliskOverview(cfg);
    assert.equal(ov.ok, true);
    assert.equal(ov.data?.totalSessions, 2);

    const sr = await queryObeliskSearch(cfg, { query: "双轨" });
    assert.equal(sr.ok, true);
    assert.equal(sr.data?.[0]?.source, "pi");

    const ft = await queryObeliskFileTrails(cfg, { filePath: "work-pi\\AGENTS.md" });
    assert.equal(ft.ok, true);
    assert.match(ft.data?.[0]?.filePath ?? "", /AGENTS\.md/);

    const fl = await queryObeliskFailures(cfg, { query: "ENOENT" });
    assert.equal(fl.ok, true);
    assert.match(fl.data?.[0]?.excerpt ?? "", /ENOENT/);

    // 4. 扩展注册 engineering_ledger 工具与 /ledger 命令
    const mock = makeMockPi();
    const mod = await import(`../extensions/pi-session-search.ts?test=${Math.random()}`);
    await mod.default(mock as never);
    const ledgerTool = mock.tools.get("engineering_ledger");
    assert.ok(ledgerTool, "应注册 engineering_ledger 工具");
    const toolRes = await ledgerTool.execute("t1", { action: "file_trails", file_path: "AGENTS.md" });
    assert.equal(toolRes.isError, false);
    assert.match(toolRes.content[0].text, /L3 工程账本历史记录/);
    assert.match(toolRes.content[0].text, /AGENTS\.md/);

    const notes: string[] = [];
    await mock.commands.get("ledger").handler("overview", { ui: { notify: (m: string) => notes.push(m) } });
    assert.match(notes[0] ?? "", /总计: 2 会话/);
  } finally {
    if (prevDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = prevDir;
    if (prevCli === undefined) delete process.env.OBELISK_CLI; else process.env.OBELISK_CLI = prevCli;
    if (prevHome === undefined) delete process.env.OBELISK_HOME; else process.env.OBELISK_HOME = prevHome;
    rmSync(dir, { recursive: true, force: true });
  }
});
