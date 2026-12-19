// memory-extensions.test.ts — 记忆子系统 TS 扩展层集成测试（mock pi API）。
//
// 直接加载真实扩展文件（.pi-agent-joye/extensions/*），用 mock ExtensionAPI 捕获
// 注册的 tool/command/event，然后驱动它们执行真实的受控 Python 调用与格式化逻辑，
// 断言：
//   - session_search 工具输出含历史免责声明、session ID、cwd、源文件路径、上下文片段
//   - /pi-search 命令通过 ui.notify 返回结果
//   - /memory-status 展示 static/recap/session index/mem0 四个子系统，mem0 为 degraded
//   - memory-inject 注入 <memory>（含 memory.md/user.md），并在 before_agent_start 每轮自动
//     双 Lane 召回：普通消息（含「你好」）触发 Lane A；recap 不同则尝试 Lane B；无本地
//     记忆文件仍召回；超时/解释器缺失降级不阻断、不伪造；Lane B 失败保留 Lane A；状态可见
//   - 显式 memory_search 工具 / /memory-search 命令补查入口保留
//   - session-recap 落盘 recap 行，且同一 (session, recap) 不重复写入
//   - probe/recall 共用预算，静态与语义记忆独立注入，状态拆分，CLI 错误脱敏
//   - add/search/delete 严格验证退出码、JSON、ok 与有效结果
//
// 运行（Node ≥22.18 原生 TS type-stripping；原生 ESM 按含 query 的 URL 缓存模块实例，
// ?test=N 才能保证每次加载得到全新实例。不要用 tsx 运行本文件：tsx 的解析器忽略 query，
// 所有 loadExt 会共享首个实例——FILES/RECAPS_DIR/probeCache 固化在第一个测试的目录上，
// 造成跨测试污染（症状：静态文件"消失"、probe 秒回缓存、recap 写入绕过占位文件））:
//   node --test .pi-agent-joye/tests/memory-extensions.test.ts
import "./workspace-deps.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { applyMemoryMigration, previewMemoryMigration } from "../lib/memory-migration.ts";

serialTest("分类记忆在实际 Pi 会话恢复后滤掉到期和被纠正的工具正文", async () => {
  const dir = makeTemp();
  process.env.PI_CODING_AGENT_DIR = dir;
  const configPath = join(dir, "memory-config.json");
  const config = JSON.parse(readFileSync(configPath, "utf8"));
  config.mem0.enabled = false;
  config.recall.mode = "on-demand";
  writeFileSync(configPath, JSON.stringify(config));
  const mock = makeMockPi();
  const clock = Date.now;
  try {
    await loadExt("extensions/memory-inject/index.ts", mock);
    const before = mock.handlers.get("before_agent_start")![0];
    const end = mock.handlers.get("agent_end")![0];
    const event = { prompt: "继续", systemPrompt: "BASE" };
    const ctx = { cwd: dir };
    const oldSnapshot = await before(event, ctx);
    await end({}, ctx);
    assert.match(oldSnapshot.systemPrompt, /中文回复/);
    applyMemoryMigration(dir, previewMemoryMigration(dir).plan_id);
    const memory = mock.tools.get("memory");
    const lookup = mock.tools.get("memory_lookup");
    const uptime = { type: "reference", id: "test-window", title: "试用窗口", content: "北区蓝门临时开放。" };
    const feedback = { type: "feedback", id: "output-order", title: "报告格式", content: "报告先写详尽背景。", verified_by: "user" };
    const expires = clock() + 60_000;
    assert.equal((await memory.execute("add", { action: "add", ...uptime, expires_at: new Date(expires).toISOString() }, undefined, undefined, ctx)).isError, false);
    assert.equal((await memory.execute("add", { action: "add", ...feedback }, undefined, undefined, ctx)).isError, false);
    assert.doesNotMatch((await before(event, ctx)).systemPrompt, /北区蓝门/);
    await end({}, ctx);
    const window = await lookup.execute("lookup1", { id: uptime.id }, undefined, undefined, ctx);
    const oldFeedback = await lookup.execute("lookup2", { query: "报告格式" }, undefined, undefined, ctx);
    assert.match(window.content[0].text, /北区蓝门/);
    assert.match(oldFeedback.content[0].text, /详尽背景/);
    assert.equal(mock.handlers.get("context")![0]({ messages: [{ role: "toolResult", toolName: "memory_lookup", ...window }] }, ctx), undefined);

    const { SessionManager, convertToLlm } = await import("@earendil-works/pi-coding-agent");
    const session = SessionManager.create(dir, join(dir, "recorded-session"));
    session.appendMessage({ role: "user", content: "请检查窗口和报告格式", timestamp: clock() });
    for (const [toolCallId, result] of [["lookup1", window], ["lookup2", oldFeedback]]) {
      session.appendMessage({ role: "toolResult", toolName: "memory_lookup", toolCallId, ...result, isError: false, timestamp: clock() });
    }
    const sessionFile = session.getSessionFile()!;
    const oldTranscript = readFileSync(sessionFile, "utf8");
    assert.match(oldTranscript, /北区蓝门/);
    const edited = await memory.execute("correct", {
      action: "replace", id: feedback.id, expected_revision: oldFeedback.details.refs[0].revision,
      content: "报告先给结论，后附简短背景。", verified_by: "user",
    }, undefined, undefined, ctx);
    assert.equal(edited.isError, false);
    assert.doesNotMatch(edited.content[0].text, /详尽背景|先给结论/);
    Date.now = () => expires;
    const resumed = makeMockPi();
    await loadExt("extensions/memory-inject/index.ts", resumed);
    const restored = SessionManager.open(sessionFile);
    resumed.handlers.get("session_start")![0]({ reason: "resume" }, { sessionManager: { getEntries: () => mock.entries } });
    const turn = await resumed.handlers.get("before_agent_start")![0](event, ctx);
    assert.match(turn.systemPrompt, /报告先给结论/);
    assert.doesNotMatch(turn.systemPrompt, /详尽背景|北区蓝门/);
    const filtered = resumed.handlers.get("context")![0]({ messages: restored.buildSessionContext().messages }, ctx);
    const modelContext = JSON.stringify(convertToLlm(filtered.messages));
    assert.match(modelContext, /已过期、撤销、修订/);
    assert.doesNotMatch(modelContext, /详尽背景|北区蓝门/);
    assert.equal(readFileSync(sessionFile, "utf8"), oldTranscript);
    const missing = await resumed.tools.get("memory_lookup").execute("after", { id: uptime.id }, undefined, undefined, ctx);
    assert.match(missing.content[0].text, /未找到当前有效/);
  } finally { Date.now = clock; rmSync(dir, { recursive: true, force: true }); }
});

const PI_AGENT = dirname(dirname(fileURLToPath(import.meta.url))); // …/.pi-agent-joye
const REPO = dirname(PI_AGENT);
// 在清理隔离环境变量之前捕获外部指定的 Python（如 CI 中的 PI_SEARCH_PYTHON），
// 否则自动从 PATH / Windows 常见安装位置探测，避免写死开发机绝对路径。
const ENV_SEARCH_PYTHON = process.env.PI_SEARCH_PYTHON?.trim();

function resolveTestPython(preferred?: string): string {
  if (preferred) return preferred;
  for (const [cmd, prefixArgs] of [["python", []], ["python3", []], ["py", ["-3"]]] as const) {
    const probed = spawnSync(cmd, [...prefixArgs, "-c", "import sys; print(sys.executable)"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 5_000,
    });
    const exe = probed.status === 0 ? probed.stdout.trim().split(/\r?\n/).pop()?.trim() : "";
    if (exe && existsSync(exe)) return exe;
  }
  const installRoots = [
    process.env.ProgramFiles,
    process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, "Programs", "Python") : undefined,
    join(homedir(), "AppData", "Local", "Programs", "Python"),
  ].filter((root): root is string => Boolean(root));
  for (const root of installRoots) {
    for (const ver of ["Python312", "Python313", "Python311", "Python314"]) {
      const candidate = join(root, ver, "python.exe");
      if (existsSync(candidate)) return candidate;
    }
  }
  return "python";
}

const PY = resolveTestPython(ENV_SEARCH_PYTHON);
const SEARCH_PY = join(PI_AGENT, "scripts", "pi-search.py");
const MEM0_PY = join(PI_AGENT, "scripts", "mem0-cli.py");

// 环境隔离：清掉可能覆盖 memory-config.json 的环境变量（loadMemoryConfig 中 env 优先级最高），
// 保证测试只受 PI_CODING_AGENT_DIR + temp 配置文件控制。
for (const k of [
  "PI_SESSIONS_DIR", "PI_SEARCH_DB", "PI_SEARCH_PYTHON", "PI_SEARCH_SCRIPT",
  "MEM0_PYTHON", "MEM0_CLI", "MEM0_CONFIG", "MEM0_USER_ID", "MEM0_DATA_DIR", "MEM0_DISABLED",
  "TYPESAFE_API_KEY", "AI_GATEWAY_API_KEY", "JEV_RECALL_GATE_MODE", "JEV_RECALL_GATE_TIMEOUT_MS", "JEV_RECALL_GATE_PROVIDER",
  "WORKPI_MEMORY_TELEGRAM_NOTIFY", "WORKPI_RECAP_PROMPT",
]) delete process.env[k];

serialTest("召回对照：原词漏检时扩展词命中，原命中与来源保留；失败回退", async () => {
  const dir = makeTemp();
  process.env.PI_CODING_AGENT_DIR = dir;
  seedSession(dir, "comment-language", "D:/Game/demo", "以后的代码注释都用中文");
  const mock = makeMockPi();
  await loadExt("extensions/pi-session-search.ts", mock);
  const tool = mock.tools.get("session_search");
  let calls = 0;
  const ctx: any = { model: { id: "test-model" }, modelRegistry: {
    complete: async (_model: unknown, request: any) => {
      calls++;
      assert.match(request.messages[0].content, /中文注释/);
      return { content: [{ type: "text", text: '["代码注释","注释","中文"]' }] };
    }
  }};
  try {
    const before = await tool.execute("before", { query: "中文注释", expand: false }, undefined, undefined, ctx);
    assert.match(before.content[0].text, /无匹配/);
    assert.equal(calls, 0);
    const after = await tool.execute("after", { query: "中文注释" }, undefined, undefined, ctx);
    assert.match(after.content[0].text, /comment-language/);
    assert.match(after.content[0].text, /源文件/);
    assert.match(after.content[0].text, /查询扩展/);
    const exact = await tool.execute("exact", { query: "代码注释" }, undefined, undefined, {});
    assert.match(exact.content[0].text, /comment-language/);
    ctx.modelRegistry.complete = async () => { throw Error("offline"); };
    const fallback = await tool.execute("fallback", { query: "代码注释" }, undefined, undefined, ctx);
    assert.match(fallback.content[0].text, /comment-language/);
    assert.match(fallback.content[0].text, /扩展.*不可用/);
    ctx.modelRegistry.complete = async () => ({ content: [{ type: "text", text: '{"bad":"shape"}' }] });
    const malformed = await tool.execute("bad", { query: "代码注释" }, undefined, undefined, ctx);
    assert.match(malformed.content[0].text, /comment-language/);
    assert.match(malformed.content[0].text, /扩展.*不可用/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

serialTest("沉淀对照：确认前缀不吞掉稳定偏好，纯确认仍跳过", async () => {
  const dir = makeTemp();
  process.env.PI_CODING_AGENT_DIR = dir;
  const { cli, log } = writeAutosedCli(dir, '{"ok":true,"ids":["preference"]}');
  configureMem0(dir, cli);
  const mock = makeMockPi();
  await loadExt("extensions/mem0-autosediment.ts", mock);
  const handler = mock.handlers.get("agent_end")![0];
  const { ctx, calls, systems, restore } = agentEndCtx({ should_save: true, memory: "用户要求代码注释使用中文。", reason: "稳定偏好" });
  try {
    await handler({ messages: [{ role: "user", content: "好的，以后所有代码注释都用中文" }] }, ctx);
    assert.equal(calls.length, 1);
    assert.match(systems[0], /当前日期：\d{4}-\d{2}-\d{2}/, "筛选提示应带上当天日期，避免模型编造日期");
    assert.equal(readAutosedLog(log).length, 1);
    await handler({ messages: [{ role: "user", content: "好的！" }] }, ctx);
    assert.equal(calls.length, 1);
  } finally { restore(); rmSync(dir, { recursive: true, force: true }); }
});

serialTest("沉淀补上下文：明确采纳长期方案带上前文，助手结果不独立入库", async () => {
  const dir = makeTemp();
  process.env.PI_CODING_AGENT_DIR = dir;
  const { cli, log } = writeAutosedCli(dir, '{"ok":true,"ids":["decision"]}');
  configureMem0(dir, cli);
  const mock = makeMockPi();
  await loadExt("extensions/mem0-autosediment.ts", mock);
  const handler = mock.handlers.get("agent_end")![0];
  const { ctx, calls, restore } = agentEndCtx({ should_save: true, memory: "用户决定以后统一使用参数数组启动进程，以避免路径转义问题。", reason: "已确认决定" });
  ctx.sessionManager.getBranch = () => [
    { type: "message", message: { role: "assistant", content: "建议以后使用旧方案。" } },
    { type: "message", message: { role: "user", content: "好的，就按这个方案" } },
    { type: "message", message: { role: "assistant", content: [{ type: "text", text: "建议以后统一使用参数数组启动进程，因为能避免 Windows 路径转义问题。" }] } },
    { type: "message", message: { role: "user", content: "好的，就按这个方案" } },
  ];
  try {
    await handler({ messages: [{ role: "user", content: "好的，就按这个方案" }] }, ctx);
    assert.equal(calls.length, 1);
    assert.match(calls[0], /参数数组/);
    assert.match(calls[0], /路径转义/);
    assert.doesNotMatch(calls[0], /旧方案/);
    await handler({ messages: [{ role: "assistant", content: "用户喜欢红色" }] }, ctx);
    assert.equal(calls.length, 1);
    assert.equal(readAutosedLog(log).length, 1);
  } finally { restore(); rmSync(dir, { recursive: true, force: true }); }
});

// ── 串行调度 ─────────────────────────────────────────────────
serialTest("默认自动模式同步记忆快照，新增记忆只进入系统提示一次并启用沉淀", async () => {
  const dir = makeTemp();
  process.env.PI_CODING_AGENT_DIR = dir;
  const path = join(dir, "memory-config.json");
  const config = JSON.parse(readFileSync(path, "utf8"));
  delete config.recall.mode;
  delete config.autoSediment;
  config.mem0.enabled = false;
  writeFileSync(path, JSON.stringify(config));
  const mock = makeMockPi();
  await loadExt("extensions/memory-inject/index.ts", mock);
  try {
    const before = mock.handlers.get("before_agent_start")![0];
    assert.match((await before({ prompt: "继续", systemPrompt: "BASE" }, {})).systemPrompt, /中文回复/);
    await mock.tools.get("memory").execute("save", { action: "add", target: "user", content: "代码注释使用中文。" });
    const updated = await before({ prompt: "继续", systemPrompt: "BASE" }, {});
    assert.match(updated.systemPrompt, /代码注释使用中文/);
    assert.equal(updated.message, undefined, "无召回时不重复追加快照消息");
    const stable = await before({ prompt: "继续", systemPrompt: "BASE" }, {});
    assert.equal(stable.systemPrompt, updated.systemPrompt, "同一内容不再变化系统提示");
    assert.equal(stable.message, undefined, "后续回合不再重复注入完整记忆");
    const runtime = await import("../lib/memory-runtime.ts");
    assert.equal(runtime.loadMemoryConfig().recall.mode, "automatic");
    assert.equal(runtime.loadMemoryConfig().autoSediment, true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
// 本文件用 process.env.PI_CODING_AGENT_DIR 做逐测试隔离（扩展在模块评估/注册时读取它并
// 固化 FILES/RECAPS_DIR/配置），测试绝不能交错执行：若 import 等待期间 env 被其他测试
// 改写，会交叉污染（症状：静态文件"消失"、probe 立即命中缓存、recap 写入绕过占位文件）。
// node --test 顶层测试目前默认串行；这里显式强制串行，运行器默认变化时也不受影响。
let tail: Promise<void> = Promise.resolve();
function serialTest(name: string, fn: () => void | Promise<void>): void {
  test(name, () => {
    const run = tail.then(() => fn());
    tail = run.then(() => undefined, () => undefined);
    return run;
  });
}

function makeTemp(): string {
  const dir = join(tmpdir(), `pi-memtest-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(join(dir, "sessions", "--D--Game-work-pi--"), { recursive: true });
  mkdirSync(join(dir, "recaps"), { recursive: true });
  writeFileSync(join(dir, "memory.md"), "# Memory\n\n## 好习惯\n- 交付前先自测\n\n事实：工作台在 D 盘。\n", "utf8");
  writeFileSync(join(dir, "user.md"), "# User Profile\n\n用户偏好中文回复。\n", "utf8");
  // 受控配置：search 用真实 python + 真实脚本，指向 temp 的 sessions/db；
  // mem0 指向不存在的解释器 → 强制 degraded（验证降级路径，不触网）。
  writeFileSync(join(dir, "memory-config.json"), JSON.stringify({
    search: { python: PY, script: SEARCH_PY, sessionsDir: join(dir, "sessions"), dbPath: join(dir, "session-search", "index.db"), indexTimeoutMs: 60000, searchTimeoutMs: 20000 },
    mem0: { enabled: true, python: join(dir, "no-such-python.exe"), cli: MEM0_PY, userId: "qwe", timeoutMs: 4000 },
    autoSediment: true,
    recall: { mode: "automatic", budgetMs: 5000, maxItems: 8, maxItemChars: 200, maxTotalChars: 1200 },
  }), "utf8");
  return dir;
}

function writeFakeMem0(dir: string, source: string): string {
  const script = join(dir, "fake-mem0.py");
  writeFileSync(script, source, "utf8");
  return script;
}

function configureMem0(dir: string, cli: string, budgetMs = 1500): void {
  const cfg = JSON.parse(readFileSync(join(dir, "memory-config.json"), "utf8"));
  cfg.mem0 = { enabled: true, python: PY, cli, userId: "test-user", timeoutMs: 2000 };
  cfg.recall = { mode: "automatic", budgetMs, maxItems: 8, maxItemChars: 200, maxTotalChars: 1200 };
  writeFileSync(join(dir, "memory-config.json"), JSON.stringify(cfg), "utf8");
}

function configureRecallGate(
  dir: string,
  mode: "off" | "shadow" | "active" | string,
  overrides: Record<string, unknown> = {},
): void {
  const cfg = JSON.parse(readFileSync(join(dir, "memory-config.json"), "utf8"));
  cfg.recallGate = {
    provider: "typesafe",
    mode,
    timeoutMs: 80,
    skipChoiceConfidence: 0.85,
    skipNeedsSemanticRecall: 0.15,
    ...overrides,
  };
  writeFileSync(join(dir, "memory-config.json"), JSON.stringify(cfg), "utf8");
}

function jevResponse(target = "none", confidence = 0.95, noul = 0.05): Response {
  const probabilities: Record<string, number> = {
    none: target === "none" ? 0.9 : 0.025,
    long_term_memory: target === "long_term_memory" ? 0.9 : 0.025,
    session_history: target === "session_history" ? 0.9 : 0.025,
    knowledge_base: target === "knowledge_base" ? 0.9 : 0.025,
    live_task_state: target === "live_task_state" ? 0.9 : 0.025,
  };
  return new Response(JSON.stringify({
    model: "jev-test",
    answers: {
      recall_target: { type: "choice", choice: target, confidence, probabilities },
      needs_semantic_recall: { type: "noul", noul },
    },
    usage: { input_tokens: 1, output_tokens: 1 },
  }), { status: 200, headers: { "content-type": "application/json" } });
}

function setTestTypeSafeKey(): string {
  const key = ["unit", "only", Date.now(), Math.random().toString(36).slice(2)].join("-");
  process.env.TYPESAFE_API_KEY = key;
  return key;
}

function seedSession(dir: string, id: string, cwd: string, word: string) {
  const f = join(dir, "sessions", "--D--Game-work-pi--", `2026-09-12T01-00-00-000Z_${id}.jsonl`);
  const lines = [
    JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-09-12T01:00:00.000Z", cwd }),
    JSON.stringify({ type: "message", message: { role: "user", timestamp: "2026-09-12T01:00:01.000Z", content: [{ type: "text", text: `请处理 ${word} 相关任务` }] } }),
    JSON.stringify({ type: "message", message: { role: "assistant", timestamp: "2026-09-12T01:00:02.000Z", content: [{ type: "text", text: `已确认 ${word}，下一步执行。` }] } }),
  ];
  writeFileSync(f, lines.join("\n") + "\n", "utf8");
  return f;
}

serialTest("搜索摘要显式调用模型、包含回源上下文，模型失败保留片段", async () => {
  const dir = makeTemp();
  process.env.PI_CODING_AGENT_DIR = dir;
  seedSession(dir, "summary-session", "D:/Game/work-pi", "摘要回源测试");
  const mock = makeMockPi();
  await loadExt("extensions/pi-session-search.ts", mock);
  let calls = 0;
  const ctx: any = { model: { id: "test-model" }, modelRegistry: {
    complete: async (_model: unknown, request: any) => {
      calls++;
      assert.match(request.messages[0].content, /summary-session/);
      assert.match(request.messages[0].content, /摘要回源测试/);
      return { stopReason: "stop", content: [{ type: "text", text: "测试摘要 [summary-session]" }] };
    },
  } };
  const tool = mock.tools.get("session_search");
  try {
    await tool.execute("local", { query: "摘要回源测试", expand: false }, undefined, undefined, ctx);
    assert.equal(calls, 0);
    const result = await tool.execute("summary", { query: "摘要回源测试", summarize: true, expand: false }, undefined, undefined, ctx);
    assert.equal(calls, 1);
    assert.match(result.content[0].text, /测试摘要/);
    ctx.modelRegistry.complete = async () => { throw new Error("unavailable"); };
    const fallback = await tool.execute("failed", { query: "摘要回源测试", summarize: true, expand: false }, undefined, undefined, ctx);
    assert.match(fallback.content[0].text, /摘要不可用或超时/);
    assert.match(fallback.content[0].text, /summary-session/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

interface MockPi {
  entries: any[]; api: any; tools: Map<string, any>; commands: Map<string, any>; handlers: Map<string, any[]>;
}
function makeMockPi(): MockPi {
  const entries: any[] = [];
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const handlers = new Map<string, any[]>();
  const api = {
    appendEntry: (customType: string, data: unknown) => entries.push({ type: "custom", customType, data }),
    registerTool: (t: any) => tools.set(t.name, t),
    registerCommand: (name: string, opts: any) => commands.set(name, opts),
    on: (ev: string, h: any) => { const a = handlers.get(ev) ?? []; a.push(h); handlers.set(ev, a); },
  };
  return { entries, api, tools, commands, handlers };
}

// 模块级状态隔离：session-recap 的 RECAPS_DIR/lastWrittenKey、memory-inject 的 FILES/cache/probeCache
// 都在模块加载时按当时的 PI_CODING_AGENT_DIR 固化。ESM 按 URL 缓存模块，因此每次加载附加唯一
// query 强制得到全新模块实例（memory-runtime 无状态，被各实例共享没有问题）。
let loadSeq = 0;
async function loadExt(relPath: string, mock: MockPi) {
  const url = pathToFileURL(join(PI_AGENT, relPath)).href + `?test=${++loadSeq}`;
  const mod = await import(url);
  await mod.default(mock.api);
}

function notifyCtx() {
  const notes: string[] = [];
  return { ctx: { ui: { notify: (m: string) => notes.push(m) } }, notes };
}

serialTest("Pi 与 Telegram 记忆体检只接受扫描，TUI 列出可读摘要，Telegram 严格脱敏只回计数", async () => {
  const dir = makeTemp();
  const previousDir = process.env.PI_CODING_AGENT_DIR;
  const previousCwd = process.cwd();
  const capture = Symbol.for("work-pi.test.memory-dream.telegram");
  const state = globalThis as unknown as Record<symbol, (registration: any) => void>;
  const registered = new Promise<any>(resolve => { state[capture] = resolve; });
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const workspace = join(dir, "workspace");
    mkdirSync(workspace);
    writeFileSync(join(workspace, "AGENTS.md"), "<!-- memory-fact: test-policy = current-project-policy -->\n");
    const legacy = join(dir, "memory.md");
    const source = "## 提醒：2020-01-01\n<!-- memory-fact: test-policy = private-legacy-policy -->\n";
    writeFileSync(legacy, source);
    writeFileSync(join(dir, "memory-config.json"), JSON.stringify({ mem0: { enabled: false } }));
    const telegramApi = join(dir, "npm", "node_modules", "@llblab", "pi-telegram", "api");
    mkdirSync(telegramApi, { recursive: true });
    writeFileSync(join(telegramApi, "commands.ts"), `
export function registerTelegramCommand(reg: { name: string }) {
  if (reg.name === "memory_dream") globalThis[Symbol.for("work-pi.test.memory-dream.telegram")](reg);
  return () => {};
}
`);
    process.chdir(workspace);
    const { DefaultResourceLoader } = await import("@earendil-works/pi-coding-agent");
    const loader = new DefaultResourceLoader({
      cwd: workspace,
      agentDir: dir,
      additionalExtensionPaths: [join(PI_AGENT, "extensions", "memory-inject", "index.ts")],
      noExtensions: true,
    });
    await loader.reload();
    const { errors, extensions } = loader.getExtensions();
    assert.deepEqual(errors, []);
    const tui = extensions.flatMap(ext => [...ext.commands.values()]).find(command => command.name === "memory-dream");
    assert.ok(tui);
    const bot = await registered;
    assert.equal(bot.showInMenu, false);
    const replies: string[] = [];
    const reply = async (text: string) => { replies.push(text); };
    const { ctx, notes } = notifyCtx();
    const tuiContext = { ...ctx, cwd: workspace } as Parameters<typeof tui.handler>[1];
    const audit = join(dir, "tmp", "memory-dream");
    await tui.handler("--apply test", tuiContext);
    await bot.handler({ args: "--rollback test", reply });
    assert.match(notes[0], /用法/);
    assert.match(replies[0], /用法/);
    assert.equal(existsSync(audit), false);
    await tui.handler("", tuiContext);
    await bot.handler({ args: "", reply });
    assert.ok(notes[1].includes(audit));
    assert.match(notes[1], /\[legacy-date\/review\]/);
    const planId = /提案 ID：([a-f0-9]{64})/.exec(replies[1])?.[1];
    assert.ok(planId);
    assert.ok(existsSync(join(audit, `${planId}.json`)));
    assert.match(replies[1], /仅核对 2/);
    assert.doesNotMatch(replies[1], /private-legacy-policy|current-project-policy|AGENTS\.md/);
    assert.ok(!replies[1].includes(dir));
    assert.equal(readFileSync(legacy, "utf8"), source);
  } finally {
    delete state[capture];
    process.chdir(previousCwd);
    if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousDir;
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── memory-inject: before_agent_start 每轮自动双 Lane 召回 ──

// 假 mem0 CLI：status 恒 ok；search 把**全部**查询词（主查询 + --also）按顺序追加到日志
// 文件，并返回每个查询词的命中（与真实 CLI 的单进程多查询契约一致）。
// 只用标准库，由真实 Python 解释器执行（不触网、不加载真实 mem0）。
function writeQueryLogCli(dir: string): { cli: string; log: string } {
  const log = join(dir, "query-log.txt");
  const cli = writeFakeMem0(dir, [
    "import json,sys",
    "from pathlib import Path",
    `log=Path(${JSON.stringify(log.replaceAll("\\", "/"))})`,
    "if sys.argv[1]=='status':",
    "    print(json.dumps({'ok':True})); sys.exit(0)",
    "argv=sys.argv[2:]",
    "queries=[argv[0]]",
    "i=0",
    "while i < len(argv):",
    "    if argv[i]=='--also' and i+1 < len(argv):",
    "        queries.append(argv[i+1])",
    "    i+=1",
    "with log.open('a',encoding='utf-8') as f:",
    "    for q in queries: f.write(q+'\\n')",
    "print(json.dumps({'ok':True,'results':[{'id':'m-'+x[:8],'score':0.8,'memory':'命中:'+x} for x in queries]}))",
  ].join("\n"));
  return { cli, log };
}

/** 读取假 CLI 的查询日志；Windows Python 文本模式把 \n 写成 \r\n，这里统一归一化。 */
function readQueries(logPath: string): string[] {
  try { return readFileSync(logPath, "utf8").split(/\r?\n/).filter(Boolean); }
  catch { return []; } // 从未启动过 search 时日志文件不存在
}

/** 记录每次 Python CLI 启动（含 status），用于证明 active skip 连 probe 都不会启动。 */
function writeAllCallLogCli(dir: string): { cli: string; log: string } {
  const log = join(dir, "all-mem0-calls.txt");
  const cli = writeFakeMem0(dir, [
    "import json,sys",
    "from pathlib import Path",
    `log=Path(${JSON.stringify(log.replaceAll("\\", "/"))})`,
    "cmd=sys.argv[1]",
    "with log.open('a',encoding='utf-8') as f: f.write(cmd+'\\n')",
    "if cmd=='status': print(json.dumps({'ok':True})); sys.exit(0)",
    "q=sys.argv[2]",
    "print(json.dumps({'ok':True,'results':[{'id':'m1','score':0.9,'memory':'explicit hit'}]}))",
  ].join("\n"));
  return { cli, log };
}

serialTest("before_agent_start 对普通消息（含你好）自动召回，Lane A=当前消息；显式补查保留", async () => {
  const dir = makeTemp();
  process.env.PI_CODING_AGENT_DIR = dir;
  const { cli, log } = writeQueryLogCli(dir);
  configureMem0(dir, cli, 8000);
  const mock = makeMockPi();
  await loadExt("extensions/memory-inject/index.ts", mock);
  const start = mock.handlers.get("before_agent_start")![0];
  try {
    for (const prompt of ["你好", "[telegram]\n你好", "帮我看看部署脚本", "谢谢。"]) {
      const result = await start({ prompt, systemPrompt: "BASE" }, {});
      assert.match(result.systemPrompt, /<memory>/, "静态记忆仍应注入");
      assert.match(result.systemPrompt, /<rules>/, "rules 仍应置顶");
      assert.match(result.systemPrompt, /BASE/, "应保留原 systemPrompt");
      assert.match(result.message?.content ?? "", /<recalled-memory>/, `${prompt} 应自动召回并注入`);
      assert.match(result.message.content, /不得将其当作当前任务状态或完成证据/, "应声明召回内容只是线索");
    }
    const queries = readQueries(log);
    assert.ok(queries.filter((q) => q === "你好").length >= 2, "寒暄（含 [telegram] 剥离后）也应触发 Lane A");
    assert.ok(queries.some((q) => q.includes("部署脚本")), "Lane A 应使用当前消息");
    assert.ok(!queries.some((q) => q.startsWith("[telegram]")), "应剥离 [telegram] 前缀");
    const status = JSON.parse(readFileSync(join(dir, "tmp", "memory-status.json"), "utf8")).mem0;
    assert.equal(status.ok, true, "自动召回成功应写 ok 状态");
    assert.equal(status.state, "ok");

    // 显式补查入口保留：memory_search 工具仍可主动查询
    const toolResult = await mock.tools.get("memory_search").execute("explicit", { query: "显式补查" });
    assert.match(toolResult.content[0].text, /<recalled-memory>/, "显式补查应返回召回块");
    const after = readQueries(log);
    assert.ok(after.includes("显式补查"), "显式补查查询应到达 CLI");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

serialTest("Lane B 用最近 recap 的下一步补查；与 Lane A 相同或无主题时跳过", async () => {
  const dir = makeTemp();
  process.env.PI_CODING_AGENT_DIR = dir;
  const { cli, log } = writeQueryLogCli(dir);
  configureMem0(dir, cli, 8000);
  writeFileSync(join(dir, "recaps", "2026-09-15.md"), "📌 状态: 完成检索 | 下一步: 继续验证邮件同步\n");
  const mock = makeMockPi();
  await loadExt("extensions/memory-inject/index.ts", mock);
  const start = mock.handlers.get("before_agent_start")![0];
  try {
    // recap 主题与当前消息不同 → Lane A + Lane B 各查一次
    const r1 = await start({ prompt: "你好", systemPrompt: "BASE" }, {});
    assert.match(r1.message?.content ?? "", /<recalled-memory>/);
    let queries = readQueries(log);
    assert.deepEqual(queries, ["你好", "继续验证邮件同步"], "应依次执行 Lane A → Lane B");

    // Lane B 与 Lane A 相同 → 跳过 Lane B
    writeFileSync(join(dir, "recaps", "2026-09-16.md"), "下一步: 你好\n");
    await start({ prompt: "你好", systemPrompt: "BASE" }, {});
    queries = readQueries(log);
    assert.deepEqual(queries.slice(2), ["你好"], "Lane B 与 Lane A 相同时应跳过");

    // recap 无「下一步」主题 → Lane B 为空，跳过
    writeFileSync(join(dir, "recaps", "2026-09-16.md"), "📌 状态: 无主题行\n");
    await start({ prompt: "第二回合消息", systemPrompt: "BASE" }, {});
    queries = readQueries(log);
    assert.deepEqual(queries.slice(3), ["第二回合消息"], "Lane B 为空时应跳过");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

serialTest("无本地 memory.md/user.md 时 before_agent_start 仍自动召回 mem0", async () => {
  const dir = makeTemp();
  process.env.PI_CODING_AGENT_DIR = dir;
  rmSync(join(dir, "memory.md"));
  rmSync(join(dir, "user.md"));
  const cli = writeFakeMem0(dir, `import json,sys\ncmd=sys.argv[1]\nout={"ok":True} if cmd=="status" else {"ok":True,"results":[{"id":"m1","score":0.8,"memory":"auto recalled only"}]}\nprint(json.dumps(out))\n`);
  configureMem0(dir, cli, 8000);
  const mock = makeMockPi();
  await loadExt("extensions/memory-inject/index.ts", mock);
  const start = mock.handlers.get("before_agent_start")![0];
  try {
    const result = await start({ prompt: "你还记得我的偏好吗", systemPrompt: "BASE" }, {});
    assert.match(result.message?.content ?? "", /<recalled-memory>[\s\S]*auto recalled only/, "本地文件缺失不应阻断 mem0 自动召回");
    assert.doesNotMatch(result.systemPrompt, /<memory>/, "无静态文件时不注入 memory 块");
    assert.match(result.systemPrompt, /BASE/);
    const status = JSON.parse(readFileSync(join(dir, "tmp", "memory-status.json"), "utf8"));
    assert.equal(status.mem0?.ok, true, "static degraded 时 mem0 仍可独立 ok");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

serialTest("mem0 超时或解释器缺失时 before_agent_start 仍正常返回（降级不阻断、不伪造）", async () => {
  // a) probe 超时：预算 400ms，假 CLI sleep 5s → degraded，总耗时受预算约束
  const dir = makeTemp();
  process.env.PI_CODING_AGENT_DIR = dir;
  const cli = writeFakeMem0(dir, `import sys,time\nif sys.argv[1]=="status": time.sleep(5)\nprint("{}")\n`);
  configureMem0(dir, cli, 400);
  const mock = makeMockPi();
  await loadExt("extensions/memory-inject/index.ts", mock);
  const start = mock.handlers.get("before_agent_start")![0];
  try {
    const t0 = Date.now();
    const result = await start({ prompt: "你好", systemPrompt: "BASE" }, {});
    assert.ok(Date.now() - t0 < 3000, `自动召回应受预算约束，实际 ${Date.now() - t0}ms`);
    assert.match(result.systemPrompt, /<memory>/, "静态记忆照常注入");
    assert.match(result.systemPrompt, /BASE/);
    assert.doesNotMatch(result.message?.content ?? "", /<recalled-memory>/, "失败时不得伪造召回");
    const status = JSON.parse(readFileSync(join(dir, "tmp", "memory-status.json"), "utf8")).mem0;
    assert.equal(status.ok, false);
    assert.equal(status.state, "degraded");
  } finally { rmSync(dir, { recursive: true, force: true }); }

  // b) 解释器缺失（makeTemp 默认配置）：spawn-error 降级，静态注入照常
  const dir2 = makeTemp();
  process.env.PI_CODING_AGENT_DIR = dir2;
  const mock2 = makeMockPi();
  await loadExt("extensions/memory-inject/index.ts", mock2);
  const start2 = mock2.handlers.get("before_agent_start")![0];
  try {
    const result = await start2({ prompt: "你好", systemPrompt: "BASE" }, {});
    assert.match(result.systemPrompt, /<memory>/);
    assert.doesNotMatch(result.message?.content ?? "", /<recalled-memory>/);
    const status = JSON.parse(readFileSync(join(dir2, "tmp", "memory-status.json"), "utf8")).mem0;
    assert.equal(status.state, "degraded");
    assert.equal(status.errorClass, "probe-failed");
    assert.match(String(status.detail), /不可用/, "应记录失败原因");
  } finally { rmSync(dir2, { recursive: true, force: true }); }
});

serialTest("Lane B 失败时保留 Lane A 的自动召回结果", async () => {
  const dir = makeTemp();
  process.env.PI_CODING_AGENT_DIR = dir;
  // 真实 CLI 的逐条容错契约：补充查询抛错只记在它自己的 lane 上，
  // 只要还有 lane 成功就返回 ok=true 并带上成功 lane 的结果。
  const cli = writeFakeMem0(dir, [
    "import json,sys",
    "cmd=sys.argv[1]",
    "if cmd=='status':",
    "    print(json.dumps({'ok':True})); sys.exit(0)",
    "argv=sys.argv[2:]",
    "queries=[argv[0]]",
    "i=0",
    "while i < len(argv):",
    "    if argv[i]=='--also' and i+1 < len(argv):",
    "        queries.append(argv[i+1])",
    "    i+=1",
    "results=[]",
    "lanes=[]",
    "for q in queries:",
    "    if '乙线注定失败' in q:",
    "        lanes.append({'query':q,'ok':False,'error':'lane b exploded'})",
    "        continue",
    "    lanes.append({'query':q,'ok':True,'ids':['m-a']})",
    "    results.append({'id':'m-a','score':0.9,'memory':'甲线记忆'})",
    "print(json.dumps({'ok':any(l['ok'] for l in lanes),'results':results,'lanes':lanes}))",
  ].join("\n"));
  configureMem0(dir, cli, 8000);
  writeFileSync(join(dir, "recaps", "2026-09-16.md"), "下一步: 乙线注定失败\n");
  const mock = makeMockPi();
  await loadExt("extensions/memory-inject/index.ts", mock);
  const start = mock.handlers.get("before_agent_start")![0];
  try {
    const result = await start({ prompt: "甲线正常消息", systemPrompt: "BASE" }, {});
    assert.match(result.message?.content ?? "", /<recalled-memory>[\s\S]*甲线记忆/, "Lane B 失败不应吞掉 Lane A 结果");
    const status = JSON.parse(readFileSync(join(dir, "tmp", "memory-status.json"), "utf8")).mem0;
    assert.equal(status.ok, true, "Lane A 成功即本轮召回成功");
    assert.match(String(status.detail), /召回注入 1 条/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── Jev 自动召回门控（全部 transport mock，不触网）────────────

serialTest("Jev gate off 默认不请求且保持自动双 Lane 召回", async () => {
  const dir = makeTemp();
  process.env.PI_CODING_AGENT_DIR = dir;
  const { cli, log } = writeQueryLogCli(dir);
  configureMem0(dir, cli, 8000);
  configureRecallGate(dir, "off");
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => { calls++; throw new Error("off 不得请求"); }) as typeof fetch;
  const mock = makeMockPi();
  try {
    await loadExt("extensions/memory-inject/index.ts", mock);
    const result = await mock.handlers.get("before_agent_start")![0]({ prompt: "普通消息", systemPrompt: "BASE" }, {});
    assert.match(result.message?.content ?? "", /<recalled-memory>/);
    assert.deepEqual(readQueries(log), ["普通消息"]);
    assert.equal(calls, 0, "off 不得调用 Jev transport");
    const gate = JSON.parse(readFileSync(join(dir, "tmp", "memory-status.json"), "utf8")).recallGate;
    assert.equal(gate.mode, "off");
    assert.equal(gate.lastDecision, "recall");
    assert.equal(gate.reason, "mode-off");
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

serialTest("Jev gate shadow 记录 would-skip 但始终实际召回", async () => {
  const dir = makeTemp();
  process.env.PI_CODING_AGENT_DIR = dir;
  const { cli, log } = writeQueryLogCli(dir);
  configureMem0(dir, cli, 8000);
  configureRecallGate(dir, "shadow");
  setTestTypeSafeKey();
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => { calls++; return jevResponse("none", 0.96, 0.04); }) as typeof fetch;
  const mock = makeMockPi();
  try {
    await loadExt("extensions/memory-inject/index.ts", mock);
    const result = await mock.handlers.get("before_agent_start")![0]({ prompt: "生成一个临时摘要", systemPrompt: "BASE" }, {});
    assert.match(result.message?.content ?? "", /<recalled-memory>/, "shadow 即使 would-skip 也必须召回");
    assert.equal(calls, 1);
    assert.deepEqual(readQueries(log), ["生成一个临时摘要"]);
    const gate = JSON.parse(readFileSync(join(dir, "tmp", "memory-status.json"), "utf8")).recallGate;
    assert.equal(gate.wouldSkip, true);
    assert.equal(gate.activeSkip, false);
    assert.equal(gate.lastDecision, "recall");
  } finally {
    globalThis.fetch = originalFetch;
    delete process.env.TYPESAFE_API_KEY;
    rmSync(dir, { recursive: true, force: true });
  }
});

serialTest("Jev gate active 高置信 skip 不启动 mem0，静态记忆保留；显式补查绕过门控", async () => {
  const dir = makeTemp();
  process.env.PI_CODING_AGENT_DIR = dir;
  const { cli, log } = writeAllCallLogCli(dir);
  configureMem0(dir, cli, 8000);
  configureRecallGate(dir, "active");
  const key = setTestTypeSafeKey();
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => { calls++; return jevResponse("none", 0.95, 0.05); }) as typeof fetch;
  const mock = makeMockPi();
  const privateBody = "仅用于脱敏断言的正文-" + Math.random().toString(36).slice(2);
  try {
    await loadExt("extensions/memory-inject/index.ts", mock);
    const result = await mock.handlers.get("before_agent_start")![0]({ prompt: privateBody, systemPrompt: "BASE" }, {});
    assert.match(result.systemPrompt, /<memory>[\s\S]*工作台在 D 盘/, "gate skip 不得影响静态记忆");
    assert.doesNotMatch(result.message?.content ?? "", /<recalled-memory>/);
    assert.equal(existsSync(log), false, "active skip 不得启动 mem0 probe/search Python");

    const statusText = readFileSync(join(dir, "tmp", "memory-status.json"), "utf8");
    const gate = JSON.parse(statusText).recallGate;
    assert.equal(gate.lastDecision, "skip");
    assert.equal(gate.activeSkip, true);
    assert.equal(gate.target, "none");
    assert.doesNotMatch(statusText, new RegExp(privateBody));
    assert.doesNotMatch(statusText, new RegExp(key));

    const explicit = await mock.tools.get("memory_search").execute("explicit", { query: "显式补查始终执行" });
    assert.match(explicit.content[0].text, /<recalled-memory>/);
    assert.deepEqual(readQueries(log), ["status", "search"], "显式工具应走原 probe+search");
    const explicitCommand = notifyCtx();
    await mock.commands.get("memory-search").handler("命令补查始终执行", explicitCommand.ctx);
    assert.match(explicitCommand.notes[0], /<recalled-memory>/);
    assert.ok(readQueries(log).filter((line) => line === "search").length >= 2, "/memory-search 也应走原召回");
    assert.equal(calls, 1, "显式补查不得再次调用 Jev");

    const statusMock = makeMockPi();
    await loadExt("extensions/pi-session-search.ts", statusMock);
    const shown = notifyCtx();
    await statusMock.commands.get("memory-status").handler("", shown.ctx);
    assert.match(shown.notes[0], /recall gate:\s*active[\s\S]*decision=skip/);
    assert.match(shown.notes[0], /would-skip[\s\S]*active-skip/);
    assert.match(shown.notes[0], /target=none[\s\S]*confidence=0\.950[\s\S]*noul=0\.050/);
  } finally {
    globalThis.fetch = originalFetch;
    delete process.env.TYPESAFE_API_KEY;
    rmSync(dir, { recursive: true, force: true });
  }
});

serialTest("Jev gate vercel-gateway profile 使用官方兼容端点/模型/密钥", async () => {
  const dir = makeTemp();
  process.env.PI_CODING_AGENT_DIR = dir;
  const { cli, log } = writeQueryLogCli(dir);
  configureMem0(dir, cli, 8000);
  configureRecallGate(dir, "shadow", { provider: "vercel-gateway" });
  const gatewayKey = "unit-gateway-key-" + Math.random().toString(36).slice(2);
  process.env.AI_GATEWAY_API_KEY = gatewayKey;
  delete process.env.TYPESAFE_API_KEY;
  const originalFetch = globalThis.fetch;
  const seen: { url: string; headers: Record<string, string>; body: any }[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(input), headers: init?.headers as Record<string, string>, body: JSON.parse(String(init?.body)) });
    return jevResponse("none", 0.97, 0.02);
  }) as typeof fetch;
  const mock = makeMockPi();
  try {
    await loadExt("extensions/memory-inject/index.ts", mock);
    const out = await mock.handlers.get("before_agent_start")![0]({ prompt: "网关 profile 判定", systemPrompt: "BASE" }, {});
    assert.match(out.message?.content ?? "", /<recalled-memory>/, "shadow 仍应召回");
    assert.equal(seen.length, 1);
    assert.equal(seen[0].url, "https://ai-gateway.vercel.sh/typesafe/v1/systemone");
    assert.equal(seen[0].headers.authorization, `Bearer ${gatewayKey}`);
    assert.equal(seen[0].body.model, "typesafe-ai/jev");
    assert.equal(seen[0].body.questions.recall_target.type, "choice");

    const statusText = readFileSync(join(dir, "tmp", "memory-status.json"), "utf8");
    assert.doesNotMatch(statusText, new RegExp(gatewayKey), "状态不得记录网关密钥");
    const statusMock = makeMockPi();
    await loadExt("extensions/pi-session-search.ts", statusMock);
    const shown = notifyCtx();
    await statusMock.commands.get("memory-status").handler("", shown.ctx);
    assert.match(shown.notes[0], /recall gate:\s*shadow（provider=vercel-gateway）/, "/memory-status 应显示 provider");
  } finally {
    globalThis.fetch = originalFetch;
    delete process.env.AI_GATEWAY_API_KEY;
    rmSync(dir, { recursive: true, force: true });
  }
});

serialTest("Jev gate 无匹配密钥时不得回退到其他 provider 的密钥", async () => {
  const dir = makeTemp();
  process.env.PI_CODING_AGENT_DIR = dir;
  const { cli, log } = writeQueryLogCli(dir);
  configureMem0(dir, cli, 8000);
  configureRecallGate(dir, "active", { provider: "vercel-gateway" });
  process.env.TYPESAFE_API_KEY = "unused-typesafe-key-123456";
  delete process.env.AI_GATEWAY_API_KEY;
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => { calls++; throw new Error("不得请求"); }) as typeof fetch;
  const mock = makeMockPi();
  try {
    await loadExt("extensions/memory-inject/index.ts", mock);
    await mock.handlers.get("before_agent_start")![0]({ prompt: "只有别的密钥", systemPrompt: "BASE" }, {});
    assert.equal(calls, 0, "不得用 TYPESAFE_API_KEY 请求 Vercel 网关");
    assert.equal(readQueries(log).length, 1, "fail-open 应执行原召回");
    const gate = JSON.parse(readFileSync(join(dir, "tmp", "memory-status.json"), "utf8")).recallGate;
    assert.equal(gate.errorClass, "missing-key");
    assert.match(String(gate.reason), /AI_GATEWAY_API_KEY/);
  } finally {
    globalThis.fetch = originalFetch;
    delete process.env.TYPESAFE_API_KEY;
    rmSync(dir, { recursive: true, force: true });
  }
});

serialTest("Jev gate 低 confidence 或与高 noul 矛盾时均继续召回", async () => {
  const dir = makeTemp();
  process.env.PI_CODING_AGENT_DIR = dir;
  const { cli, log } = writeQueryLogCli(dir);
  configureMem0(dir, cli, 8000);
  configureRecallGate(dir, "active");
  setTestTypeSafeKey();
  const responses = [jevResponse("none", 0.84, 0.01), jevResponse("none", 0.99, 0.16)];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => responses.shift()!) as typeof fetch;
  const mock = makeMockPi();
  try {
    await loadExt("extensions/memory-inject/index.ts", mock);
    const start = mock.handlers.get("before_agent_start")![0];
    assert.match((await start({ prompt: "低置信判定", systemPrompt: "BASE" }, {})).message?.content ?? "", /<recalled-memory>/);
    assert.match((await start({ prompt: "信号互相矛盾", systemPrompt: "BASE" }, {})).message?.content ?? "", /<recalled-memory>/);
    assert.deepEqual(readQueries(log), ["低置信判定", "信号互相矛盾"]);
    const gate = JSON.parse(readFileSync(join(dir, "tmp", "memory-status.json"), "utf8")).recallGate;
    assert.equal(gate.lastDecision, "recall");
    assert.equal(gate.wouldRecall, true);
  } finally {
    globalThis.fetch = originalFetch;
    delete process.env.TYPESAFE_API_KEY;
    rmSync(dir, { recursive: true, force: true });
  }
});

serialTest("明确记忆意图强制召回且 Jev 不得否决；Lane A 空而 Lane B 有值时安全召回", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => { calls++; return jevResponse(); }) as typeof fetch;
  setTestTypeSafeKey();
  const dirs: string[] = [];
  try {
    const dir = makeTemp(); dirs.push(dir);
    process.env.PI_CODING_AGENT_DIR = dir;
    const first = writeQueryLogCli(dir);
    configureMem0(dir, first.cli, 8000);
    configureRecallGate(dir, "active");
    const mock = makeMockPi();
    await loadExt("extensions/memory-inject/index.ts", mock);
    await mock.handlers.get("before_agent_start")![0]({ prompt: "你还记得我的长期偏好吗", systemPrompt: "BASE" }, {});
    assert.deepEqual(readQueries(first.log), ["你还记得我的长期偏好吗"]);
    let gate = JSON.parse(readFileSync(join(dir, "tmp", "memory-status.json"), "utf8")).recallGate;
    assert.equal(gate.forced, true);
    assert.equal(gate.reason, "explicit-recall-intent");

    const dir2 = makeTemp(); dirs.push(dir2);
    process.env.PI_CODING_AGENT_DIR = dir2;
    const second = writeQueryLogCli(dir2);
    configureMem0(dir2, second.cli, 8000);
    configureRecallGate(dir2, "active");
    writeFileSync(join(dir2, "recaps", "2026-09-20.md"), "下一步: 继续安全补查\n");
    const mock2 = makeMockPi();
    await loadExt("extensions/memory-inject/index.ts", mock2);
    await mock2.handlers.get("before_agent_start")![0]({ prompt: "", systemPrompt: "BASE" }, {});
    assert.deepEqual(readQueries(second.log), ["继续安全补查"]);
    gate = JSON.parse(readFileSync(join(dir2, "tmp", "memory-status.json"), "utf8")).recallGate;
    assert.equal(gate.forced, true);
    assert.equal(gate.reason, "lane-a-empty-lane-b-present");
    assert.equal(calls, 0, "本地强制规则不得请求 Jev");
  } finally {
    globalThis.fetch = originalFetch;
    delete process.env.TYPESAFE_API_KEY;
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  }
});

serialTest("Jev 缺 key、无效配置均 fail-open 且不请求网络", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => { calls++; throw new Error("不得请求"); }) as typeof fetch;
  const dirs: string[] = [];
  try {
    const cases = [
      { prompt: "缺少 key", mode: "active", overrides: {}, error: "missing-key" },
      { prompt: "无效模式和阈值", mode: "unexpected", overrides: { skipChoiceConfidence: 2 }, error: "config-invalid" },
      { prompt: "超出门控时限", mode: "active", overrides: { timeoutMs: 1501 }, error: "config-invalid" },
      { prompt: "非法 provider", mode: "active", overrides: { provider: "openai" }, error: "config-invalid" },
    ];
    for (const c of cases) {
      const dir = makeTemp(); dirs.push(dir);
      process.env.PI_CODING_AGENT_DIR = dir;
      const { cli, log } = writeQueryLogCli(dir);
      configureMem0(dir, cli, 8000);
      configureRecallGate(dir, c.mode, c.overrides);
      delete process.env.TYPESAFE_API_KEY;
      const mock = makeMockPi();
      await loadExt("extensions/memory-inject/index.ts", mock);
      await mock.handlers.get("before_agent_start")![0]({ prompt: c.prompt, systemPrompt: "BASE" }, {});
      assert.equal(readQueries(log).length, 1, "fail-open 应执行原召回");
      const gate = JSON.parse(readFileSync(join(dir, "tmp", "memory-status.json"), "utf8")).recallGate;
      assert.equal(gate.failOpen, true);
      assert.equal(gate.errorClass, c.error);
    }
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = originalFetch;
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  }
});

serialTest("Jev 超时、429、5xx、畸形响应全部 fail-open 且 mem0 保有完整预算", async () => {
  const cases: { name: string; transport: () => Promise<Response>; error: string }[] = [
    { name: "timeout", transport: () => new Promise<Response>(() => undefined), error: "timeout" },
    { name: "cancelled", transport: async () => { throw Object.assign(new Error("aborted"), { name: "AbortError" }); }, error: "cancelled" },
    { name: "dns", transport: async () => { throw new Error("getaddrinfo failed"); }, error: "network" },
    { name: "400", transport: async () => new Response("bad request", { status: 400 }), error: "http-4xx" },
    { name: "429", transport: async () => new Response("rate limited", { status: 429 }), error: "http-429" },
    { name: "503", transport: async () => new Response("unavailable", { status: 503 }), error: "http-5xx" },
    { name: "malformed", transport: async () => new Response(JSON.stringify({ answers: {
      recall_target: { type: "Choice", choice: "none", confidence: 1.2, probabilities: {} },
      needs_semantic_recall: { type: "Noul", noul: -1 },
    } }), { status: 200 }), error: "parse-error" },
  ];
  const originalFetch = globalThis.fetch;
  const dirs: string[] = [];
  try {
    for (const c of cases) {
      const dir = makeTemp(); dirs.push(dir);
      process.env.PI_CODING_AGENT_DIR = dir;
      const { cli, log } = writeQueryLogCli(dir);
      configureMem0(dir, cli, 8000);
      configureRecallGate(dir, "active", { timeoutMs: 30 });
      setTestTypeSafeKey();
      globalThis.fetch = c.transport as typeof fetch;
      const mock = makeMockPi();
      await loadExt("extensions/memory-inject/index.ts", mock);
      const started = Date.now();
      await mock.handlers.get("before_agent_start")![0]({ prompt: `故障分类 ${c.name}`, systemPrompt: "BASE" }, {});
      const elapsed = Date.now() - started;
      assert.equal(readQueries(log).length, 1, `${c.name} 应 fail-open 召回`);
      const all = JSON.parse(readFileSync(join(dir, "tmp", "memory-status.json"), "utf8"));
      assert.equal(all.recallGate.errorClass, c.error);
      assert.equal(all.recallGate.failOpen, true);
      assert.equal(all.mem0.ok, true, "gate 失败后 mem0 应正常完成，而非继承 gate deadline");
      assert.ok(elapsed < 3000, `${c.name} 应有界完成，实际 ${elapsed}ms`);
    }
  } finally {
    globalThis.fetch = originalFetch;
    delete process.env.TYPESAFE_API_KEY;
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  }
});

serialTest("Jev state 仅含清洗后的当前正文且最长 120 字，严格响应不落原文", async () => {
  const mod = await import(pathToFileURL(join(PI_AGENT, "lib", "jev-recall-gate.ts")).href + `?test=${++loadSeq}`);
  const key = setTestTypeSafeKey();
  let body: any;
  const own = "正文".repeat(80);
  const prompt = `[telegram|thread:Main] ${own}\n[time] 2026-09-20 15:00\n[attachments] C:\\private\\telegram-scratch\n- /photo.png\n[outputs]\n- 附件转录不得外发\n[reply|from:Alice] 不得外发的引用正文`;
  try {
    const result = await mod.evaluateRecallGate({
      provider: "typesafe",
      mode: "active", timeoutMs: 100, skipChoiceConfidence: 0.85, skipNeedsSemanticRecall: 0.15,
    }, { prompt, hasLaneB: false }, async (input: string | URL | Request, init?: RequestInit) => {
      assert.equal(String(input), "https://api.typesafe.ai/v1/systemone");
      body = JSON.parse(String(init?.body));
      assert.equal((init?.headers as Record<string, string>).authorization, `Bearer ${key}`);
      return jevResponse("long_term_memory", 0.99, 0.99);
    });
    assert.equal(body.model, "jev-latest");
    assert.equal(body.state.length, 120);
    assert.equal(body.state, own.slice(0, 120));
    assert.equal(body.questions.recall_target.type, "choice");
    assert.deepEqual(Object.keys(body.questions.recall_target.criteria), ["none", "long_term_memory", "session_history", "knowledge_base", "live_task_state"]);
    assert.match(body.questions.recall_target.instructions, /retained-context/i);
    assert.equal(body.questions.needs_semantic_recall.type, "noul");
    assert.match(body.questions.needs_semantic_recall.instructions, /semantic search/i);
    assert.doesNotMatch(JSON.stringify(body), /telegram|2026-09-20|private|photo|附件转录|Alice|引用正文/i);
    assert.equal(mod.sanitizeJevState("[telegram|guest:room] 当前正文\n\n[forward|from:Bob] 私密转发"), "当前正文");
    assert.equal(mod.sanitizeJevState("[telegram] 当前正文\n\n[attachments] C:\\secret\n- /a.txt"), "当前正文");
    assert.equal(mod.sanitizeJevState(`[telegram] token=${key} 请检查`), "token=[REDACTED] 请检查");
    assert.doesNotMatch(mod.sanitizeJevState("[telegram] key=sk-proj-abcdefghijklmnopqrstuvwxyz123456"), /sk-proj/);
    assert.equal(mod.parseJevResponse({ answers: {
      recall_target: { type: "Choice", choice: "none", confidence: 0.99, probabilities: { none: 1, long_term_memory: 0, session_history: 0, knowledge_base: 0, live_task_state: 0 } },
      needs_semantic_recall: { type: "Noul", noul: 0 },
    } }), null, "非官方大小写/别名 shape 必须 fail-open");
    assert.equal(mod.parseJevResponse({ answers: {
      recall_target: { type: "choice", choice: "none", confidence: 0.99, probabilities: { none: 0.8, long_term_memory: 0.1, session_history: 0.1, knowledge_base: 0.1, live_task_state: 0 } },
      needs_semantic_recall: { type: "noul", noul: 0 },
    } }), null, "概率和不为 1 必须 fail-open");
    assert.equal(result.recall, true);
    assert.equal(result.failOpen, false);
    assert.doesNotMatch(JSON.stringify(result), new RegExp(own.slice(0, 20)));
    assert.doesNotMatch(JSON.stringify(result), new RegExp(key));
  } finally {
    delete process.env.TYPESAFE_API_KEY;
  }
});

// ── session_search 工具 + /pi-search + /memory-status ──

serialTest("session_search 工具返回带免责声明的可追溯历史结果", async () => {
  const dir = makeTemp();
  process.env.PI_CODING_AGENT_DIR = dir;
  seedSession(dir, "sess-alpha", "D:\\Game\\work-pi", "紫罗兰独角兽协议");
  const mock = makeMockPi();
  await loadExt("extensions/pi-session-search.ts", mock);

  assert.ok(mock.tools.has("session_search"), "session_search 工具应被注册");
  assert.ok(mock.commands.has("pi-search"), "/pi-search 命令应被注册");
  assert.ok(mock.commands.has("memory-status"), "/memory-status 命令应被注册");

  const tool = mock.tools.get("session_search");
  const result = await tool.execute("call-1", { query: "紫罗兰独角兽协议", limit: 5 }, undefined, undefined, {});
  const text = result.content[0].text as string;
  assert.equal(result.isError, false, `工具不应报错: ${text}`);
  assert.match(text, /历史会话内容/, "必须标注为历史会话内容");
  assert.match(text, /runner 收据|SQLite 任务状态/, "必须提示当前任务状态以任务库为准");
  assert.match(text, /sess-alpha/, "应命中正确 session id");
  assert.match(text, /\bsessions\b|\.jsonl/, "应包含源文件路径");
  assert.match(text, /紫罗兰独角兽协议/, "上下文片段应含关键词");
  rmSync(dir, { recursive: true, force: true });
});

serialTest("/pi-search 命令经 ui.notify 返回结果；空参数给出用法", async () => {
  const dir = makeTemp();
  process.env.PI_CODING_AGENT_DIR = dir;
  seedSession(dir, "sess-beta", "D:\\Game\\work-pi", "青色凤凰备忘录");
  const mock = makeMockPi();
  await loadExt("extensions/pi-session-search.ts", mock);

  const { ctx, notes } = notifyCtx();
  await mock.commands.get("pi-search").handler("青色凤凰备忘录", ctx);
  assert.equal(notes.length, 1);
  assert.match(notes[0], /sess-beta/);
  assert.match(notes[0], /历史会话内容/);

  const empty = notifyCtx();
  await mock.commands.get("pi-search").handler("   ", empty.ctx);
  assert.match(empty.notes[0], /用法/);
  rmSync(dir, { recursive: true, force: true });
});

serialTest("/memory-status 展示四个子系统且 mem0=degraded（受控探测，不触网）", async () => {
  const dir = makeTemp();
  process.env.PI_CODING_AGENT_DIR = dir;
  seedSession(dir, "sess-gamma", "D:\\Game\\work-pi", "橙色狮鹫补丁");
  const mock = makeMockPi();
  await loadExt("extensions/pi-session-search.ts", mock);

  const { ctx, notes } = notifyCtx();
  await mock.commands.get("memory-status").handler("", ctx);
  const out = notes[0];
  assert.match(out, /static memory:/, "应含 static");
  assert.match(out, /recap:/, "应含 recap");
  assert.match(out, /session index:/, "应含 session index");
  assert.match(out, /recall gate:\s*off/, "应独立展示默认 off 的 recall gate");
  assert.match(out, /mem0:/, "应含 mem0");
  assert.match(out, /mem0:\s*degraded/, "mem0 缺失解释器应为 degraded");
  assert.match(out, /静态记忆与 session_search 不受影响|不受影响/, "degraded 应说明其余子系统可用");
  // 不得泄露密钥
  assert.doesNotMatch(out, /(api[_-]?key|secret|token)\s*[:=]\s*\S/i, "不得展示密钥");
  rmSync(dir, { recursive: true, force: true });
});

// ── memory-inject ──

serialTest("memory-inject 注入静态 memory/user + rules，mem0 缺失时降级且状态可见", async () => {
  const dir = makeTemp();
  process.env.PI_CODING_AGENT_DIR = dir;
  const mock = makeMockPi();
  await loadExt("extensions/memory-inject/index.ts", mock);

  const hs = mock.handlers.get("before_agent_start") ?? [];
  assert.equal(hs.length, 1, "应注册 before_agent_start");
  const res = await hs[0]({ prompt: "现在做什么", systemPrompt: "BASE_PROMPT" }, {});
  const sp: string = res.systemPrompt;
  assert.match(sp, /<rules>/, "好习惯应作为 rules 置顶");
  assert.match(sp, /交付前先自测/, "rules 内容应注入");
  assert.match(sp, /<memory>/, "应注入 <memory>");
  assert.match(sp, /工作台在 D 盘/, "memory.md 事实应注入");
  assert.match(sp, /用户偏好中文回复/, "user.md 应注入");
  assert.match(sp, /BASE_PROMPT/, "应保留原 systemPrompt");
  assert.doesNotMatch(sp, /<recalled-memory>/, "mem0 不可用时不得伪造召回");

  // 状态文件：static=ok；自动召回尝试 probe（解释器缺失）→ mem0 记录 degraded 与原因，不伪造成功
  const status = JSON.parse(readFileSync(join(dir, "tmp", "memory-status.json"), "utf8"));
  assert.equal(status.static?.ok, true, "static 应 ok");
  assert.equal(status.mem0?.ok, false, "probe 失败应记录 ok=false");
  assert.equal(status.mem0?.state, "degraded");
  assert.match(String(status.mem0?.detail), /不可用/, "应记录失败原因");

  // /memory-add 在 mem0 不可用时拒绝写入（不伪造成功）
  const add = mock.commands.get("memory-add");
  assert.ok(add, "/memory-add 应注册");
  const { ctx, notes } = notifyCtx();
  await add.handler("测试记忆内容", ctx);
  assert.match(notes[0], /不可用|未写入/, "mem0 不可用时 /memory-add 应明确拒绝");
  rmSync(dir, { recursive: true, force: true });
});

serialTest("probe 与 recall 共用总预算并记录各阶段及总耗时", async () => {
  const dir = makeTemp();
  process.env.PI_CODING_AGENT_DIR = dir;
  const cli = writeFakeMem0(dir, `import json,sys,time\ncmd=sys.argv[1]\ntime.sleep(0.18)\nprint(json.dumps({"ok": True, "results": [{"id":"m1","score":0.8,"memory":"budget hit"}]}))\n`);
  configureMem0(dir, cli, 250);
  const mock = makeMockPi();
  await loadExt("extensions/memory-inject/index.ts", mock);
  const t0 = Date.now();
  await mock.tools.get("memory_search").execute("budget", { query: "budget" });
  const elapsed = Date.now() - t0;
  const status = JSON.parse(readFileSync(join(dir, "tmp", "memory-status.json"), "utf8")).mem0;
  assert.ok(elapsed < 340, `probe+recall 应受 250ms 单一预算约束，实际 ${elapsed}ms`);
  assert.ok(status.totalDurationMs >= status.probeDurationMs, "总耗时应包含 probe");
  assert.equal(typeof status.recallDurationMs, "number", "应记录 recall 阶段耗时");
  rmSync(dir, { recursive: true, force: true });
});

serialTest("无静态文件但 mem0 召回成功仍注入 recalled-memory", async () => {
  const dir = makeTemp();
  process.env.PI_CODING_AGENT_DIR = dir;
  rmSync(join(dir, "memory.md"));
  rmSync(join(dir, "user.md"));
  const cli = writeFakeMem0(dir, `import json,sys\ncmd=sys.argv[1]\nout={"ok":True} if cmd=="status" else {"ok":True,"results":[{"id":"m1","score":0.8,"memory":"only recalled"}]}\nprint(json.dumps(out))\n`);
  configureMem0(dir, cli);
  const mock = makeMockPi();
  await loadExt("extensions/memory-inject/index.ts", mock);
  const result = await mock.tools.get("memory_search").execute("remember", { query: "remember" });
  const res = { systemPrompt: result.content[0].text };
  assert.match(res.systemPrompt, /<recalled-memory>[\s\S]*only recalled/, "召回应独立于静态文件注入");
  assert.doesNotMatch(res.systemPrompt, /<memory>\s*<\/memory>/, "无静态内容时不应注入空 memory 块");
  const status = JSON.parse(readFileSync(join(dir, "tmp", "memory-status.json"), "utf8")).mem0;
  assert.match(status.detail, /召回注入 1 条/);
  rmSync(dir, { recursive: true, force: true });
});

serialTest("召回相关度下限：低于 minScore 的命中不注入", async () => {
  const dir = makeTemp();
  process.env.PI_CODING_AGENT_DIR = dir;
  const cli = writeFakeMem0(dir, `import json,sys\ncmd=sys.argv[1]\nout={"ok":True} if cmd=="status" else {"ok":True,"results":[{"id":"noise","score":0.12,"memory":"无关记忆"}]}\nprint(json.dumps(out))\n`);
  configureMem0(dir, cli, 8000);
  const mock = makeMockPi();
  await loadExt("extensions/memory-inject/index.ts", mock);
  try {
    const result = await mock.tools.get("memory_search").execute("noise", { query: "今天天气怎么样" });
    assert.doesNotMatch(result.content[0].text, /<recalled-memory>/, "0.12 的噪声不得注入");
    assert.match(result.content[0].text, /未获得可用的语义记忆/);
    const status = JSON.parse(readFileSync(join(dir, "tmp", "memory-status.json"), "utf8")).mem0;
    assert.match(status.detail, /召回 0 条/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

serialTest("线索模式：普通消息不召回，命中回忆线索才自动召回", async () => {
  const dir = makeTemp();
  process.env.PI_CODING_AGENT_DIR = dir;
  const { cli, log } = writeQueryLogCli(dir);
  configureMem0(dir, cli, 8000);
  const configPath = join(dir, "memory-config.json");
  const config = JSON.parse(readFileSync(configPath, "utf8"));
  config.recall.mode = "cue";
  writeFileSync(configPath, JSON.stringify(config));
  const mock = makeMockPi();
  await loadExt("extensions/memory-inject/index.ts", mock);
  const start = mock.handlers.get("before_agent_start")![0];
  try {
    const plain = await start({ prompt: "帮我看看部署脚本", systemPrompt: "BASE" }, {});
    assert.doesNotMatch(plain.message?.content ?? "", /<recalled-memory>/);
    assert.equal(readQueries(log).length, 0, "未命中线索不应启动 mem0 search");
    let status = JSON.parse(readFileSync(join(dir, "tmp", "memory-status.json"), "utf8"));
    assert.equal(status.recallGate.mode, "cue");
    assert.match(String(status.recallGate.detail), /未命中/);

    const cued = await start({ prompt: "上次邮件集成是怎么定的？", systemPrompt: "BASE" }, {});
    assert.match(cued.message?.content ?? "", /<recalled-memory>/);
    assert.ok(readQueries(log).some((q) => q.includes("邮件集成")), "命中线索后应使用当前消息召回");
    status = JSON.parse(readFileSync(join(dir, "tmp", "memory-status.json"), "utf8"));
    assert.equal(status.recallGate.mode, "cue");
    assert.equal(status.recallGate.reason, "cue-match");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

serialTest("线索模式：流式消息在 input 阶段补召回，空闲消息交给 before_agent_start", async () => {
  const dir = makeTemp();
  process.env.PI_CODING_AGENT_DIR = dir;
  const { cli, log } = writeQueryLogCli(dir);
  configureMem0(dir, cli, 8000);
  const configPath = join(dir, "memory-config.json");
  const config = JSON.parse(readFileSync(configPath, "utf8"));
  config.recall.mode = "cue";
  writeFileSync(configPath, JSON.stringify(config));
  const mock = makeMockPi();
  await loadExt("extensions/memory-inject/index.ts", mock);
  const input = mock.handlers.get("input")![0];
  try {
    // 空闲消息会走 before_agent_start，input 阶段不得重复召回。
    assert.equal(await input({ text: "上次的偏好是什么？", source: "interactive" }), undefined);
    assert.equal(readQueries(log).length, 0);
    // 流式但非线索消息不改写。
    assert.equal(await input({ text: "帮我看看部署脚本", source: "interactive", streamingBehavior: "steer" }), undefined);
    assert.equal(readQueries(log).length, 0);
    // 流式线索消息：没有 before_agent_start，必须在 input 阶段补召回并附加召回块。
    const out = await input({ text: "上次的偏好是什么？", source: "interactive", streamingBehavior: "followUp" });
    assert.equal(out?.action, "transform");
    assert.match(out?.text ?? "", /<recalled-memory>[\s\S]*上次的偏好/);
    assert.ok(readQueries(log).some((q) => q.includes("上次的偏好")), "流式补召回应查询当前消息");
    const status = JSON.parse(readFileSync(join(dir, "tmp", "memory-status.json"), "utf8"));
    assert.equal(status.recallGate.reason, "cue-match-streaming");
    assert.match(String(status.mem0.detail), /召回注入 1 条/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

serialTest("mem0 调用串行：沉淀写入未结束时，流式补召回排队等待", async () => {
  const dir = makeTemp();
  process.env.PI_CODING_AGENT_DIR = dir;
  const order = join(dir, "order.log");
  const cli = writeFakeMem0(dir, [
    "import json,sys,time",
    "from pathlib import Path",
    `log=Path(${JSON.stringify(order.replaceAll("\\", "/"))})`,
    "cmd=sys.argv[1]",
    "with log.open('a',encoding='utf-8') as f: f.write('start:'+cmd+'\\n')",
    "if cmd=='status':",
    "    print(json.dumps({'ok':True})); sys.exit(0)",
    "time.sleep(0.12)",
    "with log.open('a',encoding='utf-8') as f: f.write('end:'+cmd+'\\n')",
    "if cmd=='search':",
    "    print(json.dumps({'ok':True,'results':[{'id':'m1','score':0.9,'memory':'流式召回命中'}]}))",
    "else:",
    "    print(json.dumps({'ok':True,'ids':['new-1']}))",
  ].join("\n"));
  configureMem0(dir, cli, 8000);
  const configPath = join(dir, "memory-config.json");
  const config = JSON.parse(readFileSync(configPath, "utf8"));
  config.recall.mode = "cue";
  writeFileSync(configPath, JSON.stringify(config));
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({
    choices: [{ message: { content: JSON.stringify({ should_save: true, memory: "用户偏好流式测试", reason: "稳定偏好" }) } }],
  }), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;
  const inject = makeMockPi();
  await loadExt("extensions/memory-inject/index.ts", inject);
  const sed = makeMockPi();
  await loadExt("extensions/mem0-autosediment.ts", sed);
  try {
    const end = sed.handlers.get("agent_end")![0]({ messages: [{ role: "user", content: "以后都用中文" }] }, {
      sessionManager: { getSessionFile: () => "s1", getBranch: () => [] },
    });
    // 等 add 先拿到进程内锁，再让流式线索消息进来。
    await new Promise((resolve) => setTimeout(resolve, 30));
    const out = await inject.handlers.get("input")![0]({
      text: "上次的偏好是什么？", source: "interactive", streamingBehavior: "followUp",
    });
    await end;
    assert.equal(out?.action, "transform");
    const lines = readFileSync(order, "utf8").trim().split("\n").map((line) => line.trim());
    const addEnd = lines.indexOf("end:add");
    const searchStart = lines.indexOf("start:search");
    assert.ok(addEnd >= 0, `add 应已执行: ${lines.join(",")}`);
    assert.ok(searchStart > addEnd, `search 必须在 add 结束后启动: ${lines.join(",")}`);
    const status = JSON.parse(readFileSync(join(dir, "tmp", "memory-status.json"), "utf8"));
    assert.equal(status.recallGate.reason, "cue-match-streaming");
    assert.match(String(status.mem0.detail), /召回注入 1 条/);
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

serialTest("withMem0Lock 跨模块实例共享队列（Pi 每个扩展独立 jiti 实例）", async () => {
  const runtimeUrl = pathToFileURL(join(PI_AGENT, "lib", "memory-runtime.ts")).href;
  const first = await import(`${runtimeUrl}?lock=1`);
  const second = await import(`${runtimeUrl}?lock=2`);
  const order: string[] = [];
  await Promise.all([
    first.withMem0Lock(async () => {
      order.push("a-start");
      await new Promise((resolve) => setTimeout(resolve, 40));
      order.push("a-end");
    }),
    second.withMem0Lock(async () => {
      order.push("b-start");
      await new Promise((resolve) => setTimeout(resolve, 5));
      order.push("b-end");
    }),
  ]);
  assert.deepEqual(order, ["a-start", "a-end", "b-start", "b-end"]);
});

serialTest("mem0 常驻服务：查询走服务而不是每次启动 CLI", async () => {
  const dir = makeTemp();
  process.env.PI_CODING_AGENT_DIR = dir;
  process.env.MEM0_WARM_RETRY_MS = "0";
  process.env.MEM0_WARM_READY_TIMEOUT_MS = "5000";
  const daemonLog = join(dir, "daemon-query.log");
  mkdirSync(join(dir, "scripts"), { recursive: true });
  // 假常驻服务：只实现 JSONL 协议并记录收到的查询，用于证明查询确实走了服务。
  writeFileSync(join(dir, "scripts", "mem0-daemon.py"), [
    "import json,sys",
    "from pathlib import Path",
    `log=Path(${JSON.stringify(daemonLog.replaceAll("\\", "/"))})`,
    "print(json.dumps({'event':'ready','protocol':1,'pid':0,'initMs':1}), flush=True)",
    "for line in sys.stdin:",
    "    req=json.loads(line); cmd=req.get('cmd'); rid=req.get('id')",
    "    if cmd=='status': out={'ok':True}",
    "    elif cmd=='search':",
    "        qs=[req.get('query','')]+req.get('also',[])",
    "        with log.open('a',encoding='utf-8') as f:",
    "            for q in qs: f.write(q+'\\n')",
    "        out={'ok':True,'results':[{'id':'warm-1','score':0.9,'memory':'常驻服务命中','created_at':'2026-11-11'}]}",
    "    elif cmd=='add': out={'ok':True,'ids':['warm-add']}",
    "    elif cmd=='delete': out={'ok':True,'deleted':req.get('id')}",
    "    else: out={'ok':False,'error':'unknown'}",
    "    out['id']=rid; print(json.dumps(out), flush=True)",
  ].join("\n"), "utf8");
  // CLI 若被启动会留下 marker；常驻服务可用时不应出现。
  const cliMarker = join(dir, "cli-called.marker");
  const cli = writeFakeMem0(dir, [
    "import json,sys",
    "from pathlib import Path",
    `Path(${JSON.stringify(cliMarker.replaceAll("\\", "/"))}).write_text('called',encoding='utf-8')`,
    "print(json.dumps({'ok':True,'results':[]}))",
  ].join("\n"));
  configureMem0(dir, cli, 8000);
  const mock = makeMockPi();
  await loadExt("extensions/memory-inject/index.ts", mock);
  try {
    const result = await mock.tools.get("memory_search").execute("warm", { query: "我的周报偏好" });
    assert.match(result.content[0].text, /常驻服务命中/);
    assert.doesNotMatch(result.content[0].text, /未获得可用的语义记忆/);
    assert.ok(readQueries(daemonLog).some((q) => q.includes("我的周报偏好")), "查询应发往常驻服务");
    assert.equal(existsSync(cliMarker), false, "常驻服务可用时不得启动 CLI");
    const status = JSON.parse(readFileSync(join(dir, "tmp", "memory-status.json"), "utf8"));
    assert.equal(status.mem0.warmMode, "warm");
    assert.equal(typeof status.mem0.warmInitMs, "number");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    delete process.env.MEM0_WARM_RETRY_MS;
    delete process.env.MEM0_WARM_READY_TIMEOUT_MS;
  }
});

serialTest("mem0 常驻服务启动失败时降级到冷启动 CLI", async () => {
  const dir = makeTemp();
  process.env.PI_CODING_AGENT_DIR = dir;
  process.env.MEM0_WARM_RETRY_MS = "0";
  process.env.MEM0_WARM_READY_TIMEOUT_MS = "5000";
  mkdirSync(join(dir, "scripts"), { recursive: true });
  writeFileSync(join(dir, "scripts", "mem0-daemon.py"), "import sys\nsys.exit(1)\n", "utf8");
  const { cli, log } = writeQueryLogCli(dir);
  configureMem0(dir, cli, 8000);
  const mock = makeMockPi();
  await loadExt("extensions/memory-inject/index.ts", mock);
  try {
    const result = await mock.tools.get("memory_search").execute("cold", { query: "降级查询" });
    assert.match(result.content[0].text, /<recalled-memory>/);
    assert.ok(readQueries(log).some((q) => q.includes("降级查询")), "降级后应由 CLI 执行");
    const status = JSON.parse(readFileSync(join(dir, "tmp", "memory-status.json"), "utf8"));
    assert.equal(status.mem0.warmMode, "cold");
    assert.match(String(status.mem0.warmLastError), /退出|初始化|未就绪/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    delete process.env.MEM0_WARM_RETRY_MS;
    delete process.env.MEM0_WARM_READY_TIMEOUT_MS;
  }
});

serialTest("probe 成功但最近 recall 失败时 /memory-status 显示独立的 runtime 与 recall 错误", async () => {
  const dir = makeTemp();
  process.env.PI_CODING_AGENT_DIR = dir;
  const cli = writeFakeMem0(dir, `import json,sys\ncmd=sys.argv[1]\nprint(json.dumps({"ok":True} if cmd=="status" else {"ok":False,"error":"recall exploded"}))\nsys.exit(0 if cmd=="status" else 1)\n`);
  configureMem0(dir, cli);
  const inject = makeMockPi();
  await loadExt("extensions/memory-inject/index.ts", inject);
  await inject.tools.get("memory_search").execute("fail", { query: "fail" });
  const statusMock = makeMockPi();
  await loadExt("extensions/pi-session-search.ts", statusMock);
  const { ctx, notes } = notifyCtx();
  await statusMock.commands.get("memory-status").handler("", ctx);
  assert.match(notes[0], /runtime\/probe:\s*ok/i);
  assert.match(notes[0], /recent recall:\s*(degraded|error)/i);
  assert.match(notes[0], /recall exploded/);
  rmSync(dir, { recursive: true, force: true });
});

serialTest("stdout JSON 错误可观察且环境密钥被脱敏", async () => {
  const dir = makeTemp();
  process.env.PI_CODING_AGENT_DIR = dir;
  process.env.TEST_MEM0_SECRET = "super-secret-value-123";
  const cli = writeFakeMem0(dir, `import json,os,sys\ncmd=sys.argv[1]\nif cmd=="status": print(json.dumps({"ok":True})); sys.exit(0)\nprint(json.dumps({"ok":False,"error":"Authorization Bearer "+os.environ["TEST_MEM0_SECRET"]}))\nsys.exit(1)\n`);
  configureMem0(dir, cli);
  const mock = makeMockPi();
  await loadExt("extensions/memory-inject/index.ts", mock);
  const { ctx, notes } = notifyCtx();
  await mock.commands.get("memory-add").handler("safe input", ctx);
  const statusText = readFileSync(join(dir, "tmp", "memory-status.json"), "utf8");
  assert.match(notes[0] + statusText, /Authorization|Bearer|redacted|已脱敏/i, "stdout JSON 错误应可观察");
  assert.doesNotMatch(notes[0] + statusText, /super-secret-value-123/, "不得泄露环境密钥值");
  delete process.env.TEST_MEM0_SECRET;
  rmSync(dir, { recursive: true, force: true });
});

serialTest("mem0-cli --json 的初始化异常也写 stdout 且先脱敏", () => {
  const dir = makeTemp();
  const secret = "cli-secret-value-456";
  const badConfig = join(dir, `bad-${secret}.json`);
  writeFileSync(badConfig, "{broken", "utf8");
  const r = spawnSync(PY, [MEM0_PY, "status", "--json"], {
    encoding: "utf8",
    env: { ...process.env, MEM0_CONFIG: badConfig, TEST_CLI_SECRET: secret },
  });
  assert.notEqual(r.status, 0);
  const parsed = JSON.parse(r.stdout.trim());
  assert.equal(parsed.ok, false);
  assert.doesNotMatch(r.stdout + r.stderr, new RegExp(secret));
  rmSync(dir, { recursive: true, force: true });
});

serialTest("add/search/delete 拒绝退出码为零但 JSON 无效或 ok 非 true 的伪成功", async () => {
  const cases = [
    { mode: "add", response: { ok: true, ids: [] }, command: "memory-add", arg: "x", expected: /失败|无效/ },
    { mode: "search", response: { ok: false, error: "search rejected" }, command: null, arg: "x", expected: /search rejected/ },
    { mode: "delete", response: { ok: true }, command: "memory-delete", arg: "m1", expected: /失败|无效/ },
  ];
  for (const c of cases) {
    const dir = makeTemp();
    process.env.PI_CODING_AGENT_DIR = dir;
    const responses = JSON.stringify({ status: { ok: true }, [c.mode]: c.response });
    const cli = writeFakeMem0(dir, `import json,sys\ncmd=sys.argv[1]\nresponses=json.loads(${JSON.stringify(responses)})\nprint(json.dumps(responses.get(cmd,{"ok":True,"results":[]})))\n`);
    configureMem0(dir, cli);
    const mock = makeMockPi();
    await loadExt("extensions/memory-inject/index.ts", mock);
    if (c.command) {
      const { ctx, notes } = notifyCtx();
      await mock.commands.get(c.command).handler(c.arg, ctx);
      assert.match(notes[0], c.expected, `${c.mode} 不得伪成功`);
    } else {
      await mock.tools.get("memory_search").execute("search", { query: c.arg });
      const status = JSON.parse(readFileSync(join(dir, "tmp", "memory-status.json"), "utf8")).mem0;
      assert.match(String(status.detail), c.expected, "search 的 ok:false 错误应进入状态");
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── session-recap ──

serialTest("session-recap 注入指令并落盘 recap，同一 (session,recap) 不重复", async () => {
  const dir = makeTemp();
  process.env.PI_CODING_AGENT_DIR = dir;
  const mock = makeMockPi();
  await loadExt("extensions/session-recap.ts", mock);

  const start = (mock.handlers.get("before_agent_start") ?? [])[0];
  const r0 = await start({ systemPrompt: "X" }, {});
  assert.match(r0.systemPrompt, /\[Session Recap\]/, "应注入 recap 指令");

  const sessionFile = join(dir, "sessions", "--D--Game-work-pi--", "2026-09-12T09-00-00-000Z_sess-recap.jsonl");
  const endHandler = (mock.handlers.get("agent_end") ?? [])[0];
  const ctx = { sessionManager: { getSessionFile: () => sessionFile } };
  const msgs = [{ role: "assistant", content: [{ type: "text", text: "完成了检索。\n📌 状态: 检索系统自检通过 | 下一步: 验证落盘" }] }];

  await endHandler({ messages: msgs }, ctx);
  const today = new Date();
  const dayFile = join(dir, "recaps", `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}.md`);
  assert.ok(existsSync(dayFile), "recap 日记文件应生成");
  const content1 = readFileSync(dayFile, "utf8");
  assert.match(content1, /检索系统自检通过/, "recap 行应落盘");
  assert.match(content1, /sess-recap\.jsonl/, "应记录会话文件名（Windows 路径正确取 basename）");

  // 再次触发相同 recap → 不重复
  await endHandler({ messages: msgs }, ctx);
  const content2 = readFileSync(dayFile, "utf8");
  const count = content2.split("\n").filter((l) => l.includes("检索系统自检通过")).length;
  assert.equal(count, 1, `同一 recap 不应重复写入，实际 ${count} 行`);

  // recap 状态记录成功
  const status = JSON.parse(readFileSync(join(dir, "tmp", "memory-status.json"), "utf8"));
  assert.equal(status.recap?.ok, true, "recap 状态应 ok");
  assert.ok(status.recap?.lastSuccessAt, "应记录最近成功时间");
  rmSync(dir, { recursive: true, force: true });
});

serialTest("session-recap 写入失败时状态标记 error（不中断主流程）", async () => {
  const dir = makeTemp();
  process.env.PI_CODING_AGENT_DIR = dir;
  const mock = makeMockPi();
  await loadExt("extensions/session-recap.ts", mock);
  const endHandler = (mock.handlers.get("agent_end") ?? [])[0];
  // 让 recaps 目录不可写：用一个文件占位同名目录
  rmSync(join(dir, "recaps"), { recursive: true, force: true });
  writeFileSync(join(dir, "recaps"), "not a dir", "utf8");
  const sessionFile = join(dir, "sessions", "x_sess.jsonl");
  const msgs = [{ role: "assistant", content: [{ type: "text", text: "📌 状态: 触发写入失败测试 | 下一步: 检查状态" }] }];
  await endHandler({ messages: msgs }, { sessionManager: { getSessionFile: () => sessionFile } });
  const status = JSON.parse(readFileSync(join(dir, "tmp", "memory-status.json"), "utf8"));
  assert.equal(status.recap?.ok, false, "写入失败应标记 ok=false");
  assert.equal(status.recap?.state, "error");
  assert.ok(status.recap?.detail, "应记录失败详情");
  rmSync(dir, { recursive: true, force: true });
});

// ── mem0-autosediment：agent_end 写入侧（LLM 事实筛选 + 受控写入）──

/** 假 mem0 CLI：status 恒 ok；add 把写入内容记到日志并按给定结果应答；其它命令返回空结果。 */
function writeAutosedCli(dir: string, addOutcome: string): { cli: string; log: string } {
  const log = join(dir, "autosed-log.txt");
  const cli = writeFakeMem0(dir, [
    "import json,sys",
    "from pathlib import Path",
    `log=Path(${JSON.stringify(log.replaceAll("\\", "/"))})`,
    "cmd=sys.argv[1]",
    "if cmd=='status':",
    "    print(json.dumps({'ok':True})); sys.exit(0)",
    "if cmd=='add':",
    "    with log.open('a',encoding='utf-8') as f: f.write('add '+sys.argv[2]+'\\n')",
    `    print(${JSON.stringify(addOutcome)}); sys.exit(0)`,
    "print(json.dumps({'ok':True,'results':[]}))",
  ].join("\n"));
  return { cli, log };
}

function readAutosedLog(p: string): string[] {
  try { return readFileSync(p, "utf8").split(/\r?\n/).filter(Boolean); } catch { return []; }
}

function readMem0WriteStatus(dir: string) {
  return JSON.parse(readFileSync(join(dir, "tmp", "memory-status.json"), "utf8")).mem0Write;
}

/** 滚动沉淀日志（tmp/autosediment.log）：与假 mem0 CLI 的 add 日志分开。 */
function readSedimentLog(dir: string): string[] {
  try { return readFileSync(join(dir, "tmp", "autosediment.log"), "utf8").split(/\r?\n/).filter(Boolean); }
  catch { return []; }
}

/**
 * agent_end 的 ctx：用 fetch mock 模拟筛选接口（实现已改为固定 provider + 模型）。
 * model:false 返回 404，模拟模型下架/网关不可用。restore 必须在测试 finally 中调用。
 */
function agentEndCtx(verdict: unknown, options: { model?: boolean } = {}) {
  const calls: string[] = [];
  const systems: string[] = [];
  // 自动沉淀成功后的 Telegram 推送也走全局 fetch；按 URL 与筛选接口分流。
  const telegrams: Array<{ url: string; body: any }> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    const url = typeof _input === "string" ? _input : _input instanceof URL ? _input.href : _input.url;
    const body = JSON.parse(String(init?.body ?? "{}"));
    if (url.startsWith("https://api.telegram.org/")) {
      telegrams.push({ url, body });
      return new Response(JSON.stringify({
        ok: true,
        result: { message_id: 4242, chat: { id: body.chat_id } },
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    systems.push(String(body.messages?.[0]?.content ?? ""));
    calls.push(String(body.messages?.[1]?.content ?? ""));
    if (options.model === false) {
      return new Response(JSON.stringify({ error: { message: "magpie knows no model" } }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(verdict) } }] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
  return {
    calls,
    systems,
    telegrams,
    restore: () => { globalThis.fetch = originalFetch; },
    ctx: {
      sessionManager: { getSessionFile: () => "C:/sessions/2026-09-17T00-00-00-000Z_sess-auto.jsonl" },
    } as any,
  };
}

function writeTelegramConfig(dir: string): void {
  writeFileSync(join(dir, "telegram.json"), JSON.stringify({
    profiles: { default: { botToken: "test-token", allowedUserId: 12345 } },
  }), "utf8");
}

/** 推送是 fire-and-forget；测试等待其异步链路完成，避免 sleep 固定时长造成 flaky。 */
async function waitFor(check: () => boolean, timeoutMs = 1000): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error("waitFor timeout");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

serialTest("写入侧：LLM 判定值得沉淀时以提炼句写入 mem0，状态可见且同一消息不重复筛选", async () => {
  const dir = makeTemp();
  process.env.PI_CODING_AGENT_DIR = dir;
  const { cli, log } = writeAutosedCli(dir, '{"ok":true,"ids":["new-1"]}');
  configureMem0(dir, cli);
  const mock = makeMockPi();
  await loadExt("extensions/mem0-autosediment.ts", mock);
  const handler = mock.handlers.get("agent_end")![0];
  const { ctx, calls, restore } = agentEndCtx({ should_save: true, memory: "用户偏好中文回复。", reason: "稳定偏好" });
  const messages = [{ role: "user", content: [{ type: "text", text: "以后都用中文回复我" }] }];
  try {
    await handler({ messages }, ctx);
    assert.equal(calls.length, 1, "应调用一次事实筛选模型");
    assert.deepEqual(readAutosedLog(log), ["add 用户偏好中文回复。"], "应写入提炼后的陈述句而非原话");
    const status = readMem0WriteStatus(dir);
    assert.equal(status.ok, true, "写入成功应记 ok");
    assert.match(String(status.detail), /写入 1 条/);

    // agent_end 可能因重试/auto-compact 重复触发：同一消息不得重复问模型或重复写入
    await handler({ messages }, ctx);
    assert.equal(calls.length, 1, "同一消息不应重复筛选");
    assert.equal(readAutosedLog(log).length, 1, "同一消息不应重复写入");
  } finally { restore(); rmSync(dir, { recursive: true, force: true }); }
});

serialTest("写入侧：自动沉淀成功后向配对 Telegram 推送“已记忆”", async () => {
  const dir = makeTemp();
  process.env.PI_CODING_AGENT_DIR = dir;
  const { cli } = writeAutosedCli(dir, '{"ok":true,"ids":["new-1"]}');
  configureMem0(dir, cli);
  writeTelegramConfig(dir);
  const mock = makeMockPi();
  await loadExt("extensions/mem0-autosediment.ts", mock);
  const handler = mock.handlers.get("agent_end")![0];
  const { ctx, telegrams, restore } = agentEndCtx({ should_save: true, memory: "用户偏好中文回复。", reason: "稳定偏好" });
  const messages = [{ role: "user", content: [{ type: "text", text: "以后都用中文回复我" }] }];
  try {
    await handler({ messages }, ctx);
    await waitFor(() => readSedimentLog(dir).some((line) => line.includes("notify-ok")));
    assert.equal(telegrams.length, 1, "成功写入后应发一条 Telegram 推送");
    assert.equal(telegrams[0].body.chat_id, 12345, "只发给 paired owner");
    assert.equal(telegrams[0].body.text, "🧠 已记忆：用户偏好中文回复。");
    assert.equal(telegrams[0].body.link_preview_options.is_disabled, true);
    assert.match(telegrams[0].url, /\/sendMessage$/, "应调用 Bot API sendMessage");
  } finally { restore(); rmSync(dir, { recursive: true, force: true }); }
});

serialTest("写入侧：mem0 判重合并时推送带合并前缀，仍提示已记忆", async () => {
  const dir = makeTemp();
  process.env.PI_CODING_AGENT_DIR = dir;
  const { cli } = writeAutosedCli(dir, '{"ok":true,"ids":[]}');
  configureMem0(dir, cli);
  writeTelegramConfig(dir);
  const mock = makeMockPi();
  await loadExt("extensions/mem0-autosediment.ts", mock);
  const handler = mock.handlers.get("agent_end")![0];
  const { ctx, telegrams, restore } = agentEndCtx({ should_save: true, memory: "用户偏好中文回复。", reason: "稳定偏好" });
  const messages = [{ role: "user", content: [{ type: "text", text: "以后都用中文回复我" }] }];
  try {
    await handler({ messages }, ctx);
    await waitFor(() => readSedimentLog(dir).some((line) => line.includes("notify-ok")));
    assert.equal(telegrams.length, 1, "合并也应提示，避免用户误以为没有保存");
    assert.equal(telegrams[0].body.text, "🧠 已记忆：（已有相似记忆，已合并）用户偏好中文回复。");
  } finally { restore(); rmSync(dir, { recursive: true, force: true }); }
});

serialTest("写入侧：LLM 判定不值得沉淀时不写入，状态记录跳过原因", async () => {
  const dir = makeTemp();
  process.env.PI_CODING_AGENT_DIR = dir;
  const { cli, log } = writeAutosedCli(dir, '{"ok":true,"ids":["never"]}');
  configureMem0(dir, cli);
  const mock = makeMockPi();
  await loadExt("extensions/mem0-autosediment.ts", mock);
  const handler = mock.handlers.get("agent_end")![0];
  const { ctx, restore } = agentEndCtx({ should_save: false, memory: "", reason: "一次性提问，不是长期事实" });
  try {
    await handler({ messages: [{ role: "user", content: [{ type: "text", text: "帮我看看部署脚本怎么改" }] }] }, ctx);
    assert.equal(readAutosedLog(log).length, 0, "判定不值得时不得写入 mem0");
    const status = readMem0WriteStatus(dir);
    assert.equal(status.ok, true);
    assert.match(String(status.detail), /跳过/);
    assert.match(String(status.detail), /一次性提问/);
  } finally { restore(); rmSync(dir, { recursive: true, force: true }); }
});

serialTest("写入侧：纯指令/寒暄不进入筛选；筛选接口不可用时记为 degraded 且不伪装成跳过", async () => {
  const dir = makeTemp();
  process.env.PI_CODING_AGENT_DIR = dir;
  const { cli, log } = writeAutosedCli(dir, '{"ok":true,"ids":["never"]}');
  configureMem0(dir, cli);
  const mock = makeMockPi();
  await loadExt("extensions/mem0-autosediment.ts", mock);
  const handler = mock.handlers.get("agent_end")![0];
  const chitChat = agentEndCtx({ should_save: true, memory: "不应发生", reason: "" });
  const noModel = agentEndCtx(null, { model: false });
  try {
    // 寒暄在本地就被拦掉，连模型都不调用
    await handler({ messages: [{ role: "user", content: [{ type: "text", text: "好的" }] }] }, chitChat.ctx);
    assert.equal(chitChat.calls.length, 0, "纯确认不应触发筛选模型");

    // 筛选接口 404（模型下架）→ 记为 degraded，不能伪装成“判定不值得沉淀”
    await handler({ messages: [{ role: "user", content: [{ type: "text", text: "记住我喜欢深色主题" }] }] }, noModel.ctx);
    assert.equal(readAutosedLog(log).length, 0, "筛选失败时不得写入");
    const status = readMem0WriteStatus(dir);
    assert.equal(status.ok, false, "筛选失败必须记失败，不能伪装成业务跳过");
    assert.equal(status.state, "degraded");
    assert.equal(status.errorClass, "model-unavailable");
    assert.match(String(status.detail), /筛选失败/);
    assert.match(String(status.detail), /auto\/deepseek-v4\.1-flash/);
    assert.ok(readSedimentLog(dir).some((line) => line.includes("filter-failed")), "滚动日志应记录筛选失败");
  } finally { noModel.restore(); chitChat.restore(); rmSync(dir, { recursive: true, force: true }); }
});

serialTest("写入侧：add 伪成功（退码 0 但 ok 非 true）记为 degraded 且可观察", async () => {
  const dir = makeTemp();
  process.env.PI_CODING_AGENT_DIR = dir;
  const { cli } = writeAutosedCli(dir, '{"ok":false,"error":"vector store exploded"}');
  configureMem0(dir, cli);
  const mock = makeMockPi();
  await loadExt("extensions/mem0-autosediment.ts", mock);
  const handler = mock.handlers.get("agent_end")![0];
  const { ctx, restore } = agentEndCtx({ should_save: true, memory: "用户偏好深色主题。", reason: "稳定偏好" });
  try {
    await handler({ messages: [{ role: "user", content: [{ type: "text", text: "记住我喜欢深色主题" }] }] }, ctx);
    const status = readMem0WriteStatus(dir);
    assert.equal(status.ok, false, "伪成功必须记为失败");
    assert.equal(status.state, "degraded");
    assert.match(String(status.detail), /vector store exploded/);
    assert.ok(readSedimentLog(dir).some((line) => line.includes("write-failed")), "滚动日志应记录写入失败");
  } finally { restore(); rmSync(dir, { recursive: true, force: true }); }
});

serialTest("/memory-status 展示 mem0 写入侧状态", async () => {
  const dir = makeTemp();
  process.env.PI_CODING_AGENT_DIR = dir;
  mkdirSync(join(dir, "tmp"), { recursive: true });
  writeFileSync(join(dir, "tmp", "memory-status.json"), JSON.stringify({
    mem0Write: { ok: true, state: "ok", lastSuccessAt: "2026-09-17T09:00:00.000Z", durationMs: 13700, detail: "写入 1 条: 用户偏好中文回复。" },
  }), "utf8");
  const mock = makeMockPi();
  await loadExt("extensions/pi-session-search.ts", mock);
  const { ctx, notes } = notifyCtx();
  try {
    await mock.commands.get("memory-status").handler("", ctx);
    const out = notes[0];
    assert.match(out, /mem0 write:\s*ok/, "应展示写入侧状态");
    assert.match(out, /写入 1 条/, "应展示最近一次写入结果");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

serialTest("按需模式：普通回合不请求 Jev/mem0；快照在新会话刷新；主 Agent 可保存记忆", async () => {
  const dir = makeTemp();
  process.env.PI_CODING_AGENT_DIR = dir;
  const configPath = join(dir, "memory-config.json");
  const config = JSON.parse(readFileSync(configPath, "utf8"));
  config.recall.mode = "on-demand"; // 轻量模式仍可显式选择，但不再是默认。
  config.autoSediment = false;
  config.recallGate = { mode: "active" };
  writeFileSync(configPath, JSON.stringify(config));
  const mock = makeMockPi();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("不应请求网络"); };
  try {
    await loadExt("extensions/memory-inject/index.ts", mock);
    const start = mock.handlers.get("before_agent_start")![0];
    const first = await start({ prompt: "你好", systemPrompt: "BASE" }, {});
    assert.match(first.systemPrompt, /用户偏好中文回复/);
    assert.doesNotMatch(first.message?.content ?? "", /<recalled-memory>/);
    const status = JSON.parse(readFileSync(join(dir, "tmp", "memory-status.json"), "utf8"));
    assert.equal(status.mem0, undefined, "不启动 Python probe 或 search");
    assert.equal(status.recallGate.mode, "on-demand");
    const tool = mock.tools.get("memory");
    const saved = await tool.execute("save", { action: "add", target: "user", content: "用户喜欢深色主题。" });
    assert.equal(JSON.parse(saved.content[0].text).success, true);
    assert.match(readFileSync(join(dir, "user.md"), "utf8"), /深色主题/);
    const updated = await start({ prompt: "继续", systemPrompt: "BASE" }, {});
    assert.match(updated.systemPrompt, /深色主题/, "记忆变化同步进系统提示");
    assert.equal(updated.message, undefined, "不再每轮追加完整记忆");
    await mock.handlers.get("session_start")![0]({}, {});
    assert.match((await start({ prompt: "新会话", systemPrompt: "BASE" }, {})).systemPrompt, /深色主题/);
    await loadExt("extensions/mem0-autosediment.ts", mock);
    const { ctx, calls, restore: restoreSediment } = agentEndCtx({ should_save: true, memory: "不应发生" });
    await mock.handlers.get("agent_end")![0]({ messages: [{ role: "user", content: "记住我喜欢深色主题" }] }, ctx);
    assert.equal(calls.length, 0, "默认不额外调用筛选模型");
    restoreSediment();
  } finally { globalThis.fetch = originalFetch; rmSync(dir, { recursive: true, force: true }); }
});

serialTest("变化的召回只追加消息，SDK 转换后旧上下文前缀保持原样", async () => {
  const dir = makeTemp();
  process.env.PI_CODING_AGENT_DIR = dir;
  const { cli } = writeQueryLogCli(dir);
  configureMem0(dir, cli, 8000);
  const mock = makeMockPi();
  await loadExt("extensions/memory-inject/index.ts", mock);
  const start = mock.handlers.get("before_agent_start")![0];
  const end = mock.handlers.get("agent_end")![0];
  const { convertToLlm } = await import("@earendil-works/pi-coding-agent");
  try {
    const first = await start({ prompt: "第一个主题", systemPrompt: "BASE" }, {});
    assert.equal(mock.entries.length, 0, "before_agent_start 不应写入快照条目以免推进 Relay leafId");
    await end({}, {});
    const second = await start({ prompt: "第二个主题", systemPrompt: "BASE" }, {});
    await end({}, {});
    assert.equal(first.systemPrompt, second.systemPrompt);
    assert.doesNotMatch(first.systemPrompt, /命中:|<recalled-memory>/);
    assert.match(first.message.content, /第一个主题/);
    assert.match(second.message.content, /第二个主题/);
    assert.equal(second.message.display, false);
    const history: any[] = [
      { role: "user", content: "第一个主题", timestamp: 1 },
      { role: "custom", ...first.message, timestamp: 2 },
    ];
    const initial = convertToLlm(history);
    const next = convertToLlm([...history,
      { role: "user", content: "第二个主题", timestamp: 3 },
      { role: "custom", ...second.message, timestamp: 4 },
    ]);
    assert.deepEqual(next.slice(0, initial.length), initial);
    assert.match(JSON.stringify(next.at(-1)), /第二个主题/);
    const status = readFileSync(join(dir, "tmp", "memory-status.json"), "utf8");
    assert.doesNotMatch(status, /第一个主题|第二个主题|用户偏好中文回复/);
    assert.equal(JSON.parse(status).memoryContext.snapshotPersisted, true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

serialTest("常驻记忆修改、删除和恢复原文同步系统快照，重载使用最后一个快照", async () => {
  const dir = makeTemp();
  process.env.PI_CODING_AGENT_DIR = dir;
  const original = readFileSync(join(dir, "user.md"), "utf8");
  const mock = makeMockPi();
  await loadExt("extensions/memory-inject/index.ts", mock);
  const start = mock.handlers.get("before_agent_start")![0];
  const end = mock.handlers.get("agent_end")![0];
  try {
    const first = await start({ prompt: "继续", systemPrompt: "BASE" }, {});
    await end({}, {});
    const saved = await mock.tools.get("memory").execute("replace", {
      action: "replace", target: "user", old_text: "用户偏好中文回复。", content: "用户偏好英文回复。",
    });
    assert.equal(JSON.parse(saved.content[0].text).success, true);
    const updated = await start({ prompt: "继续", systemPrompt: "BASE" }, {});
    await end({}, {});
    assert.match(updated.systemPrompt, /用户偏好英文回复/);
    assert.doesNotMatch(updated.systemPrompt, /用户偏好中文回复/);
    assert.equal(updated.message, undefined);
    writeFileSync(join(dir, "user.md"), original);
    const reverted = await start({ prompt: "继续", systemPrompt: "BASE" }, {});
    await end({}, {});
    assert.equal(reverted.systemPrompt, first.systemPrompt);
    assert.equal(reverted.message, undefined);
    rmSync(join(dir, "user.md")); rmSync(join(dir, "memory.md"));
    const removed = await start({ prompt: "继续", systemPrompt: "BASE" }, {});
    await end({}, {});
    assert.doesNotMatch(removed.systemPrompt, /<memory>/);
    assert.doesNotMatch(removed.systemPrompt, /用户偏好中文回复|用户偏好英文回复/);
    assert.equal(removed.message, undefined);
    // 全新扩展实例模拟进程重启，仅使用会话记录恢复，不依赖模块内变量。
    for (const reason of ["startup", "reload", "resume"]) {
      const restored = makeMockPi();
      await loadExt("extensions/memory-inject/index.ts", restored);
      await restored.handlers.get("session_start")![0]({ reason }, { sessionManager: { getEntries: () => mock.entries } });
      const next = await restored.handlers.get("before_agent_start")![0]({ prompt: "继续", systemPrompt: "BASE" }, {});
      assert.equal(next.systemPrompt, removed.systemPrompt, reason);
      assert.equal(next.message, undefined, reason);
    }
    for (const reason of ["new", "fork"]) {
      await mock.handlers.get("session_start")![0]({ reason }, { sessionManager: { getEntries: () => mock.entries } });
      const fresh = await start({ prompt: "新会话", systemPrompt: "BASE" }, {});
      assert.doesNotMatch(fresh.systemPrompt, /用户偏好中文回复|<memory>/);
      assert.equal(fresh.message, undefined);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

serialTest("空快照可同步更新，之后创建文件立即进入系统提示；上游系统规则仍能更新", async () => {
  const dir = makeTemp();
  process.env.PI_CODING_AGENT_DIR = dir;
  rmSync(join(dir, "memory.md")); rmSync(join(dir, "user.md"));
  const mock = makeMockPi();
  await loadExt("extensions/memory-inject/index.ts", mock);
  const start = mock.handlers.get("before_agent_start")![0];
  const end = mock.handlers.get("agent_end")![0];
  try {
    const first = await start({ prompt: "继续", systemPrompt: "BASE" }, {});
    assert.equal(mock.entries.length, 0);
    await end({}, {});
    writeFileSync(join(dir, "user.md"), "用户偏好简洁回复。", "utf8");
    const added = await start({ prompt: "继续", systemPrompt: "BASE" }, {});
    await end({}, {});
    assert.notEqual(added.systemPrompt, first.systemPrompt);
    assert.match(added.systemPrompt, /用户偏好简洁回复/);
    assert.equal(added.message, undefined);
    const changedBase = await start({ prompt: "继续", systemPrompt: "NEW_RULES" }, {});
    assert.match(changedBase.systemPrompt, /NEW_RULES/);
    assert.doesNotMatch(changedBase.systemPrompt, /BASE/);
    assert.equal(mock.entries[0].data.content, null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

serialTest("召回成功后失败或空结果不重复注入旧结果，系统提示仍稳定", async () => {
  const dir = makeTemp();
  process.env.PI_CODING_AGENT_DIR = dir;
  const cli = writeFakeMem0(dir, `import json,sys
if sys.argv[1]=='status': out={'ok':True}
elif sys.argv[2]=='空': out={'ok':True,'results':[]}
elif sys.argv[2]=='失败': out={'ok':False,'error':'test failure'}
else: out={'ok':True,'results':[{'id':'a','score':0.9,'memory':'只应出现在成功回合'}]}
print(json.dumps(out))
`);
  configureMem0(dir, cli, 8000);
  const mock = makeMockPi();
  await loadExt("extensions/memory-inject/index.ts", mock);
  const start = mock.handlers.get("before_agent_start")![0];
  try {
    const success = await start({ prompt: "成功", systemPrompt: "BASE" }, {});
    assert.match(success.message.content, /只应出现在成功回合/);
    for (const prompt of ["空", "失败"]) {
      const next = await start({ prompt, systemPrompt: "BASE" }, {});
      assert.equal(next.systemPrompt, success.systemPrompt);
      assert.equal(next.message, undefined);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

serialTest("快照持久化失败可观察且不阻断回答，后续回合重试保存；before_agent_start 不推进会话条目", async () => {
  const dir = makeTemp();
  process.env.PI_CODING_AGENT_DIR = dir;
  const mock = makeMockPi();
  const save = mock.api.appendEntry;
  mock.api.appendEntry = () => { throw Error("disk unavailable"); };
  await loadExt("extensions/memory-inject/index.ts", mock);
  const start = mock.handlers.get("before_agent_start")![0];
  const end = mock.handlers.get("agent_end")![0];
  try {
    const first = await start({ prompt: "继续", systemPrompt: "BASE" }, {});
    let status = JSON.parse(readFileSync(join(dir, "tmp", "memory-status.json"), "utf8"));
    assert.equal(status.memoryContext.snapshotPersisted, false);
    assert.equal(mock.entries.length, 0);
    await end({}, {});
    status = JSON.parse(readFileSync(join(dir, "tmp", "memory-status.json"), "utf8"));
    assert.equal(status.memoryContext.state, "degraded");
    assert.equal(status.memoryContext.snapshotPersisted, false);
    mock.api.appendEntry = save;
    const next = await start({ prompt: "继续", systemPrompt: "BASE" }, {});
    assert.equal(next.systemPrompt, first.systemPrompt);
    assert.equal(mock.entries.length, 0, "持久化仍延后到 agent_end，不在 before_agent_start 改写 leafId");
    await end({}, {});
    status = JSON.parse(readFileSync(join(dir, "tmp", "memory-status.json"), "utf8"));
    assert.equal(status.memoryContext.snapshotPersisted, true);
    assert.equal(status.memoryContext.state, "ok");
    assert.equal(mock.entries.length, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

serialTest("常驻记忆去重：好习惯仅注入 <rules> 一次，不再在 <memory> 重复出现；纯规则文件不生成空 <memory>", async () => {
  const dir = makeTemp();
  process.env.PI_CODING_AGENT_DIR = dir;
  const mock = makeMockPi();
  await loadExt("extensions/memory-inject/index.ts", mock);
  const start = mock.handlers.get("before_agent_start")![0];
  try {
    const first = await start({ prompt: "继续", systemPrompt: "BASE" }, {});
    const sp: string = first.systemPrompt;
    assert.match(sp, /<rules>\s*- 交付前先自测\s*<\/rules>/, "好习惯应进入置顶 rules");
    assert.equal(sp.split("交付前先自测").length - 1, 1, "好习惯条目不应在 <memory> 中重复出现第二次");
    assert.match(sp, /<memory>[\s\S]*工作台在 D 盘[\s\S]*用户偏好中文回复[\s\S]*<\/memory>/, "其余事实与 user.md 仍保留");
    assert.match(sp, /勿主动背诵上述内部边界/, "应包含抑制内部套话复读的提示");
    const status = JSON.parse(readFileSync(join(dir, "tmp", "memory-status.json"), "utf8"));
    assert.ok(status.memoryContext.dedupedRulesChars > 0, "状态应记录去重节省字符数");

    // 仅含好习惯且无 user.md 时，不应注入空壳 <memory>
    rmSync(join(dir, "user.md"));
    writeFileSync(join(dir, "memory.md"), "# Memory\n\n<!-- 注释 -->\n\n## 好习惯\n- 只留规则不留杂项\n", "utf8");
    const rulesOnly = await start({ prompt: "继续", systemPrompt: "BASE" }, {});
    assert.match(rulesOnly.systemPrompt, /<rules>\s*- 只留规则不留杂项\s*<\/rules>/);
    assert.doesNotMatch(rulesOnly.systemPrompt, /<memory>/, "剥离规则后无正文时不应注入空 <memory>");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

serialTest("session-recap 静默提取模式：不注入末尾尾巴指令，agent_end 仍静默落盘摘要", async () => {
  const dir = makeTemp();
  process.env.PI_CODING_AGENT_DIR = dir;
  const cfgPath = join(dir, "memory-config.json");
  const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
  cfg.recap = { injectPrompt: false };
  writeFileSync(cfgPath, JSON.stringify(cfg), "utf8");

  const mock = makeMockPi();
  await loadExt("extensions/session-recap.ts", mock);
  await loadExt("extensions/pi-session-search.ts", mock);
  try {
    const start = mock.handlers.get("before_agent_start")![0];
    const r0 = await start({ systemPrompt: "CLEAN_BASE" }, {});
    assert.equal(r0, undefined, "静默模式下不应向 systemPrompt 注入 [Session Recap] 指令");

    const sessionFile = join(dir, "sessions", "--D--Game-work-pi--", "2026-11-29T10-00-00-000Z_silent-recap.jsonl");
    const endHandler = mock.handlers.get("agent_end")![0];
    await endHandler(
      { messages: [{ role: "assistant", content: [{ type: "text", text: "已完成首字延迟与提示词去噪改造。后续观察真实会话耗时。" }] }] },
      { sessionManager: { getSessionFile: () => sessionFile } },
    );
    const status = JSON.parse(readFileSync(join(dir, "tmp", "memory-status.json"), "utf8"));
    assert.equal(status.recap?.ok, true);
    assert.equal(status.recap?.mode, "silent");
    assert.ok(existsSync(status.recap.lastWrittenFile), "静默模式仍应生成日记文件");
    assert.match(readFileSync(status.recap.lastWrittenFile, "utf8"), /已完成首字延迟与提示词去噪改造/);

    const { ctx, notes } = notifyCtx();
    await mock.commands.get("memory-status").handler("", ctx);
    assert.match(notes[0], /模式:\s*静默提取/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

serialTest("pi-session-search 主实例空闲时在 agent_settled 异步增量建索引，忙碌或普通实例不触发", async () => {
  const dir = makeTemp();
  process.env.PI_CODING_AGENT_DIR = dir;
  const cfgPath = join(dir, "memory-config.json");
  const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
  cfg.search.backgroundMinIntervalMs = 0;
  writeFileSync(cfgPath, JSON.stringify(cfg), "utf8");
  seedSession(dir, "bg-idle-sess", "D:/Game/work-pi", "异步空闲增量索引验证词");

  const prevRole = process.env.PI_AGENT_WORKSPACE_ROLE;
  let mainMock: MockPi | undefined;
  try {
    // 普通交互实例（非 main）不注册后台 agent_settled 索引
    delete process.env.PI_AGENT_WORKSPACE_ROLE;
    const cliMock = makeMockPi();
    await loadExt("extensions/pi-session-search.ts", cliMock);
    assert.equal((cliMock.handlers.get("agent_settled") ?? []).length, 0, "非 main 实例不挂后台定时索引");

    // main 实例注册 agent_settled：忙碌时跳过，空闲时异步建好索引
    process.env.PI_AGENT_WORKSPACE_ROLE = "main";
    mainMock = makeMockPi();
    await loadExt("extensions/pi-session-search.ts", mainMock);
    const settled = mainMock.handlers.get("agent_settled")?.[0];
    assert.ok(settled, "main 实例应注册 agent_settled 空闲索引");

    settled({}, { isIdle: () => false, hasPendingMessages: () => false });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(existsSync(cfg.search.dbPath), false, "非空闲状态不得抢跑后台索引");

    settled({}, { isIdle: () => true, hasPendingMessages: () => false });
    const statusPath = join(dir, "tmp", "memory-status.json");
    // index.db 在 sqlite3.connect 时即已建文件，远早于 FTS5 建表、提交和状态落盘；
    // 统一按合理总时限轮询 memory-status.json，避免冷启动或高负载下只等 1 秒误超时。
    const deadlineMs = 15_000;
    const waitStart = Date.now();
    let status: any;
    while (Date.now() - waitStart < deadlineMs) {
      try {
        if (existsSync(statusPath)) {
          const parsed = JSON.parse(readFileSync(statusPath, "utf8"));
          if (parsed?.sessionIndex?.trigger === "background-idle") {
            status = parsed;
            break;
          }
        }
      } catch {
        // 状态文件正在原子替换或尚未就绪，下一轮重试读取
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    if (!status) {
      const inflightMap = (globalThis as unknown as Record<symbol, Map<string, Promise<unknown>> | undefined>)[
        Symbol.for("work-pi.session-index.inflight.v1")
      ];
      const raw = existsSync(statusPath) ? readFileSync(statusPath, "utf8") : "<missing>";
      assert.fail(
        `agent_settled 后台增量索引在 ${Date.now() - waitStart}ms 内未落盘 sessionIndex 状态` +
        ` (dbExists=${existsSync(cfg.search.dbPath)}, inflight=${Boolean(inflightMap?.has(cfg.search.dbPath))},` +
        ` python=${cfg.search.python}, status=${raw})`,
      );
    }
    assert.equal(existsSync(cfg.search.dbPath), true, "后台索引完成后 index.db 应存在");
    assert.equal(status.sessionIndex?.ok, true, `后台索引应成功: ${status.sessionIndex?.detail ?? ""}`);
    assert.equal(status.sessionIndex?.trigger, "background-idle");
    assert.equal(status.sessionIndex?.sessions, 1);
  } finally {
    const shutdowns = mainMock?.handlers.get("session_shutdown") ?? [];
    for (const fn of shutdowns) fn();
    const inflight = (globalThis as unknown as Record<symbol, Map<string, Promise<unknown>> | undefined>)[
      Symbol.for("work-pi.session-index.inflight.v1")
    ]?.get(cfg.search.dbPath);
    if (inflight) await inflight.catch(() => undefined);
    if (prevRole === undefined) delete process.env.PI_AGENT_WORKSPACE_ROLE;
    else process.env.PI_AGENT_WORKSPACE_ROLE = prevRole;
    rmSync(dir, { recursive: true, force: true });
  }
});
