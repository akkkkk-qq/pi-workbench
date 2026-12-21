// memory-runtime — 记忆子系统共享运行时（配置解析 / 受控 Python 调用 / 状态落盘）
// 被 extensions/pi-session-search.ts、extensions/session-recap.ts、extensions/memory-inject 共用。
// 放在 lib/（而非 extensions/）下，避免被 pi 的扩展发现机制当作扩展加载。
//
// 原则：
// - 所有 Python 调用都显式指定解释器 + 脚本路径 + 参数数组（execFile），
//   绝不把 .py 当可执行文件启动，绝不拼 PowerShell 命令字符串。
// - 状态文件与任何输出中不得包含密钥或完整私密记忆内容。
import { execFile, spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { JEV_PROVIDERS, type RecallGateConfig, type RecallGateMode, type JevProvider } from "./jev-recall-gate.ts";

export function piDir(): string {
  return process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
}

// ── 配置 ──────────────────────────────────────────────────────

export interface SearchConfig {
  python: string;
  script: string;
  sessionsDir: string;
  dbPath: string;
  indexTimeoutMs: number;
  searchTimeoutMs: number;
  /** 主实例在 agent_settled 空闲时异步增量更新索引，减少检索时的同步等待；默认开启。 */
  backgroundIndex: boolean;
  /** 空闲异步增量索引最小间隔（毫秒），防止连续短回合频繁写库。 */
  backgroundMinIntervalMs: number;
}

export interface RecapConfig {
  /** 是否在系统提示词要求每轮末尾输出 `📌 状态 | 下一步`；false 时不污染回复文案，仍静默提取落盘。 */
  injectPrompt: boolean;
}

export interface Mem0Config {
  enabled: boolean;
  python: string;
  cli: string;
  /** 常驻服务脚本；空/不存在时退回每次冷启动 CLI。 */
  daemon: string;
  configPath: string;
  userId: string;
  dataDir: string;
  timeoutMs: number;
  /** 注入 mem0 子进程的额外环境变量（如 HF_ENDPOINT/HF_HUB_OFFLINE）。值不得含密钥。 */
  extraEnv: Record<string, string>;
}

export interface RecallConfig {
  // automatic：每轮前置召回；cue：仅当当前消息命中本地回忆线索时召回（2026-11-10 起的默认）；
  // on-demand：从不自动召回，只由 memory_search 工具 / /memory-search 触发。
  mode: "on-demand" | "automatic" | "cue";
  budgetMs: number;
  maxItems: number;
  maxItemChars: number;
  maxTotalChars: number;
  // 相关度下限（原始 score）：低于该值的命中不注入，0 表示不过滤。
  // 与下面两个标签阈值分开，标签只影响呈现措辞，不影响是否注入。
  minScore: number;
  // 召回条目按原始 score 标注「有印象/确定」的下限，仅影响呈现给模型的信任提示。
  // 分数分布随 embedding 模型变化，换模型须按同库实测重新校准（2026-10-24 jina-zh 依据见 README-memory 专节）。
  impressionThreshold: number;
  confidentThreshold: number;
}

/** agent_end 自动沉淀的事实筛选出口（固定 provider + 模型，失败一律降级不写入）。 */
export interface SedimentConfig {
  baseUrl: string;
  model: string;
  timeoutMs: number;
  /** 自动沉淀写入成功后是否向配对 Telegram 私聊推送“已记忆”；默认开启。 */
  notifyTelegram: boolean;
}

/** L3 跨 Agent 工程账本（Obelisk CLI，只读按需下钻，绝不自动注入主上下文）。 */
export interface ObeliskConfig {
  enabled: boolean;
  /** obelisk.js 入口路径（通过 process.execPath 直接执行，避免 Windows shell/.cmd 转义问题）或 PATH 可执行名。 */
  cli: string;
  /** OBELISK_HOME 根目录（含无 BOM 的 settings.json 与 obelisk.sqlite）。 */
  home: string;
  queryTimeoutMs: number;
  buildTimeoutMs: number;
}

export interface MemoryConfig {
  search: SearchConfig;
  recap: RecapConfig;
  mem0: Mem0Config;
  recall: RecallConfig;
  recallGate: RecallGateConfig;
  // agent_end 事实筛选的出口；不配置时使用本地 Magpie 网关的默认模型。
  sediment: SedimentConfig;
  // 回合末模型筛选 + mem0 写入开关；默认开启，显式 false 可关闭。
  autoSediment: boolean;
  /** L3 跨 Agent 工程账本（Obelisk）配置。 */
  obelisk: ObeliskConfig;
}

const RECALL_GATE_DEFAULTS: RecallGateConfig = {
  provider: "typesafe",
  mode: "off",
  timeoutMs: 1_200,
  skipChoiceConfidence: 0.85,
  skipNeedsSemanticRecall: 0.15,
};

function parseRecallGate(raw: unknown): RecallGateConfig {
  if (raw === undefined) return { ...RECALL_GATE_DEFAULTS };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ...RECALL_GATE_DEFAULTS, configError: "recallGate 必须是对象" };
  }
  const value = raw as Record<string, unknown>;
  const envProvider = process.env.JEV_RECALL_GATE_PROVIDER;
  const providerValue = envProvider ?? value.provider ?? RECALL_GATE_DEFAULTS.provider;
  const envMode = process.env.JEV_RECALL_GATE_MODE;
  const modeValue = envMode ?? value.mode ?? RECALL_GATE_DEFAULTS.mode;
  const timeoutValue = process.env.JEV_RECALL_GATE_TIMEOUT_MS ?? value.timeoutMs ?? RECALL_GATE_DEFAULTS.timeoutMs;
  const confidenceValue = value.skipChoiceConfidence ?? RECALL_GATE_DEFAULTS.skipChoiceConfidence;
  const noulValue = value.skipNeedsSemanticRecall ?? RECALL_GATE_DEFAULTS.skipNeedsSemanticRecall;
  const errors: string[] = [];
  if (typeof providerValue !== "string" || !JEV_PROVIDERS.includes(providerValue as JevProvider)) {
    errors.push(`provider 无效（只接受 ${JEV_PROVIDERS.join(" / ")}）`);
  }
  if (modeValue !== "off" && modeValue !== "shadow" && modeValue !== "active") errors.push("mode 无效");
  const timeoutMs = typeof timeoutValue === "number" ? timeoutValue : Number(timeoutValue);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 1_500) errors.push("timeoutMs 须为 1..1500 的整数");
  if (typeof confidenceValue !== "number" || !Number.isFinite(confidenceValue) || confidenceValue < 0 || confidenceValue > 1) {
    errors.push("skipChoiceConfidence 须在 [0,1]");
  }
  if (typeof noulValue !== "number" || !Number.isFinite(noulValue) || noulValue < 0 || noulValue > 1) {
    errors.push("skipNeedsSemanticRecall 须在 [0,1]");
  }
  if (errors.length) {
    return { ...RECALL_GATE_DEFAULTS, mode: "off", configError: errors.join("；") };
  }
  return {
    provider: providerValue as JevProvider,
    mode: modeValue as RecallGateMode,
    timeoutMs,
    skipChoiceConfidence: confidenceValue as number,
    skipNeedsSemanticRecall: noulValue as number,
  };
}

const PYTHON_CANDIDATES = [
  "C:/Program Files/Python312/python.exe",
  join(homedir(), "AppData/Local/Programs/Python/Python313/python.exe"),
  "C:/Program Files/Python313/python.exe",
];

function detectPython(): string {
  for (const c of PYTHON_CANDIDATES) {
    if (existsSync(c)) return c;
  }
  return "python"; // PATH 兜底（仍是显式解释器名，不是 .py 直启）
}

function readJsonSafe(path: string): Record<string, unknown> | null {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** 配置优先级：环境变量 > PI_DIR/memory-config.json > 默认值。 */
export function loadMemoryConfig(): MemoryConfig {
  const dir = piDir();
  const configFile = join(dir, "memory-config.json");
  const loadedFile = readJsonSafe(configFile);
  const configObject = loadedFile && typeof loadedFile === "object" && !Array.isArray(loadedFile) ? loadedFile : null;
  const file = (configObject ?? {}) as {
    search?: Partial<SearchConfig>;
    recap?: Partial<RecapConfig>;
    mem0?: Partial<Mem0Config> & { enabled?: boolean };
    recall?: Partial<RecallConfig>;
    recallGate?: unknown;
    sediment?: Partial<SedimentConfig>;
    autoSediment?: boolean;
    obelisk?: Partial<ObeliskConfig>;
  };
  const s = file.search ?? {};
  const rec = file.recap ?? {};
  const m = file.mem0 ?? {};
  const r = file.recall ?? {};
  const sed = file.sediment ?? {};
  const ob = file.obelisk ?? {};
  // minScore 允许显式为 0（关闭下限），因此不能用 `|| 默认值`，否则 0 会被吞掉。
  const minScoreValue = Number(r.minScore);
  const minScore = Number.isFinite(minScoreValue) && minScoreValue >= 0 && minScoreValue <= 1 ? minScoreValue : 0.3;
  const recallGate = configObject === null && existsSync(configFile)
    ? { ...RECALL_GATE_DEFAULTS, configError: "memory-config.json 不是有效 JSON 对象" }
    : parseRecallGate(file.recallGate);
  // 推送开关默认开启；环境变量优先，便于临时静默而不改配置文件。
  const notifyEnv = process.env.WORKPI_MEMORY_TELEGRAM_NOTIFY?.trim().toLowerCase();
  const notifyTelegram = notifyEnv === "0" || notifyEnv === "false"
    ? false
    : notifyEnv === "1" || notifyEnv === "true"
      ? true
      : sed.notifyTelegram !== false;
  // recap 提示词注入开关：缺省保持 true 兼容旧配置与测试；生产配置可设 false 改为纯静默提取。
  const recapPromptEnv = process.env.WORKPI_RECAP_PROMPT?.trim().toLowerCase();
  const injectPrompt = recapPromptEnv === "0" || recapPromptEnv === "false"
    ? false
    : recapPromptEnv === "1" || recapPromptEnv === "true"
      ? true
      : rec.injectPrompt !== false;
  const bgMinInterval = Number(s.backgroundMinIntervalMs);

  const searchPython = process.env.PI_SEARCH_PYTHON || s.python || detectPython();
  const mem0Python =
    process.env.MEM0_PYTHON ||
    m.python ||
    join(dirname(dirname(dir)), ".runtime", "mem0-venv", "Scripts", "python.exe");

  return {
    search: {
      python: searchPython,
      script: process.env.PI_SEARCH_SCRIPT || s.script || join(dir, "scripts", "pi-search.py"),
      sessionsDir: process.env.PI_SESSIONS_DIR || s.sessionsDir || join(dir, "sessions"),
      dbPath: process.env.PI_SEARCH_DB || s.dbPath || join(dir, "session-search", "index.db"),
      indexTimeoutMs: Number(s.indexTimeoutMs) || 120_000,
      searchTimeoutMs: Number(s.searchTimeoutMs) || 30_000,
      backgroundIndex: s.backgroundIndex !== false,
      backgroundMinIntervalMs: Number.isFinite(bgMinInterval) && bgMinInterval >= 0 ? bgMinInterval : 30_000,
    },
    recap: {
      injectPrompt,
    },
    mem0: {
      enabled: process.env.MEM0_DISABLED === "1" ? false : m.enabled !== false,
      python: mem0Python,
      cli: process.env.MEM0_CLI || m.cli || join(dir, "scripts", "mem0-cli.py"),
      daemon: process.env.MEM0_DAEMON || join(dir, "scripts", "mem0-daemon.py"),
      configPath: process.env.MEM0_CONFIG || m.configPath || join(dir, "mem0-config.json"),
      userId: process.env.MEM0_USER_ID || m.userId || "qwe",
      dataDir: process.env.MEM0_DATA_DIR || m.dataDir || join(dir, "mem0-data"),
      timeoutMs: Number(m.timeoutMs) || 15_000,
      extraEnv: (m.extraEnv && typeof m.extraEnv === "object" ? m.extraEnv : {}) as Record<string, string>,
    },
    recall: {
      // 配置缺省时保持旧的每轮自动召回；cue/on-demand 由配置文件显式选择。
      mode: r.mode === "on-demand" ? "on-demand" : r.mode === "cue" ? "cue" : "automatic",
      budgetMs: Number(r.budgetMs) || 5_000,
      maxItems: Number(r.maxItems) || 8,
      maxItemChars: Number(r.maxItemChars) || 200,
      maxTotalChars: Number(r.maxTotalChars) || 1_200,
      minScore,
      impressionThreshold: Number(r.impressionThreshold) || 0.3,
      confidentThreshold: Number(r.confidentThreshold) || 0.4,
    },
    recallGate,
    sediment: {
      // 2026-11-10：原 Qwen/Qwen3.7-Plus 已从 Magpie 下架（chat/completions 404），
      // 改用当前可用且非 reasoning 的 flash 路由组；地址/模型可用环境变量覆盖。
      baseUrl: process.env.WORKPI_AUTOSEDIMENT_BASE?.trim() || sed.baseUrl || "http://127.0.0.1:3425/v1",
      model: process.env.WORKPI_AUTOSEDIMENT_MODEL?.trim() || sed.model || "auto/deepseek-v4.1-flash",
      timeoutMs: Number(sed.timeoutMs) || 60_000,
      notifyTelegram,
    },
    autoSediment: file.autoSediment !== false,
    obelisk: {
      enabled: process.env.OBELISK_DISABLED === "1" ? false : ob.enabled !== false,
      cli:
        process.env.OBELISK_CLI?.trim() ||
        ob.cli ||
        join(dirname(dir), ".runtime", "obelisk-cli", "node_modules", "@obelisk-apps", "cli", "dist", "cli", "src", "obelisk.js"),
      home:
        process.env.OBELISK_HOME?.trim() ||
        ob.home ||
        join(dirname(dir), ".runtime", "obelisk"),
      queryTimeoutMs: Number(ob.queryTimeoutMs) || 30_000,
      buildTimeoutMs: Number(ob.buildTimeoutMs) || 180_000,
    },
  };
}

// ── 受控 Python 调用 ──────────────────────────────────────────

export type PythonErrorClass =
  | "timeout"
  | "spawn-error"
  | "exit-nonzero"
  | "parse-error"
  | "warm-error"
  | "ok";

export interface RunPythonResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  code: number | null;
  errorClass: PythonErrorClass;
  durationMs: number;
}

/**
 * 显式解释器 + 脚本路径 + 参数数组调用 Python。
 * 失败不抛异常，返回分类结果（timeout / spawn-error / exit-nonzero），由调用方决定如何呈现。
 */
export function runPython(
  python: string,
  script: string,
  args: string[],
  opts: { timeoutMs: number; env?: Record<string, string>; maxBuffer?: number },
): Promise<RunPythonResult> {
  const started = Date.now();
  return new Promise((resolve) => {
    execFile(
      python,
      [script, ...args],
      {
        timeout: opts.timeoutMs,
        maxBuffer: opts.maxBuffer ?? 32 * 1024 * 1024,
        windowsHide: true,
        env: {
          ...process.env,
          PYTHONIOENCODING: "utf-8",
          PYTHONUTF8: "1",
          ...(opts.env ?? {}),
        },
      },
      (error, stdout, stderr) => {
        const durationMs = Date.now() - started;
        if (!error) {
          resolve({ ok: true, stdout: stdout ?? "", stderr: stderr ?? "", code: 0, errorClass: "ok", durationMs });
          return;
        }
        const e = error as NodeJS.ErrnoException & { killed?: boolean; code?: number | string; signal?: string };
        let errorClass: PythonErrorClass = "spawn-error";
        if (e.killed || e.signal === "SIGTERM") errorClass = "timeout";
        else if (typeof e.code === "number") errorClass = "exit-nonzero";
        else if (e.code === "ENOENT") errorClass = "spawn-error";
        const code = typeof e.code === "number" ? e.code : null;
        resolve({
          ok: false,
          stdout: stdout ?? "",
          stderr: stderr ?? String(error),
          code,
          errorClass,
          durationMs,
        });
      },
    );
  });
}

// ── mem0 常驻服务（热路径）────────────────────────────────────
// 实测冷启动：import mem0 2.2s + Memory 初始化 3.8s；预热后单次查询 30-260ms。
// 「每轮起进程」把这 6 秒重复付在每条消息上，因此改为进程常驻 + stdio JSONL。
// 服务生命周期绑定父进程：父进程退出 → stdin EOF → 服务自行退出。
//
// 状态挂在 globalThis：Pi 的 jiti 给每个扩展各实例化一份本模块，但同一进程内
// 必须共用一个服务（否则 Qdrant 又被并发打开）。

export type Mem0Command =
  | { cmd: "status" }
  | { cmd: "search"; queries: string[]; limit: number }
  | { cmd: "add"; content: string }
  | { cmd: "delete"; id: string }
  | { cmd: "list" };

const MEM0_WARM_STATE = Symbol.for("work-pi.mem0.warm.v1");
const MEM0_WARM_EXIT_HOOK = Symbol.for("work-pi.mem0.warm.exit.v1");
const MEM0_WARM_PROTOCOL = 1;
const WARM_READY_TIMEOUT_MS = Number(process.env.MEM0_WARM_READY_TIMEOUT_MS) || 120_000;
// 注意不能写 `Number(env) || 默认值`：测试需要 0（立即重试），0 会被当成缺省吞掉。
const WARM_RETRY_BACKOFF_MS = Number.isFinite(Number(process.env.MEM0_WARM_RETRY_MS))
  ? Number(process.env.MEM0_WARM_RETRY_MS)
  : 60_000;

interface WarmPending {
  resolve: (value: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  startedAt: number;
}

interface WarmState {
  proc: import("node:child_process").ChildProcessWithoutNullStreams | null;
  state: "idle" | "starting" | "ready" | "failed";
  ready: Promise<void> | null;
  /** 进行中的启动任务；并发 ensureWarm 共享它，避免重复 spawn 争抢 Qdrant 目录锁。 */
  starting: Promise<void> | null;
  pending: Map<number, WarmPending>;
  seq: number;
  configKey: string;
  initMs?: number;
  rssMb?: number;
  lastError?: string;
  restarts: number;
  failedAt?: number;
  lastCallMs?: number;
  stderrTail: string;
}

function warmState(): WarmState {
  const scope = globalThis as unknown as Record<symbol, WarmState | undefined>;
  return scope[MEM0_WARM_STATE] ?? (scope[MEM0_WARM_STATE] = {
    proc: null, state: "idle", ready: null, starting: null, pending: new Map(), seq: 0,
    configKey: "", restarts: 0, stderrTail: "",
  });
}

function warmConfigKey(cfg: MemoryConfig): string {
  let mtime = 0;
  try { mtime = statSync(cfg.mem0.configPath).mtimeMs; } catch { /* 配置缺失由服务自身报错 */ }
  return JSON.stringify({
    python: cfg.mem0.python, daemon: cfg.mem0.daemon, cli: cfg.mem0.cli,
    config: cfg.mem0.configPath, configMtime: mtime, userId: cfg.mem0.userId,
    dataDir: cfg.mem0.dataDir, extraEnv: cfg.mem0.extraEnv,
  });
}

function ensureExitHook(): void {
  const scope = globalThis as unknown as Record<symbol, boolean | undefined>;
  if (scope[MEM0_WARM_EXIT_HOOK]) return;
  scope[MEM0_WARM_EXIT_HOOK] = true;
  process.once("exit", () => {
    try { warmState().proc?.kill(); } catch { /* best effort */ }
  });
}

/** 等待进程真正退出，避免冷启动 CLI 与尚未退出的常驻服务同时打开 Qdrant。 */
function waitProcExit(proc: import("node:child_process").ChildProcessWithoutNullStreams, timeoutMs: number): Promise<boolean> {
  if (proc.exitCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    proc.once("exit", () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

/** 主动停服务；用于配置变化、测试与降级前的互斥保护。 */
export function stopWarmMem0(): void {
  const s = warmState();
  const proc = s.proc;
  s.proc = null;
  s.ready = null;
  s.configKey = "";
  if (s.state !== "failed") s.state = "idle";
  if (proc) {
    try { proc.stdin.end(); } catch { /* already closed */ }
    try { proc.kill(); } catch { /* already dead */ }
  }
  for (const p of s.pending.values()) {
    clearTimeout(p.timer);
    p.reject(Object.assign(new Error("mem0 常驻服务已停止"), { errorClass: "warm-error" }));
  }
  s.pending.clear();
}

function startWarm(cfg: MemoryConfig, key: string): Promise<void> {
  const s = warmState();
  if (s.starting) return s.starting;
  const task = runStartWarm(cfg, key);
  s.starting = task;
  // 启动结束后清空；按 identity 判断，避免误清新一轮启动的引用。
  void task.then(
    () => { if (s.starting === task) s.starting = null; },
    () => { if (s.starting === task) s.starting = null; },
  );
  return task;
}

async function runStartWarm(cfg: MemoryConfig, key: string): Promise<void> {
  const s = warmState();
  const old = s.proc;
  stopWarmMem0();
  // Windows 的 TerminateProcess 不保证 kill() 返回时进程已完全退出；配置变化
  // （extraEnv/模型路径）会走重启路径，旧实例还占着嵌入式 Qdrant 的目录锁时
  // 新实例会直接初始化失败。等旧进程退出再 spawn。
  if (old && old.exitCode === null) {
    const exited = await waitProcExit(old, 3_000);
    if (!exited) {
      // 保留引用，让 mem0Call 的降级路径继续等待，绝不在旧实例存活时冷启动 CLI。
      s.proc = old;
      s.state = "failed";
      s.failedAt = Date.now();
      s.lastError = "旧 mem0 常驻服务未退出，暂不启动新实例以避免 Qdrant 并发";
      throw new Error(s.lastError);
    }
  }
  ensureExitHook();
  s.state = "starting";
  s.configKey = key;
  s.stderrTail = "";

  const proc = spawn(cfg.mem0.python, [cfg.mem0.daemon], {
    env: { ...process.env, PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1", ...mem0Env(cfg) },
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  s.proc = proc;

  let resolveReady!: () => void;
  let rejectReady!: (error: Error) => void;
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  s.ready = ready;
  let settled = false;

  const fail = (error: Error) => {
    if (s.proc !== proc || settled) return; // 旧进程的迟到事件不得影响新实例
    settled = true;
    clearTimeout(timer);
    s.state = "failed";
    s.failedAt = Date.now();
    s.lastError = sanitizeError(error.message, 300);
    try { proc.kill(); } catch { /* best effort */ }
    rejectReady(error);
  };
  const timer = setTimeout(
    () => fail(new Error(`mem0 常驻服务 ${WARM_READY_TIMEOUT_MS}ms 内未就绪`)),
    WARM_READY_TIMEOUT_MS,
  );

  const onLine = (line: string) => {
    if (s.proc !== proc) return;
    const text = line.trim();
    if (!text) return;
    let msg: Record<string, unknown>;
    try { msg = JSON.parse(text) as Record<string, unknown>; } catch { return; }
    if (msg.event === "ready") {
      if (msg.protocol !== MEM0_WARM_PROTOCOL) {
        fail(new Error(`mem0 常驻服务协议不匹配: ${String(msg.protocol)}`));
        return;
      }
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      s.state = "ready";
      s.initMs = Number(msg.initMs) || undefined;
      s.rssMb = Number(msg.rssMb) || undefined;
      s.restarts = 0;
      resolveReady();
      return;
    }
    if (msg.event === "error") {
      fail(new Error(String(msg.error ?? "mem0 常驻服务初始化失败")));
      return;
    }
    const id = typeof msg.id === "number" ? msg.id : null;
    if (id === null) return;
    const pending = s.pending.get(id);
    if (!pending) return;
    s.pending.delete(id);
    clearTimeout(pending.timer);
    s.lastCallMs = Date.now() - pending.startedAt;
    pending.resolve(msg);
  };

  let buffer = "";
  proc.stdout.setEncoding("utf8");
  proc.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    let idx = buffer.indexOf("\n");
    while (idx >= 0) {
      const line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      onLine(line);
      idx = buffer.indexOf("\n");
    }
  });
  proc.stderr.setEncoding("utf8");
  proc.stderr.on("data", (chunk: string) => {
    s.stderrTail = (s.stderrTail + chunk).slice(-2000);
  });
  proc.on("error", (error) => {
    if (s.proc !== proc) return;
    // 先发失败信号（fail 内部要求 s.proc === proc），再处理 spawn 失败。
    fail(error);
    // spawn 失败（如解释器不存在）时不会有 exit 事件：清空进程引用，
    // 否则降级路径会误以为 Qdrant 仍被占用。
    if (proc.pid === undefined) s.proc = null;
  });
  proc.on("exit", (code) => {
    if (s.proc !== proc) return; // 已被 stopWarm/新实例取代
    const wasReady = s.state === "ready";
    s.proc = null;
    s.ready = null;
    if (wasReady) s.restarts += 1;
    if (!settled) {
      settled = true;
      clearTimeout(timer);
      s.state = "failed";
      s.failedAt = Date.now();
      s.lastError = sanitizeError(
        `mem0 常驻服务退出 (code=${String(code)})${s.stderrTail ? `: ${s.stderrTail.slice(-200)}` : ""}`,
        300,
      );
      rejectReady(new Error(s.lastError));
    } else if (wasReady) {
      s.state = "failed";
      s.failedAt = Date.now();
      s.lastError = sanitizeError(`mem0 常驻服务意外退出 (code=${String(code)})`, 300);
    }
    for (const p of s.pending.values()) {
      clearTimeout(p.timer);
      p.reject(Object.assign(new Error("mem0 常驻服务已退出"), { errorClass: "warm-error" }));
    }
    s.pending.clear();
  });

  return ready;
}

async function ensureWarm(cfg: MemoryConfig): Promise<boolean> {
  if (process.env.MEM0_WARM === "0" || !cfg.mem0.enabled) return false;
  if (!existsSync(cfg.mem0.daemon)) return false;
  const s = warmState();
  const key = warmConfigKey(cfg);
  // 启动可能包含「等待旧进程退出」的异步步骤；并发调用必须共享同一次启动，
  // 否则会同时 spawn 两个实例，撞上嵌入式 Qdrant 的单实例锁。
  if (s.starting) {
    try { await s.starting; } catch { /* 失败原因由下面的状态分支处理 */ }
  }
  if (s.state === "ready" && s.proc && s.configKey === key) return true;
  if (s.state === "starting" && s.ready && s.configKey === key) {
    // 通过函数取回状态，避免 TS 把 s.state 窄化成 await 前的 "starting"。
    try { await s.ready; return warmState().state === "ready"; } catch { return false; }
  }
  if (s.state === "failed" && s.failedAt && Date.now() - s.failedAt < WARM_RETRY_BACKOFF_MS) return false;
  try {
    await startWarm(cfg, key);
    return true;
  } catch {
    return false;
  }
}

/** 后台预热：不阻塞扩展加载与首轮对话。 */
export function prewarmMem0(cfg: MemoryConfig): void {
  void ensureWarm(cfg).catch(() => { /* 失败时下次调用会降级 */ });
}

function warmPayload(command: Mem0Command): Record<string, unknown> {
  switch (command.cmd) {
    case "search":
      return {
        cmd: "search",
        query: command.queries[0] ?? "",
        limit: command.limit,
        also: command.queries.slice(1),
      };
    case "add":
      return { cmd: "add", content: command.content };
    case "delete":
      return { cmd: "delete", id: command.id };
    default:
      return { cmd: command.cmd };
  }
}

function coldArgs(command: Mem0Command): string[] {
  switch (command.cmd) {
    case "search": {
      const [primary, ...extra] = command.queries;
      return ["search", primary ?? "", String(command.limit), "--json", ...extra.flatMap((q) => ["--also", q])];
    }
    case "add":
      return ["add", command.content, "--json"];
    case "delete":
      return ["delete", command.id, "--json"];
    case "list":
      return ["list", "--json"];
    default:
      return ["status", "--json"];
  }
}

async function warmRequest(payload: Record<string, unknown>, timeoutMs: number): Promise<Record<string, unknown>> {
  const s = warmState();
  const proc = s.proc;
  if (!proc || s.state !== "ready") {
    throw Object.assign(new Error("mem0 常驻服务未就绪"), { errorClass: "warm-error" });
  }
  const id = ++s.seq;
  return new Promise<Record<string, unknown>>((resolve, reject) => {
    const timer = setTimeout(() => {
      s.pending.delete(id);
      reject(Object.assign(new Error("mem0 常驻服务响应超时"), { errorClass: "timeout" }));
    }, Math.max(1, timeoutMs));
    s.pending.set(id, { resolve, reject, timer, startedAt: Date.now() });
    try {
      proc.stdin.write(JSON.stringify({ id, ...payload }) + "\n");
    } catch (e) {
      s.pending.delete(id);
      clearTimeout(timer);
      reject(Object.assign(new Error(`写入 mem0 常驻服务失败: ${String(e)}`), { errorClass: "spawn-error" }));
    }
  });
}

/**
 * 统一的 mem0 调用入口：优先常驻服务，不可用时退回冷启动 CLI。
 * 关键互斥语义：服务进程还活着时绝不走 CLI（嵌入式 Qdrant 同目录不能并发打开）；
 * 只有服务确认退出/无法启动时，降级才是安全的。
 */
export async function mem0Call(
  cfg: MemoryConfig,
  command: Mem0Command,
  opts: { timeoutMs: number; env?: Record<string, string> },
): Promise<RunPythonResult> {
  const started = Date.now();
  const warm = await ensureWarm(cfg);
  if (warm) {
    try {
      const response = await warmRequest(warmPayload(command), opts.timeoutMs);
      const ok = response.ok === true;
      return {
        ok,
        stdout: JSON.stringify(response),
        stderr: ok ? "" : sanitizeError(response.error ?? "", 300),
        code: ok ? 0 : 1,
        errorClass: ok ? "ok" : "exit-nonzero",
        durationMs: Date.now() - started,
      };
    } catch (e) {
      const err = e as Error & { errorClass?: PythonErrorClass };
      // 服务仍在运行：不能降级 CLI，直接把失败交给调用方（它会记录 degraded）。
      if (warmState().proc) {
        return {
          ok: false, stdout: "", stderr: err.message, code: null,
          errorClass: err.errorClass ?? "warm-error", durationMs: Date.now() - started,
        };
      }
      // 服务已退出：安全降级到冷启动。
    }
  }
  // 常驻服务可能刚被 kill、尚未真正退出；此时启动 CLI 会撞 Qdrant 单实例限制。
  const dying = warmState().proc;
  if (dying) {
    const exited = await waitProcExit(dying, 3_000);
    if (!exited) {
      return {
        ok: false, stdout: "", stderr: "mem0 常驻服务未退出，已放弃冷启动以避免 Qdrant 并发",
        code: null, errorClass: "warm-error", durationMs: Date.now() - started,
      };
    }
  }
  return withMem0Lock(() => runPython(
    cfg.mem0.python,
    cfg.mem0.cli,
    coldArgs(command),
    { timeoutMs: opts.timeoutMs, env: opts.env ?? mem0Env(cfg) },
  ));
}

export function mem0Status(cfg: MemoryConfig, timeoutMs: number): Promise<RunPythonResult> {
  return mem0Call(cfg, { cmd: "status" }, { timeoutMs });
}

export function mem0Search(cfg: MemoryConfig, queries: string[], limit: number, timeoutMs: number): Promise<RunPythonResult> {
  return mem0Call(cfg, { cmd: "search", queries, limit }, { timeoutMs });
}

export function mem0Add(cfg: MemoryConfig, content: string, timeoutMs: number): Promise<RunPythonResult> {
  return mem0Call(cfg, { cmd: "add", content }, { timeoutMs });
}

export function mem0Delete(cfg: MemoryConfig, id: string, timeoutMs: number): Promise<RunPythonResult> {
  return mem0Call(cfg, { cmd: "delete", id }, { timeoutMs });
}

/** /memory-status 展示常驻服务状态；不输出记忆内容或凭据。 */
export function mem0WarmInfo(): {
  warmMode: "warm" | "starting" | "cold";
  warmInitMs?: number;
  warmRssMb?: number;
  warmLastError?: string;
  warmRestarts: number;
  warmLastCallMs?: number;
} {
  const s = warmState();
  return {
    warmMode: s.state === "ready" ? "warm" : s.state === "starting" ? "starting" : "cold",
    warmInitMs: s.initMs,
    warmRssMb: s.rssMb,
    warmLastError: s.lastError,
    warmRestarts: s.restarts,
    warmLastCallMs: s.lastCallMs,
  };
}

// ── 状态落盘（/memory-status 数据源）──────────────────────────

export type MemorySection = "static" | "recap" | "rollingRecap" | "stateSlots" | "sessionIndex" | "obeliskLedger" | "mem0" | "mem0Write" | "recallGate" | "queryExpansion" | "memoryContext";

export interface SubsystemStatus {
  ok: boolean;
  state?: "ok" | "degraded" | "disabled" | "error";
  lastSuccessAt?: string;
  lastFailureAt?: string;
  errorClass?: string;
  detail?: string;
  durationMs?: number;
  [key: string]: unknown;
}

export function statusFilePath(): string {
  return join(piDir(), "tmp", "memory-status.json");
}

export function readStatusAll(): Partial<Record<MemorySection, SubsystemStatus>> {
  return (readJsonSafe(statusFilePath()) ?? {}) as Partial<Record<MemorySection, SubsystemStatus>>;
}

/** 合并写入单个子系统状态；写入失败静默（状态文件本身不能影响主流程）。 */
export function writeStatus(section: MemorySection, data: SubsystemStatus): void {
  let lockFd: number | undefined;
  let lock = "";
  let temp = "";
  try {
    const file = statusFilePath();
    mkdirSync(dirname(file), { recursive: true });
    lock = `${file}.lock`;
    for (let attempt = 0; attempt < 20; attempt++) {
      try {
        lockFd = openSync(lock, "wx");
        break;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
    }
    if (lockFd === undefined) return;
    const all = (readJsonSafe(file) ?? {}) as Record<string, unknown>;
    all[section] = data;
    temp = `${file}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(temp, JSON.stringify(all, null, 2), "utf8");
    renameSync(temp, file);
  } catch {
    // 状态落盘失败不影响主流程
  } finally {
    if (lockFd !== undefined) {
      try { closeSync(lockFd); } catch { /* best effort */ }
      try { unlinkSync(lock); } catch { /* best effort */ }
    }
    if (temp) try { unlinkSync(temp); } catch { /* already renamed */ }
  }
}

// mem0 子进程串行队列：嵌入式 Qdrant 同一数据目录只允许一个实例，并发会直接报
// "Storage folder … is already accessed by another instance of Qdrant client"。
// 正常回合由 agent_end（写入）→ 下一轮 before_agent_start（召回）的时序天然错开；
// 但流式消息的补召回可能和上一轮尚未结束的沉淀写入重叠，必须在进程内显式排队。
//
// 队列必须挂在 globalThis 上：Pi 用 jiti 为每个扩展单独创建实例（moduleCache:false），
// memory-inject 与 mem0-autosediment 各自加载一份本模块，模块级 Promise 不在两者之间共享。
// Pi 以单主实例运行，同一进程内共享 globalThis 即可覆盖；跨进程并发仍受单主实例约定约束。
const MEM0_QUEUE = Symbol.for("work-pi.mem0.queue.v1");
type Mem0Queue = { tail: Promise<unknown> };
function mem0Queue(): Mem0Queue {
  const scope = globalThis as unknown as Record<symbol, Mem0Queue | undefined>;
  return scope[MEM0_QUEUE] ?? (scope[MEM0_QUEUE] = { tail: Promise.resolve() });
}
export function withMem0Lock<T>(fn: () => Promise<T>): Promise<T> {
  const queue = mem0Queue();
  const run = queue.tail.then(fn, fn);
  queue.tail = run.then(() => undefined, () => undefined);
  return run;
}

export function nowIso(): string {
  return new Date().toISOString();
}

/** mem0 子进程环境：PI_DIR / 配置路径 / 用户 / 数据目录 / 历史库 + config 的 extraEnv。不含密钥值。 */
export function mem0Env(cfg: MemoryConfig): Record<string, string> {
  return {
    PI_CODING_AGENT_DIR: piDir(),
    MEM0_CONFIG: cfg.mem0.configPath,
    MEM0_USER_ID: cfg.mem0.userId,
    MEM0_DATA_DIR: cfg.mem0.dataDir,
    MEM0_HISTORY_PATH: join(cfg.mem0.dataDir, "history.db"),
    // posthog 遥测默认关闭（us.i.posthog.com 本网络不可达，徒增延迟）；extraEnv 可显式覆盖
    MEM0_TELEMETRY: "False",
    ...cfg.mem0.extraEnv,
  };
}

export function fileStat(path: string): { exists: boolean; bytes: number; mtime?: string } {
  try {
    const st = statSync(path);
    return { exists: true, bytes: st.size, mtime: new Date(st.mtimeMs).toISOString() };
  } catch {
    return { exists: false, bytes: 0 };
  }
}

export function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return text.slice(0, Math.max(0, max - 1)) + "…";
}

/** 对可展示/落盘的子进程错误脱敏；既屏蔽常见凭据格式，也屏蔽当前环境中的密钥值。 */
export function sanitizeError(value: unknown, max = 300): string {
  let text = String(value ?? "");
  const sensitiveName = /(key|token|secret|password|authorization|credential)/i;
  for (const [name, secret] of Object.entries(process.env)) {
    if (!secret || secret.length < 6 || !sensitiveName.test(name)) continue;
    text = text.split(secret).join("[REDACTED]");
  }
  text = text
    .replace(/(Authorization\s*[:=]?\s*(?:Bearer\s+)?)[^\s,;"'}]+/gi, "$1[REDACTED]")
    .replace(/((?:api[_-]?key|token|secret|password)\s*[:=]\s*)[^\s,;"'}]+/gi, "$1[REDACTED]");
  return truncate(text, max);
}

export function parseLastJson(stdout: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(stdout.trim().split(/\r?\n/).filter(Boolean).pop() || "null");
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

// ── Telegram 命令注册（best-effort）───────────────────────────
// pi-telegram 的命令注册表挂在 globalThis 上（跨模块副本共享），
// 这里动态解析包路径注册；解析失败时 TUI 命令仍然有效，不抛异常。

export interface TelegramCommandCtx {
  args: string;
  reply: (text: string) => Promise<unknown>;
}

export async function tryRegisterTelegram(
  name: string,
  emoji: string,
  description: string,
  handler: (ctx: TelegramCommandCtx) => Promise<void>,
  options: { showInMenu?: boolean } = {},
): Promise<"registered" | "already-registered" | "unavailable"> {
  const candidates = [
    join(piDir(), "npm", "node_modules", "@llblab", "pi-telegram", "api", "commands.ts"),
    join(piDir(), "..", "agent-workspace", "node_modules", "@llblab", "pi-telegram", "api", "commands.ts"),
  ];
  for (const c of candidates) {
    if (!existsSync(c)) continue;
    try {
      const mod = (await import(pathToFileURL(c).href)) as {
        registerTelegramCommand: (reg: unknown) => () => void;
      };
      mod.registerTelegramCommand({ name, description, emoji, showInMenu: options.showInMenu ?? true, order: 60, handler });
      return "registered";
    } catch (e) {
      if (String(e).includes("already registered")) return "already-registered";
      // 尝试下一个候选路径
    }
  }
  return "unavailable";
}
