import { execFile } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface CommandRunOptions {
  /** 可选取消信号：用于中断长等待子进程（如 herdr agent wait），避免关闭/重载时残留进程。 */
  readonly signal?: AbortSignal;
}

export interface CommandRunner {
  run(file: string, args: string[], timeoutMs: number, options?: CommandRunOptions): Promise<{ stdout: string; stderr: string }>;
}

export type HerdrWaitResult =
  | { readonly matched: true; readonly agent: HerdrAgent }
  | { readonly matched: false; readonly reason: "timeout" };

export interface HerdrWaitOptions {
  /** 目标状态集合；不传时沿用 Herdr 默认落定态（idle / done / blocked）。 */
  readonly until?: readonly string[];
  /** 等待超时毫秒数；透传给 herdr --timeout，超时返回 { matched: false, reason: "timeout" }。 */
  readonly timeoutMs?: number;
  /** 可选取消信号；触发后直接中止子进程并抛出 AbortError。 */
  readonly signal?: AbortSignal;
}

/** 判断异常是否来自外部 AbortSignal 主动取消（不可当作 agent_not_found 或运行故障）。 */
export function isHerdrAbortError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as { name?: unknown; code?: unknown };
  return candidate.name === "AbortError" || candidate.code === "ABORT_ERR";
}

export interface HerdrAgent {
  name?: string;
  paneId?: string;
  kind?: string;
  state?: string;
  raw: unknown;
}

/** 极简派活支持的常用 Herdr Worker 类型；不依赖私有 agent_session 字段。 */
export const SIMPLE_WORKER_KINDS = ["claude", "codex", "agy", "pi"] as const;
export type SimpleWorkerKind = (typeof SIMPLE_WORKER_KINDS)[number];

/** 从 Herdr 原始条目提取扩展元信息，不改变 HerdrAgent 既有字段结构。 */
export function herdrAgentMeta(agent: HerdrAgent): {
  cwd?: string;
  terminalId?: string;
  tabId?: string;
  workspaceId?: string;
  stateChangeSeq?: number;
  interactiveReady?: boolean;
  agentSession?: unknown;
} {
  const row = asRecord(agent.raw);
  return {
    cwd: readString(row, "cwd"),
    terminalId: readString(row, "terminal_id", "terminalId"),
    tabId: readString(row, "tab_id", "tabId"),
    workspaceId: readString(row, "workspace_id", "workspaceId"),
    stateChangeSeq: typeof row.state_change_seq === "number" ? row.state_change_seq : undefined,
    interactiveReady: typeof row.interactive_ready === "boolean" ? row.interactive_ready : undefined,
    agentSession: row.agent_session,
  };
}

export interface HerdrRunResult {
  state: string;
  output: string;
  paneId?: string;
}

/**
 * A Herdr CLI failure that keeps the machine-readable code the CLI reports. Flattening stderr
 * into one string throws that away, and callers need it: `agent_not_found` is permanent while
 * a timeout is not, and the two look identical once only the text is left.
 */
export class HerdrError extends Error {
  constructor(readonly code: string | undefined, message: string) {
    super(message);
    this.name = "HerdrError";
  }
}

/**
 * The agent — and the pane it lived in — no longer exists. A Herdr restart or a closed pane
 * leaves this behind for good: nothing brings the target back, so every retry is guaranteed to
 * fail the same way. A task still pointing at it has to be settled, not polled forever.
 *
 * `instanceof` rather than a `code` lookup on purpose: a Node `ErrnoException` also carries a
 * `code`, and "ENOENT" must not read as "the agent is gone".
 */
export function isAgentGone(error: unknown): boolean {
  return error instanceof HerdrError && error.code === "agent_not_found";
}

export class HerdrClient {
  readonly #runner: CommandRunner;

  constructor(runner: CommandRunner = systemRunner) {
    this.#runner = runner;
  }

  async listAgents(): Promise<HerdrAgent[]> {
    const { stdout } = await this.#runner.run("herdr", ["agent", "list"], 15_000);
    const value = parseHerdrJson(stdout);
    const rows = findArray(value, ["agents", "result"]);
    return rows.map(mapAgent);
  }

  async ensurePiAgent(name: string, cwd: string,
    options: { env?: Record<string, string>; args?: readonly string[]; onPane?: (paneId:string)=>void } = {}): Promise<HerdrAgent> {
    return this.ensureAgent(name, cwd, "pi", options);
  }

  async ensureAgent(name: string, cwd: string, kind: "pi" | "codex" | "claude",
    options: { env?: Record<string, string>; args?: readonly string[]; onPane?: (paneId:string)=>void; confirmClaudeWorktree?: boolean } = {}): Promise<HerdrAgent> {
    validateTarget(name);
    const existing = (await this.listAgents()).find((agent) => agent.name === name);
    if (existing) {
      if (kind !== "pi") throw new Error("已有同名 Herdr Worker，请核对启动记录");
      return existing;
    }
    if (process.env.HERDR_ENV !== "1" || !process.env.HERDR_PANE_ID) {
      throw new Error("自动创建 Agent 必须从 Herdr 内运行的主 Pi 发起");
    }
    const envArgs = Object.entries(options.env ?? {}).flatMap(([key, value]) => ["--env", `${key}=${value}`]);
    const split = await this.#runner.run(
      "herdr",
      ["pane", "split", "--pane", process.env.HERDR_PANE_ID, "--direction", "down", "--ratio", "0.5", "--cwd", cwd, "--no-focus", ...envArgs],
      15_000,
    );
    const splitValue = asRecord(parseHerdrJson(split.stdout));
    const splitResult = asRecord(splitValue.result);
    const pane = asRecord(splitResult.pane);
    const paneId = readString(pane, "pane_id", "paneId");
    if (!paneId) throw new Error("Herdr 创建 pane 后没有返回 pane id");
    options.onPane?.(paneId);
    // 传给 Pi 的参数跟在参数分隔符之后：Worker 用 --no-extensions 起独立会话
    // （不加载 Telegram、Relay、邮件与工作台后台服务；角色另由 pane 环境固定为 worker）。
    const agentArgs = options.args?.length ? ["--", ...options.args] : [];
    try {
      await this.#runner.run("herdr", ["agent", "start", name, "--kind", kind, "--pane", paneId, "--timeout", "120000", ...agentArgs], 125_000);
    } catch (error) {
      if (kind !== "claude" || !options.confirmClaudeWorktree ||
          !(error instanceof HerdrError) || error.code !== "agent_not_ready") throw error;
      if (!(await this.confirmClaudeWorktree(name, paneId, cwd))) throw error;
      // 信任确认后等待 SessionStart hook；仅检测到进程或 idle 还不能把任务发进去。
      for (let attempt = 0; attempt < 20; attempt++) {
        const agent = await this.getAgent(name);
        if (agent.paneId !== paneId || agent.kind !== "claude") throw Error("Claude 启动窗格已变化");
        if (["idle", "done"].includes(agent.state ?? "") && asRecord(agent.raw).agent_session) return agent;
        await sleep(500);
      }
      throw Error("已确认本次 Claude 工作树信任，等待会话身份超时；请核对原窗格和 Herdr hook");
    }
    return this.getAgent(name);
  }

  private async confirmClaudeWorktree(name: string, paneId: string, cwd: string): Promise<boolean> {
    const agent = await this.getAgent(paneId);
    const raw = asRecord(agent.raw);
    if (agent.name !== name || agent.paneId !== paneId || agent.kind !== "claude" ||
        agent.state !== "blocked" || raw.cwd !== cwd || raw.launch_pending !== true ||
        typeof raw.terminal_id !== "string" || raw.agent_session) return false;
    const read = async () => (await this.#runner.run(
      "herdr", ["pane", "read", paneId, "--lines", "40"], 15_000,
    )).stdout.split("Accessing workspace:").at(-1) ?? "";
    // Windows 窗格会折行，目录的比较要容忍终端插入的换行和缩进。
    const isTrustPrompt = (screen: string) => {
      const displayedPath = /^\s*([\s\S]+?)\s*Quick safety check:/u.exec(screen)?.[1];
      return displayedPath?.replace(/\s/gu, "") === cwd.replace(/\s/gu, "") &&
        screen.includes("Enter to confirm") && /❯\s*(Yes, I trust this folder|No, exit)/u.test(screen);
    };
    const screen = await read();
    if (!isTrustPrompt(screen)) return false;
    if (/❯\s*No, exit/u.test(screen)) {
      await this.sendKeys(paneId, ["up"]);
      await sleep(150);
    }
    const selected = await read();
    const checked = await this.getAgent(paneId);
    const current = asRecord(checked.raw);
    if (!isTrustPrompt(selected) || !/❯\s*Yes, I trust this folder/u.test(selected) ||
        checked.name !== name || checked.paneId !== paneId || checked.kind !== "claude" ||
        checked.state !== "blocked" || current.cwd !== cwd || current.terminal_id !== raw.terminal_id ||
        current.launch_pending !== true || current.agent_session) return false;
    await this.sendKeys(paneId, ["enter"]);
    return true;
  }

  /**
   * 在当前 Herdr 工作区新建一个独立后台 Tab（不抢焦点）并启动指定类型的 Worker。
   * 相比在主窗格反复 split，独立 Tab 既能让用户在 Herdr 中完整查看执行过程，又不会挤扁主 Pi。
   */
  async spawnWorkerInTab(
    name: string,
    cwd: string,
    kind: SimpleWorkerKind,
    options: {
      label?: string;
      env?: Record<string, string>;
      args?: readonly string[];
      confirmClaudeTrust?: boolean;
      onPane?: (paneId: string) => void;
    } = {},
  ): Promise<HerdrAgent> {
    validateTarget(name);
    if (process.env.HERDR_ENV !== "1") {
      throw new Error("自动启动 Herdr Worker 必须在 Herdr 环境内运行主 Pi");
    }
    const envMap: Record<string, string> = { ...(options.env ?? {}) };
    if (kind === "pi") {
      envMap.PI_AGENT_WORKSPACE_ROLE = "worker";
      if (process.env.PI_CODING_AGENT_DIR && !envMap.PI_CODING_AGENT_DIR) {
        envMap.PI_CODING_AGENT_DIR = process.env.PI_CODING_AGENT_DIR;
      }
    }
    const envArgs = Object.entries(envMap).flatMap(([key, value]) => ["--env", `${key}=${value}`]);
    const tabArgs = ["tab", "create", "--cwd", cwd, "--label", options.label ?? `${kind} · ${name}`, "--no-focus", ...envArgs];
    if (process.env.HERDR_WORKSPACE_ID) {
      tabArgs.splice(2, 0, "--workspace", process.env.HERDR_WORKSPACE_ID);
    }
    const created = await this.#runner.run("herdr", tabArgs, 15_000);
    const createdResult = asRecord(asRecord(parseHerdrJson(created.stdout)).result);
    const rootPane = asRecord(createdResult.root_pane ?? createdResult.pane);
    const paneId = readString(rootPane, "pane_id", "paneId");
    if (!paneId) throw new Error("Herdr 新建 Tab 后没有返回 root_pane id");
    options.onPane?.(paneId);
    const resolvedArgs = options.args ?? (kind === "pi" ? ["--no-extensions"] : []);
    const agentArgs = resolvedArgs.length ? ["--", ...resolvedArgs] : [];
    try {
      await this.#runner.run(
        "herdr",
        ["agent", "start", name, "--kind", kind, "--pane", paneId, "--timeout", "120000", ...agentArgs],
        125_000,
      );
    } catch (error) {
      if (
        kind !== "claude" ||
        options.confirmClaudeTrust === false ||
        !(error instanceof HerdrError) ||
        error.code !== "agent_not_ready"
      ) {
        throw error;
      }
      if (!(await this.confirmClaudeWorktree(name, paneId, cwd))) throw error;
      for (let attempt = 0; attempt < 24; attempt++) {
        const agent = await this.getAgent(paneId);
        const meta = herdrAgentMeta(agent);
        if (agent.paneId !== paneId || agent.kind !== "claude") throw new Error("Claude 启动窗格已变化");
        if (["idle", "done"].includes(agent.state ?? "") && meta.interactiveReady !== false) return agent;
        await sleep(500);
      }
      throw new Error("已确认 Claude 目录信任，但等待进入就绪态超时；请在 Herdr 窗格查看");
    }
    return this.getAgent(paneId);
  }

  async getAgent(target: string): Promise<HerdrAgent> {
    validateTarget(target);
    const { stdout } = await this.#runner.run("herdr", ["agent", "get", target], 15_000);
    const value = parseHerdrJson(stdout);
    const record = asRecord(value);
    const result = asRecord(record.result);
    return mapAgent(result.agent ?? record.agent ?? value);
  }

  async readAgent(target: string, lines = 120): Promise<string> {
    validateTarget(target);
    const clamped = String(Math.max(10, Math.min(500, Math.trunc(lines))));
    const read = await this.#runner.run(
      "herdr",
      ["agent", "read", target, "--source", "recent-unwrapped", "--lines", clamped],
      15_000,
    );
    return read.stdout.trim() || read.stderr.trim();
  }

  async delegate(target: string, prompt: string, timeoutMs = 300_000): Promise<HerdrRunResult> {
    validateTarget(target);
    if (!prompt.trim()) throw new Error("Delegation prompt cannot be empty");
    const agent = await this.getAgent(target);
    if (process.env.HERDR_PANE_ID && agent.paneId === process.env.HERDR_PANE_ID) {
      throw new Error("不能把任务委派给自己：这会形成循环等待，请直接执行当前任务");
    }
    if (agent.state !== "idle" && agent.state !== "done") {
      throw new Error(`Agent 当前为 ${agent.state ?? "unknown"}，不能重复派单；请检查现有任务`);
    }
    const settled = await this.#runner.run(
      "herdr",
      ["agent", "prompt", target, prompt, "--wait", "--timeout", String(timeoutMs)],
      timeoutMs + 5_000,
    );
    const value = parseHerdrJson(settled.stdout);
    const record = asRecord(value);
    const result = asRecord(record.result);
    const settledAgent = asRecord(result.agent);
    const state = readString(settledAgent, "state", "status", "agent_status");
    const output = await this.readAgent(target);
    if (!output) {
      throw new Error(`Herdr agent settled as ${state ?? "unknown"}, but returned no readable output`);
    }
    return { state: state ?? "unknown", output, paneId: readString(settledAgent, "pane_id", "paneId") };
  }

  /**
   * Submits a prompt and returns as soon as the CLI has admitted it — no `--wait`.
   *
   * `--wait` collapsed submission and completion into one call, so a slow helper looked like a
   * failure and the caller could not tell "not admitted" from "admitted, still running". Without
   * `--wait` the return means exactly one thing: the prompt was accepted. The CLI still rejects a
   * blocked agent with `agent_blocked` before sending any input, so that refusal stays visible as
   * a `HerdrError` code and is classified by the caller.
   */
  async submit(target: string, prompt: string, timeoutMs = 30_000,
    expected?: {paneId: string; agentSession: unknown}): Promise<{ paneId?: string; agentName?: string }> {
    validateTarget(target);
    if (!prompt.trim()) throw new Error("Delegation prompt cannot be empty");
    const agent = await this.getAgent(target);
    if (process.env.HERDR_PANE_ID && agent.paneId === process.env.HERDR_PANE_ID) {
      throw new Error("不能把任务委派给自己：这会形成循环等待，请直接执行当前任务");
    }
    if (agent.state !== "idle" && agent.state !== "done") {
      throw new Error(`Agent 当前为 ${agent.state ?? "unknown"}，不接受新的委派；请检查现有任务`);
    }
    if (expected && (agent.paneId !== expected.paneId ||
        JSON.stringify(asRecord(agent.raw).agent_session) !== JSON.stringify(expected.agentSession))) {
      throw new HerdrError('agent_session_changed', 'Herdr Agent 会话已更换，未发送任务');
    }
    await this.#runner.run("herdr", ["agent", "prompt", target, prompt], timeoutMs);
    return {
      ...(agent.paneId ? { paneId: agent.paneId } : {}),
      ...(agent.name ? { agentName: agent.name } : {}),
    };
  }

  /**
   * 极简非阻塞提交：不强依赖 agent_session（agy/pi 在 Herdr 0.9.0 无该字段），
   * 仅校验不向自己派活且目标当前可接收输入，随后立刻返回。
   */
  async promptDirect(target: string, prompt: string, timeoutMs = 30_000): Promise<{
    paneId: string;
    agentName?: string;
    terminalId?: string;
    stateChangeSeq?: number;
  }> {
    validateTarget(target);
    if (!prompt.trim()) throw new Error("任务说明不能为空");
    const agent = await this.getAgent(target);
    if (!agent.paneId) throw new Error("Herdr 没有返回目标 Agent 的 pane id");
    if (process.env.HERDR_PANE_ID && agent.paneId === process.env.HERDR_PANE_ID) {
      throw new Error("不能把任务委派给自己，请指定其他 Agent 或新开窗格");
    }
    if (agent.state !== "idle" && agent.state !== "done") {
      throw new Error(`目标 Agent 当前状态为 ${agent.state ?? "unknown"}，暂不可直接接收新指令`);
    }
    const meta = herdrAgentMeta(agent);
    await this.#runner.run("herdr", ["agent", "prompt", agent.paneId, prompt], timeoutMs);
    return {
      paneId: agent.paneId,
      ...(agent.name ? { agentName: agent.name } : {}),
      ...(meta.terminalId ? { terminalId: meta.terminalId } : {}),
      ...(meta.stateChangeSeq !== undefined ? { stateChangeSeq: meta.stateChangeSeq } : {}),
    };
  }

  /** 向指定窗格直接发送文本并回车（用于 blocked 弹窗回复等无法走 agent prompt 的场景）。 */
  async sendTextAndEnter(paneId: string, text: string): Promise<void> {
    validateTarget(paneId);
    if (!text.trim()) throw new Error("发送内容不能为空");
    await this.#runner.run("herdr", ["pane", "send-text", paneId, text], 15_000);
    await this.#runner.run("herdr", ["pane", "send-keys", paneId, "enter"], 15_000);
  }

  /** 优雅打断正在生成中的 Worker（优先使用 esc，避免直接杀死 CLI 进程）。 */
  async interruptAgent(target: string): Promise<void> {
    validateTarget(target);
    await this.#runner.run("herdr", ["agent", "send-keys", target, "esc"], 15_000);
  }

  /** 关闭不再需要的 Herdr 窗格。 */
  async closePane(paneId: string): Promise<void> {
    validateTarget(paneId);
    await this.#runner.run("herdr", ["pane", "close", paneId], 15_000);
  }

  async reply(target: string, text: string): Promise<void> {
    if (!text.trim()) throw new Error("Reply cannot be empty");
    const agent = await this.getAgent(target);
    if (agent.state !== "blocked") throw new Error(`Agent 当前状态为 ${agent.state ?? "unknown"}，不是 blocked`);
    if (!agent.paneId) throw new Error("Herdr 没有返回 Agent 的 pane id");
    await this.#runner.run("herdr", ["pane", "send-text", agent.paneId, text], 15_000);
    await this.#runner.run("herdr", ["agent", "send-keys", target, "enter"], 15_000);
  }

  async sendKeys(target: string, keys: string[]): Promise<void> {
    validateTarget(target);
    const allowed = new Set(["up", "down", "left", "right", "enter", "esc", "tab", "space", "ctrl+c", "backspace", "y", "n"]);
    if (keys.length === 0 || keys.some((key) => !allowed.has(key))) {
      throw new Error(`仅允许这些按键：${[...allowed].join(", ")}`);
    }
    await this.#runner.run("herdr", ["agent", "send-keys", target, ...keys], 15_000);
  }

  /**
   * 阻塞等待目标 Agent 进入指定状态（基于 Herdr 原生 `agent wait` 电平触发能力）。
   * 正常超时返回 `{ matched: false, reason: "timeout" }`；窗格消失保留 `HerdrError("agent_not_found")`；
   * 通过 `signal` 主动取消时原样抛出 AbortError，不包装为运行错误。
   */
  async waitAgent(target: string, options: HerdrWaitOptions = {}): Promise<HerdrWaitResult> {
    validateTarget(target);
    if (options.signal?.aborted) {
      const reason = options.signal.reason;
      if (isHerdrAbortError(reason)) throw reason;
      const aborted = new Error("herdr agent wait aborted");
      aborted.name = "AbortError";
      (aborted as NodeJS.ErrnoException).code = "ABORT_ERR";
      throw aborted;
    }

    const args = ["agent", "wait", target];
    if (options.until?.length) {
      const allowed = new Set(["idle", "working", "blocked", "done", "unknown"]);
      for (const status of options.until) {
        if (!allowed.has(status)) {
          throw new Error(`不支持的 Herdr 等待状态：${status}`);
        }
        args.push("--until", status);
      }
    }

    let timeoutMs: number | undefined;
    if (options.timeoutMs !== undefined) {
      if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) {
        throw new Error(`waitAgent timeoutMs 必须为正数：${String(options.timeoutMs)}`);
      }
      timeoutMs = Math.max(1, Math.trunc(options.timeoutMs));
      args.push("--timeout", String(timeoutMs));
    }

    // 外层子进程超时留出 10s 缓冲，优先让 Herdr CLI 自己返回结构化 timeout JSON。
    const runnerTimeoutMs = timeoutMs !== undefined ? timeoutMs + 10_000 : 300_000;
    try {
      const { stdout } = await this.#runner.run(
        "herdr",
        args,
        runnerTimeoutMs,
        options.signal ? { signal: options.signal } : undefined,
      );
      const value = parseHerdrJson(stdout);
      const record = asRecord(value);
      const result = asRecord(record.result);
      const rawAgent = result.agent ?? record.agent ?? value;
      return { matched: true, agent: mapAgent(rawAgent) };
    } catch (error) {
      if (options.signal?.aborted || isHerdrAbortError(error)) {
        throw error;
      }
      if (error instanceof HerdrError && error.code === "timeout") {
        return { matched: false, reason: "timeout" };
      }
      throw error;
    }
  }

  async cancel(target: string, expected?: {paneId: string; agentSession: unknown}): Promise<void> {
    validateTarget(target);
    const agent=await this.getAgent(target);
    if(expected && (agent.paneId!==expected.paneId ||
      JSON.stringify(asRecord(agent.raw).agent_session)!==JSON.stringify(expected.agentSession))) {
      throw Error('Herdr Agent 会话已更换，未发送中断信号');
    }
    // Pi's interrupt is Escape; Ctrl+C clears the editor or exits an idle session.
    const key=agent.kind==='pi'?'esc':'ctrl+c';
    await this.#runner.run("herdr", ["agent", "send-keys", target, key], 15_000);
  }
}

/** Exported so the failure-envelope handling can be tested against a real failing process. */
export const systemRunner: CommandRunner = {
  async run(file, args, timeoutMs, options) {
    // Windows 下优先使用 Herdr 注入的真实可执行文件路径，避免经过 .cmd/PowerShell 包装器导致
    // stdout 污染与中止时残留孤儿进程；始终保持无 shell 直连执行。
    const bin = file === "herdr" && process.env.HERDR_BIN_PATH?.trim()
      ? process.env.HERDR_BIN_PATH.trim()
      : file;
    try {
      return await execFileAsync(bin, args, {
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 4 * 1024 * 1024,
        ...(options?.signal ? { signal: options.signal } : {}),
      });
    } catch (error) {
      if (options?.signal?.aborted || isHerdrAbortError(error)) {
        throw error;
      }
      const cause = error as NodeJS.ErrnoException & { stderr?: string };
      if (cause.code === "ENOENT") {
        throw new Error("Herdr is not installed or is not available on PATH");
      }
      throw herdrFailure(cause.stderr, cause.message);
    }
  },
};

/**
 * On failure the CLI writes `{"error":{"code":...,"message":...},"id":"cli:..."}` to stderr and
 * exits non-zero. Keep both halves: the code decides whether a caller may retry, the message is
 * what a human reads — reporting the raw envelope as the message helped nobody.
 */
function herdrFailure(stderr: string | undefined, fallback: string): HerdrError {
  const text = (stderr ?? "").trim();
  const envelope = parseFailureEnvelope(text);
  return envelope ? new HerdrError(envelope.code, envelope.message) : new HerdrError(undefined, text || fallback);
}

function parseFailureEnvelope(text: string): { code: string | undefined; message: string } | undefined {
  if (!text) return undefined;
  for (const candidate of [text, ...text.split(/\r?\n/u).reverse()]) {
    let value: unknown;
    // The CLI may print an informational line before its envelope, and prose before then.
    try { value = JSON.parse(candidate); } catch { continue; }
    const failure = asRecord(asRecord(value).error);
    const message = readString(failure, "message");
    // No recognisable envelope: the raw text is more honest than a made-up summary.
    if (message) return { code: readString(failure, "code"), message };
  }
  return undefined;
}

function parseHerdrJson(output: string): unknown {
  const trimmed = output.trim();
  if (!trimmed) return {};
  try {
    return JSON.parse(trimmed);
  } catch {
    const lines = trimmed.split(/\r?\n/u);
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      try {
        return JSON.parse(lines[index]);
      } catch {
        // Herdr may print an informational line before its JSON result.
      }
    }
    throw new Error(`Herdr returned non-JSON output: ${trimmed.slice(0, 300)}`);
  }
}

function findArray(value: unknown, keys: string[]): unknown[] {
  if (Array.isArray(value)) return value;
  const record = asRecord(value);
  for (const key of keys) {
    const nested = record[key];
    if (Array.isArray(nested)) return nested;
    const nestedRecord = asRecord(nested);
    if (Array.isArray(nestedRecord.agents)) return nestedRecord.agents;
  }
  return [];
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function readString(record: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    if (typeof record[key] === "string") return record[key];
  }
  return undefined;
}

function mapAgent(raw: unknown): HerdrAgent {
  const row = asRecord(raw);
  return {
    name: readString(row, "name", "agent_name", "agent"),
    paneId: readString(row, "pane_id", "paneId"),
    kind: readString(row, "kind", "agent_kind", "agent"),
    state: readString(row, "state", "status", "agent_status"),
    raw,
  };
}

function validateTarget(target: string): void {
  if (!/^[a-z][a-z0-9_-]{0,31}$|^w[a-zA-Z0-9]+:p[a-zA-Z0-9]+$/u.test(target)) {
    throw new Error("Herdr target must be an agent name or pane id such as w1:p2");
  }
}
