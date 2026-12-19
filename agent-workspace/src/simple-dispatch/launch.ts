/**
 * 极简派活的入口操作子域：
 * 涵盖列出在线 Worker、统一派活（契约幂等、worktree 隔离、无头/Herdr 双模启动）、
 * 中途传话/按键/打断、以及任务详情与实时输出查看。
 */
import { existsSync, mkdirSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { samePath } from "../fs-paths.mjs";
import {
  isProcessAlive,
  readHeadlessExitReceipt,
  readHeadlessMeta,
  readHeadlessOutputTail,
} from "../headless-runner.ts";
import {
  herdrAgentMeta,
  SIMPLE_WORKER_KINDS,
  type HerdrAgent,
  type SimpleWorkerKind,
} from "../herdr.ts";
import { getActiveTurnOrigin } from "../internal-control.ts";
import {
  captureRunBaseline,
  extractMentionedFilePaths,
  type FreshArtifactsReport,
} from "../simple-dispatch-artifacts.ts";
import type { SimpleExecutionMode } from "../simple-dispatch-policy.ts";
import {
  buildTaskContract,
  type SimpleDeliverMode,
  type SimpleDispatchLease,
  type SimpleDispatchRun,
  type SimpleDispatchStore,
  type SimpleDispatchTask,
  type SimpleTaskKind,
  type SimpleTaskOriginChannel,
  type SimpleTaskOriginTarget,
} from "../simple-dispatch-store.ts";
import {
  assertSafeDirectory,
  buildWorkerPrompt,
  clipText,
  createGitWorktree,
  firstLineTitle,
  hashTail,
  isWorkerKind,
  parseFreshArtifacts,
  tailLines,
  tryGitRoot,
} from "./helpers.ts";
import type { DispatchInput, SimpleDispatchContext, TellInput } from "./types.ts";

/** 列出 Herdr 实时 Agent 与每个窗格关联的活跃派活任务。 */
export async function listSimpleWorkers(ctx: SimpleDispatchContext): Promise<{
  agents: Array<{
    name: string;
    kind: string;
    state: string;
    paneId: string;
    cwd: string;
    isSelf: boolean;
    taskId: string | null;
    taskStatus: string | null;
  }>;
  defaults: { coding: SimpleWorkerKind; general: SimpleWorkerKind; fallback: readonly SimpleWorkerKind[] };
}> {
  const live = await ctx.deps.herdr.listAgents();
  const selfPane = process.env.HERDR_PANE_ID;
  const agents = live.map((agent) => {
    const meta = herdrAgentMeta(agent);
    const bound = agent.paneId ? ctx.store.activeForPane(agent.paneId) : undefined;
    return {
      name: agent.name ?? agent.paneId ?? "(unnamed)",
      kind: agent.kind ?? "unknown",
      state: agent.state ?? "unknown",
      paneId: agent.paneId ?? "-",
      cwd: meta.cwd ?? "-",
      isSelf: Boolean(selfPane && agent.paneId === selfPane),
      taskId: bound?.id ?? null,
      taskStatus: bound?.status ?? null,
    };
  });
  return {
    agents,
    defaults: {
      coding: ctx.policy.workers.coding,
      general: ctx.policy.workers.general,
      fallback: ctx.policy.fallback,
    },
  };
}

/** 统一派活入口：完成参数校验、结构化契约与幂等去重、worktree 隔离、基线快照、选窗格或无头启动与租约认领。 */
export async function dispatchSimpleTask(
  ctx: SimpleDispatchContext,
  input: DispatchInput,
): Promise<{
  task: SimpleDispatchTask;
  run?: SimpleDispatchRun;
  reusedWorker: boolean;
  deduplicated?: boolean;
  notes: string[];
}> {
  const promptBody = input.task.trim();
  if (!promptBody) throw new Error("任务说明 task 不能为空");

  const kind: SimpleTaskKind = input.kind ?? "general";
  const deliverMode: SimpleDeliverMode = input.deliver ?? "text";
  const deliverFile = input.deliverFile?.trim()
    || (deliverMode === "html-link" ? "report.html" : undefined);
  if (deliverMode === "file" && !deliverFile) {
    throw new Error("deliver=file 时必须指定 deliver_file（单个文件名）");
  }
  if (deliverFile && (deliverFile === "." || deliverFile === ".." || /[\\/\u0000-\u001f]/u.test(deliverFile))) {
    throw new Error("deliver_file 须为单个文件名，不能包含路径分隔符");
  }
  if (deliverMode === "html-link" && deliverFile && !deliverFile.toLowerCase().endsWith(".html")) {
    throw new Error("deliver=html-link 时 deliver_file 须以 .html 结尾");
  }
  const maxReworks = input.maxReworks ?? 2;
  if (!Number.isInteger(maxReworks) || maxReworks < 0 || maxReworks > 5) {
    throw new Error("max_reworks 须为 0 至 5 的整数");
  }

  const requestedWorker = input.worker?.trim();
  const notes: string[] = [];
  // 若用户显式点名了非通用类型的已有 Herdr 窗格/Agent 名称（如 metabot-install、w1T:p4），自动走 interactive；
  // 否则优先取 input.mode，缺省沿用 policy.defaultMode（代码默认 interactive 兼容历史测试，配置可设 headless）。
  const targetsNamedHerdrPane = Boolean(requestedWorker && !isWorkerKind(requestedWorker));
  const effectiveMode: SimpleExecutionMode = targetsNamedHerdrPane
    ? "interactive"
    : (input.mode ?? ctx.policy.defaultMode ?? "interactive");
  if (targetsNamedHerdrPane && input.mode === "headless") {
    throw new Error(`指定了具体 Herdr Agent/窗格 "${requestedWorker}"，不能使用 mode=headless；请省略 worker 或改为类型 ${SIMPLE_WORKER_KINDS.join(" / ")}`);
  }

  const liveAgents = effectiveMode === "interactive" ? await ctx.deps.herdr.listAgents() : [];
  const selfPane = process.env.HERDR_PANE_ID;

  const exactMatch = requestedWorker && effectiveMode === "interactive"
    ? liveAgents.find((a) => a.name === requestedWorker || a.paneId === requestedWorker)
    : undefined;
  const exactMeta = exactMatch ? herdrAgentMeta(exactMatch) : undefined;
  const sourceCwd = assertSafeDirectory(
    input.cwd?.trim() || exactMeta?.cwd || ctx.deps.defaultCwd(),
  );
  const title = input.title?.trim() || firstLineTitle(promptBody);
  const deliverDestination = input.deliverDestination?.trim() ?? (deliverMode === "html-link" ? "reports" : null);

  // 1. 构造规范化结构化契约并执行幂等防重派检查
  const { contract, contractHash } = buildTaskContract({
    title,
    task: promptBody,
    kind,
    sourceCwd,
    acceptance: input.acceptance,
    deliverMode,
    deliverFile: deliverFile ?? null,
    deliverDestination,
    maxReworks,
  });
  const idempotencyKey = input.idempotencyKey?.trim() || null;
  const reusable = ctx.store.findReusableDispatch(idempotencyKey, contractHash);
  if (reusable) {
    return {
      task: reusable,
      run: ctx.store.activeRun(reusable.id),
      reusedWorker: true,
      deduplicated: true,
      notes: ["命中幂等记录，直接返回原任务，不重复派发"],
    };
  }

  const active = ctx.store.listActive();
  if (active.length >= ctx.policy.maxConcurrent) {
    const summary = active.map((t) => `${t.id}(${t.workerName}:${t.status})`).join("、");
    throw new Error(`当前已有 ${active.length}/${ctx.policy.maxConcurrent} 个活跃任务（${summary}），请先完成或取消再派新活`);
  }

  if (!existsSync(sourceCwd)) mkdirSync(sourceCwd, { recursive: true });

  // 2. 按需建独立 Git worktree（显式开启、配置默认开启，或同项目并发修改）
  const concurrentSameDir = ctx.store.activeForSourceDir(sourceCwd);
  const wantWorktree = input.worktree === true
    || (input.worktree !== false && (ctx.policy.defaultWorktree || concurrentSameDir.length > 0));

  const taskId = ctx.store.newId();
  const runId = ctx.store.newRunId();
  let effectiveCwd = sourceCwd;
  let worktreePath: string | null = null;
  let branchName: string | null = null;

  if (wantWorktree) {
    const repoRoot = tryGitRoot(sourceCwd);
    if (!repoRoot) {
      if (input.worktree === true) {
        throw new Error(`目录 ${sourceCwd} 不是 Git 仓库，无法建立 worktree`);
      }
      notes.push("目标目录不是 Git 仓库，已在原目录直接执行");
    } else {
      const wt = createGitWorktree(repoRoot, ctx.deps.stateRoot, taskId);
      effectiveCwd = wt.worktreePath;
      worktreePath = wt.worktreePath;
      branchName = wt.branchName;
      if (wt.dirtySource) {
        notes.push(`源目录存在未提交修改，已基于 HEAD 切出独立 worktree（分支 ${wt.branchName}）`);
      } else {
        notes.push(`已建立独立 worktree（分支 ${wt.branchName}）`);
      }
    }
  }

  // 3A. 无头单次通道（Headless）：零 Herdr Tab 污染，直接后台拉起原生无头进程，跑完即退出并唤醒主 Pi 验收。
  if (effectiveMode === "headless") {
    const requestedKind: SimpleWorkerKind = requestedWorker && isWorkerKind(requestedWorker)
      ? requestedWorker
      : ctx.policy.workers[kind];
    const tryKinds: SimpleWorkerKind[] = requestedWorker && isWorkerKind(requestedWorker)
      ? [requestedKind]
      : [...new Set([requestedKind, ...ctx.policy.fallback])];
    const chosenKind = tryKinds.find((candidate) => ctx.headless.isAvailable(candidate));
    if (!chosenKind) {
      throw new Error(`未找到可用的无头 Worker 可执行文件（已尝试 ${tryKinds.join(" -> ")}）；请检查 CLI 安装或改用 mode=interactive`);
    }
    if (chosenKind !== requestedKind) {
      notes.push(`${requestedKind} 无头 CLI 不可用，已自动回退到 ${chosenKind}`);
    }

    const now = ctx.now();
    const watchedPaths = extractMentionedFilePaths(promptBody, effectiveCwd, deliverFile ?? null);
    const { baseline, baselineHash } = captureRunBaseline(effectiveCwd, watchedPaths, now);
    const finalPrompt = buildWorkerPrompt({
      task: promptBody,
      cwd: effectiveCwd,
      acceptance: input.acceptance,
      worktreeBranch: branchName,
      deliverMode,
      deliverFile: deliverFile ?? null,
    });

    const activeOrigin = ctx.deps.getActiveTurnOrigin?.() ?? getActiveTurnOrigin();
    const originChannel: SimpleTaskOriginChannel = input.originChannel ?? activeOrigin?.channel ?? "telegram";
    const originTarget: SimpleTaskOriginTarget | null =
      input.originTarget !== undefined
        ? input.originTarget
        : (activeOrigin?.target ? { ...activeOrigin.target } : null);

    const syntheticPaneId = `headless:${taskId}`;
    const workerName = `headless-${chosenKind}-${taskId.slice(2)}`;
    const record = ctx.store.createTask({
      id: taskId,
      runId,
      idempotencyKey,
      contract,
      title,
      task: promptBody,
      kind,
      cwd: effectiveCwd,
      sourceCwd,
      worktreePath,
      branchName,
      workerKind: chosenKind,
      workerName,
      executionMode: "headless",
      paneId: syntheticPaneId,
      terminalId: null,
      workerCreated: false,
      lastStateSeq: null,
      screenBaselineHash: null,
      baseline,
      baselineHash,
      ownerId: ctx.ownerId,
      leaseTtlMs: ctx.leaseTtlMs,
      maxConcurrent: ctx.policy.maxConcurrent,
      maxReworks,
      deliverMode,
      deliverFile: deliverFile ?? null,
      deliverDestination,
      originChannel,
      originTarget,
      now: ctx.now(),
    });

    let finalRecord = record;
    if (ctx.deps.onTaskDispatched) {
      try {
        const uiResult = await ctx.deps.onTaskDispatched(record);
        if (uiResult?.rootMessageId && !record.originTarget?.rootMessageId) {
          finalRecord = ctx.store.bindOriginTarget(
            record.id,
            { ...(record.originTarget ?? {}), rootMessageId: uiResult.rootMessageId },
            record.originChannel,
            ctx.now(),
          );
        }
      } catch (error) {
        ctx.log(`[simple-dispatch] onTaskDispatched hook failed for ${record.id}`, error);
      }
    }

    try {
      ctx.launchHeadlessRun(finalRecord, runId, finalPrompt);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      ctx.store.markFailed(finalRecord.id, `无头进程启动失败：${msg}`, ctx.now());
      throw error;
    }

    return {
      task: finalRecord,
      run: ctx.store.activeRun(finalRecord.id),
      reusedWorker: false,
      deduplicated: false,
      notes,
    };
  }

  // 3B. 选定或新建 Herdr 交互窗格
  const isIdleUnoccupied = (agent: HerdrAgent): boolean => {
    if (!agent.paneId || (selfPane && agent.paneId === selfPane)) return false;
    if (agent.state !== "idle" && agent.state !== "done") return false;
    return !ctx.store.activeForPane(agent.paneId);
  };

  let chosenAgent: HerdrAgent | undefined;
  let chosenKind: SimpleWorkerKind | undefined;
  let reusedWorker = false;

  if (exactMatch) {
    if (selfPane && exactMatch.paneId === selfPane) {
      throw new Error("不能把任务派给主 Pi 自己，请指定其他 Agent 或类型");
    }
    const sameDir = Boolean(exactMeta?.cwd && samePath(exactMeta.cwd, effectiveCwd));
    const free = isIdleUnoccupied(exactMatch);
    if (free && sameDir) {
      chosenAgent = exactMatch;
      chosenKind = (exactMatch.kind && isWorkerKind(exactMatch.kind)) ? exactMatch.kind : ctx.policy.workers[kind];
      reusedWorker = true;
    } else if (!isWorkerKind(requestedWorker!)) {
      const busyTask = exactMatch.paneId ? ctx.store.activeForPane(exactMatch.paneId) : undefined;
      if (busyTask) {
        throw new Error(`Agent "${requestedWorker}" 正忙于任务 ${busyTask.id}（${busyTask.status}）；可用 worker_tell 传话或换其他 Worker`);
      }
      if (!free) {
        throw new Error(`Agent "${requestedWorker}" 当前状态为 ${exactMatch.state ?? "unknown"}，暂不可派新任务`);
      }
      if (!sameDir) {
        throw new Error(`Agent "${requestedWorker}" 所在目录为 ${exactMeta?.cwd ?? "未知"}，与要求目录 ${effectiveCwd} 不一致；不传具体窗格名可自动在新 Tab 启动`);
      }
    }
  }

  if (!chosenAgent) {
    const requestedKind: SimpleWorkerKind = requestedWorker && isWorkerKind(requestedWorker)
      ? requestedWorker
      : ctx.policy.workers[kind];
    if (requestedWorker && !isWorkerKind(requestedWorker) && !exactMatch) {
      throw new Error(`找不到名为 "${requestedWorker}" 的 Herdr Agent；可用 worker_list 查看，或直接传类型 ${SIMPLE_WORKER_KINDS.join(" / ")}`);
    }
    const candidate = liveAgents.find((agent) => {
      if (!isIdleUnoccupied(agent)) return false;
      if (agent.kind !== requestedKind) return false;
      const meta = herdrAgentMeta(agent);
      return Boolean(meta.cwd && samePath(meta.cwd, effectiveCwd));
    });
    if (candidate) {
      chosenAgent = candidate;
      chosenKind = requestedKind;
      reusedWorker = true;
    } else {
      const tryKinds: SimpleWorkerKind[] = requestedWorker && isWorkerKind(requestedWorker)
        ? [requestedKind]
        : [...new Set([requestedKind, ...ctx.policy.fallback])];
      const errors: string[] = [];
      for (const candidateKind of tryKinds) {
        const workerName = `${candidateKind}-${taskId.slice(2)}`;
        try {
          chosenAgent = await ctx.deps.herdr.spawnWorkerInTab(workerName, effectiveCwd, candidateKind, {
            label: `${candidateKind} · ${clipText(title, 18)}`,
          });
          chosenKind = candidateKind;
          reusedWorker = false;
          if (candidateKind !== requestedKind) {
            notes.push(`${requestedKind} 暂不可用，已自动回退到 ${candidateKind}`);
          }
          break;
        } catch (error) {
          errors.push(`${candidateKind}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      if (!chosenAgent || !chosenKind) {
        throw new Error(`启动 Worker 失败（已尝试 ${tryKinds.join(" -> ")}）：${errors.join("；")}`);
      }
    }
  }

  const paneId = chosenAgent.paneId;
  if (!paneId) throw new Error("目标 Worker 缺少有效的 Herdr pane id");
  const workerName = chosenAgent.name ?? paneId;

  // 4. 无感拍摄本轮目录基线快照 + 屏幕基线（用于停下后自动算出新鲜产物与 SHA-256）
  const now = ctx.now();
  const watchedPaths = extractMentionedFilePaths(promptBody, effectiveCwd, deliverFile ?? null);
  const { baseline, baselineHash } = captureRunBaseline(effectiveCwd, watchedPaths, now);

  let screenHash: string | null = null;
  try {
    const beforeScreen = await ctx.deps.herdr.readAgent(paneId, 40);
    screenHash = hashTail(beforeScreen);
  } catch { /* 读取屏幕基线失败不阻塞派发 */ }

  const finalPrompt = buildWorkerPrompt({
    task: promptBody,
    cwd: effectiveCwd,
    acceptance: input.acceptance,
    worktreeBranch: branchName,
    deliverMode,
    deliverFile: deliverFile ?? null,
  });
  const submitted = await ctx.deps.herdr.promptDirect(paneId, finalPrompt);

  const activeOrigin = ctx.deps.getActiveTurnOrigin?.() ?? getActiveTurnOrigin();
  const originChannel: SimpleTaskOriginChannel = input.originChannel ?? activeOrigin?.channel ?? "telegram";
  const originTarget: SimpleTaskOriginTarget | null =
    input.originTarget !== undefined
      ? input.originTarget
      : (activeOrigin?.target ? { ...activeOrigin.target } : null);

  // 5. 写事务内原子落库 task / run / lease / event（含发起来源渠道路由元数据）
  const record = ctx.store.createTask({
    id: taskId,
    runId,
    idempotencyKey,
    contract,
    title,
    task: promptBody,
    kind,
    cwd: effectiveCwd,
    sourceCwd,
    worktreePath,
    branchName,
    workerKind: chosenKind!,
    workerName: submitted.agentName ?? workerName,
    paneId: submitted.paneId,
    terminalId: submitted.terminalId ?? herdrAgentMeta(chosenAgent).terminalId ?? null,
    workerCreated: !reusedWorker,
    lastStateSeq: submitted.stateChangeSeq ?? herdrAgentMeta(chosenAgent).stateChangeSeq ?? null,
    screenBaselineHash: screenHash,
    baseline,
    baselineHash,
    ownerId: ctx.ownerId,
    leaseTtlMs: ctx.leaseTtlMs,
    maxConcurrent: ctx.policy.maxConcurrent,
    maxReworks,
    deliverMode,
    deliverFile: deliverFile ?? null,
    deliverDestination,
    originChannel,
    originTarget,
    now: ctx.now(),
  });

  let finalRecord = record;
  if (ctx.deps.onTaskDispatched) {
    try {
      const uiResult = await ctx.deps.onTaskDispatched(record);
      if (uiResult?.rootMessageId && !record.originTarget?.rootMessageId) {
        finalRecord = ctx.store.bindOriginTarget(
          record.id,
          { ...(record.originTarget ?? {}), rootMessageId: uiResult.rootMessageId },
          record.originChannel,
          ctx.now(),
        );
      }
    } catch (error) {
      ctx.log(`[simple-dispatch] onTaskDispatched hook failed for ${record.id}`, error);
    }
  }

  if (ctx.canUseWatchers()) {
    ctx.ensureWatcher(finalRecord);
  }

  return {
    task: finalRecord,
    run: ctx.store.activeRun(finalRecord.id),
    reusedWorker,
    deduplicated: false,
    notes,
  };
}

/** 给运行中、弹窗受阻或待验收的 Worker 传话、按键或打断改方向。 */
export async function tellSimpleWorker(
  ctx: SimpleDispatchContext,
  input: TellInput,
): Promise<{
  task?: SimpleDispatchTask;
  target: string;
  paneId: string;
  action: string;
  screenTail?: string;
}> {
  const message = input.message?.trim();
  const keys = input.keys?.map((k) => k.trim()).filter(Boolean) ?? [];
  if (!message && keys.length === 0) {
    throw new Error("message 和 keys 至少需要提供一个");
  }

  let task = input.taskId ? ctx.store.require(input.taskId) : undefined;
  if (task && task.executionMode === "headless") {
    throw new Error(
      `任务 ${task.id} 运行在无头（headless）模式，无交互窗格不支持中途传话；可等其退出后通过 task_finish(rework) 返工，或先 cancel 后改用 mode="interactive" 重新派发`,
    );
  }
  let target = task?.paneId ?? input.worker?.trim();
  if (!target) throw new Error("请提供 task_id 或 worker 名称/paneId");

  if (!task) {
    const live = await ctx.deps.herdr.getAgent(target);
    if (live.paneId) task = ctx.store.activeForPane(live.paneId);
    target = live.paneId ?? target;
  }

  const agent = await ctx.deps.herdr.getAgent(target);
  if (!agent.paneId) throw new Error("无法获取目标 Worker 的 paneId");
  const selfPane = process.env.HERDR_PANE_ID;
  if (selfPane && agent.paneId === selfPane) {
    throw new Error("不能向主 Pi 自己的窗格发送 worker_tell");
  }

  // 关键竞态防线：在发送按键/esc 中断/新指令前先中止旧 watcher 并推进 generation，
  // 避免 interrupt 期间旧 watcher 抢先观测到短暂 idle 误标 waiting_review。
  const watchedTaskId = task?.id;
  if (watchedTaskId) ctx.cancelWatcher(watchedTaskId);

  const actions: string[] = [];

  try {
    if (keys.length > 0) {
      await ctx.deps.herdr.sendKeys(agent.paneId, keys);
      actions.push(`按键 [${keys.join(" ")}]`);
    }

    let current = keys.length > 0 ? await ctx.deps.herdr.getAgent(agent.paneId) : agent;
    if (message) {
      if (current.state === "working") {
        if (!input.interrupt) {
          throw new Error(
            `Worker "${current.name ?? current.paneId}" 正在执行中。如需立刻打断它并切新方向，请带 interrupt=true 再调用 worker_tell`,
          );
        }
        await ctx.deps.herdr.interruptAgent(agent.paneId);
        actions.push("已发 esc 打断当前生成");
        for (let attempt = 0; attempt < 10; attempt++) {
          await sleep(400);
          current = await ctx.deps.herdr.getAgent(agent.paneId);
          if (current.state !== "working") break;
          if (attempt === 4) await ctx.deps.herdr.interruptAgent(agent.paneId);
        }
        if (current.state === "working") {
          throw new Error("已发送中断键，但 Worker 仍在运行；请稍后重试或用 task_finish(cancel) 取消");
        }
      }

      if (current.state === "blocked") {
        await ctx.deps.herdr.sendTextAndEnter(agent.paneId, message);
        actions.push("已回复 blocked 弹窗并回车");
      } else {
        await ctx.deps.herdr.promptDirect(agent.paneId, message);
        actions.push("已发送新指令");
      }
    }

    let screenTail: string | undefined;
    let screenHash: string | null = null;
    try {
      const screen = await ctx.deps.herdr.readAgent(agent.paneId, 40);
      screenTail = tailLines(screen, 12);
      screenHash = hashTail(screen);
    } catch { /* 读屏失败不阻断返回 */ }

    const refreshed = await ctx.deps.herdr.getAgent(agent.paneId).catch(() => current);
    const meta = herdrAgentMeta(refreshed);
    if (task && ctx.store.isActiveStatus(task.status)) {
      const now = ctx.now();
      task = ctx.store.markRunningForFollowup(
        task.id,
        `${actions.join("；")}${message ? `：${clipText(message, 160)}` : ""}`,
        meta.stateChangeSeq ?? null,
        screenHash,
        now,
      );
      if (task.activeRunId) {
        ctx.store.claimLease(task.id, task.activeRunId, ctx.ownerId, ctx.leaseTtlMs, now);
      }
      ctx.expireRelayEvents(task.id, "任务已收到新指令并继续运行");
    }

    return {
      ...(task ? { task } : {}),
      target: refreshed.name ?? agent.paneId,
      paneId: agent.paneId,
      action: actions.join("，"),
      ...(screenTail ? { screenTail } : {}),
    };
  } finally {
    // 无论 tell 成功还是中途报错，按数据库最新状态决定是否重挂 watcher，避免失管。
    if (watchedTaskId && ctx.canUseWatchers()) {
      const latest = ctx.store.get(watchedTaskId);
      if (latest && (latest.status === "running" || latest.status === "blocked")) {
        ctx.ensureWatcher(latest);
      }
    }
  }
}

/** 查看任务详情、Run 与新鲜产物哈希清单，并按需抓屏；不传 taskId 时返回最近任务清单。 */
export async function inspectSimpleTask(
  ctx: SimpleDispatchContext,
  taskId?: string,
  readScreen = true,
  lines = 80,
): Promise<{
  tasks?: SimpleDispatchTask[];
  task?: SimpleDispatchTask;
  activeRun?: SimpleDispatchRun;
  runs?: SimpleDispatchRun[];
  lease?: SimpleDispatchLease;
  freshArtifacts?: FreshArtifactsReport;
  liveAgent?: { state: string; cwd?: string; terminalId?: string } | { gone: true; error: string };
  screen?: string;
  events?: ReturnType<SimpleDispatchStore["events"]>;
}> {
  if (!taskId?.trim()) {
    return { tasks: ctx.store.listRecent(15) };
  }
  const task = ctx.store.require(taskId);
  let activeRun = ctx.store.activeRun(task.id);
  if (task.status === "waiting_review" && activeRun && !activeRun.freshArtifactsJson && activeRun.baselineJson) {
    ctx.computeAndSaveArtifacts(task, ctx.now());
    activeRun = ctx.store.activeRun(task.id);
  }
  let liveAgent: { state: string; cwd?: string; terminalId?: string } | { gone: true; error: string } | undefined;
  let screen: string | undefined;
  if (task.executionMode === "headless") {
    const runId = task.activeRunId;
    const activeHandle = ctx.getHeadlessHandle(task.id);
    const exitReceipt = runId ? readHeadlessExitReceipt(ctx.deps.stateRoot, task.id, runId) : null;
    const meta = runId ? readHeadlessMeta(ctx.deps.stateRoot, task.id, runId) : null;
    if (activeHandle && (!exitReceipt || exitReceipt.runId !== runId)) {
      liveAgent = { state: "headless-running", cwd: task.cwd, terminalId: activeHandle.pid ? `pid:${activeHandle.pid}` : undefined };
    } else if (exitReceipt) {
      const stateText = exitReceipt.aborted
        ? "headless-aborted"
        : exitReceipt.timedOut
          ? "headless-timeout"
          : exitReceipt.exitCode === 0
            ? "headless-done"
            : `headless-exit-${exitReceipt.exitCode ?? "error"}`;
      liveAgent = { state: stateText, cwd: task.cwd, terminalId: exitReceipt.pid ? `pid:${exitReceipt.pid}` : undefined };
    } else if (meta && isProcessAlive(meta.pid)) {
      liveAgent = { state: "headless-running", cwd: task.cwd, terminalId: `pid:${meta.pid}` };
    } else {
      liveAgent = { gone: true, error: "无头进程已退出" };
    }
    if (readScreen && runId) {
      screen = readHeadlessOutputTail(ctx.deps.stateRoot, task.id, runId, lines);
    }
  } else {
    try {
      const agent = await ctx.deps.herdr.getAgent(task.paneId);
      const meta = herdrAgentMeta(agent);
      liveAgent = { state: agent.state ?? "unknown", cwd: meta.cwd, terminalId: meta.terminalId };
      if (readScreen) {
        screen = await ctx.deps.herdr.readAgent(task.paneId, lines);
      }
    } catch (error) {
      liveAgent = { gone: true, error: error instanceof Error ? error.message : String(error) };
    }
  }
  return {
    task,
    activeRun,
    runs: ctx.store.listRuns(task.id),
    lease: ctx.store.getLease(task.id),
    freshArtifacts: parseFreshArtifacts(activeRun),
    liveAgent,
    ...(screen !== undefined ? { screen } : {}),
    events: ctx.store.events(task.id, 12),
  };
}
