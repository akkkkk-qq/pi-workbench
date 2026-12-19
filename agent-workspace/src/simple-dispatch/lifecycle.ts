/**
 * 极简派活的生命周期流转子域：
 * 涵盖 resume（解卡/刷新快照）、cancel（取消与清理进程树/新建窗格）、rework（新建独立返工 Run），
 * 以及无头进程的退出收口与磁盘回执兜底对账。
 */
import {
  isProcessAlive,
  readHeadlessExitReceipt,
  readHeadlessMeta,
  readHeadlessOutputTail,
  type HeadlessExitReceipt,
} from "../headless-runner.ts";
import { herdrAgentMeta, type HerdrAgent } from "../herdr.ts";
import { captureRunBaseline, extractMentionedFilePaths } from "../simple-dispatch-artifacts.ts";
import type { SimpleDispatchTask } from "../simple-dispatch-store.ts";
import { clipText, hashTail, tailLines } from "./helpers.ts";
import type { FinishResult, SimpleDispatchContext } from "./types.ts";

/** 处理无头进程退出回执：正常退出转 waiting_review 并算产物哈希与唤醒主 Agent，异常记 failed（不算业务返工）。 */
export async function handleHeadlessExit(
  ctx: SimpleDispatchContext,
  taskId: string,
  runId: string,
  receipt: HeadlessExitReceipt,
): Promise<void> {
  if (ctx.isStopped()) return;
  const latest = ctx.store.get(taskId);
  if (!latest || latest.executionMode !== "headless") return;
  if (latest.status !== "running" && latest.status !== "blocked") return;
  if (latest.activeRunId && latest.activeRunId !== runId) return;
  if (receipt.aborted) return;

  const now = ctx.now();
  const wakeRetryMs = ctx.deps.wakeRetryMs ?? 90_000;
  if (receipt.exitCode === 0 && !receipt.timedOut && !receipt.error) {
    const updated = ctx.store.markWaitingReview(latest.id, "done", null, now);
    ctx.computeAndSaveArtifacts(updated, now);
    if (ctx.isStopped()) return;
    await ctx.ensureReviewWoken(updated, now, wakeRetryMs);
    return;
  }

  const tail = readHeadlessOutputTail(ctx.deps.stateRoot, latest.id, runId, 12);
  const baseReason = receipt.timedOut
    ? `无头执行超时（${Math.round(ctx.headlessTimeoutMs() / 1000)}s）`
    : receipt.error
      ? `无头执行异常：${receipt.error}`
      : `无头进程非零退出（exitCode=${receipt.exitCode ?? "null"}${receipt.signal ? `, signal=${receipt.signal}` : ""}）`;
  const reason = tail ? `${baseReason}；末尾输出：${clipText(tail.replace(/\s+/gu, " "), 240)}` : baseReason;
  ctx.store.markFailed(latest.id, reason, now);
  await ctx.notifySafe(
    latest,
    `⚠️ 无头任务 ${latest.id}（${latest.title}）执行失败：${clipText(reason, 400)}（基础设施/执行异常，不算业务返工）。`,
  );
}

/** 对无本进程内存句柄的无头任务执行磁盘回执与 PID 兜底对账（进程已死且缺回执时绝不猜测成功）。 */
export async function reconcileHeadlessTask(
  ctx: SimpleDispatchContext,
  task: SimpleDispatchTask,
  now: number,
  wakeRetryMs: number,
): Promise<void> {
  const runId = task.activeRunId;
  if (!runId) {
    ctx.store.markFailed(task.id, "无头任务缺少活跃 runId，无法恢复", now);
    return;
  }
  const receipt = readHeadlessExitReceipt(ctx.deps.stateRoot, task.id, runId);
  if (receipt) {
    await handleHeadlessExit(ctx, task.id, runId, receipt);
    return;
  }
  const meta = readHeadlessMeta(ctx.deps.stateRoot, task.id, runId);
  if (meta && isProcessAlive(meta.pid)) {
    return;
  }
  // 进程已退出但无 exit.json 回执：绝不猜测成功，标记 failed 并通知人工核查。
  const reason = "无头进程已退出且缺少退出回执（可能为主实例重启或进程被外部终止）";
  ctx.store.markFailed(task.id, reason, now);
  await ctx.notifySafe(task, `⚠️ 无头任务 ${task.id}（${task.title}）：${reason}，请核查现场后决定是否重派。`);
  void wakeRetryMs;
}

async function resumeHeadlessTask(ctx: SimpleDispatchContext, task: SimpleDispatchTask): Promise<FinishResult> {
  const now = ctx.now();
  const runId = task.activeRunId;
  const screen = runId ? readHeadlessOutputTail(ctx.deps.stateRoot, task.id, runId, 80) : "";
  if (!runId) {
    const failed = ctx.store.markFailed(task.id, "无头任务缺少活跃 runId", now);
    return { task: failed, run: ctx.store.activeRun(task.id), message: `任务 ${task.id} 缺少活跃 runId，已标记为 failed`, screen };
  }
  const activeHandle = ctx.getHeadlessHandle(task.id);
  const receipt = readHeadlessExitReceipt(ctx.deps.stateRoot, task.id, runId);
  const meta = readHeadlessMeta(ctx.deps.stateRoot, task.id, runId);
  ctx.store.claimLease(task.id, runId, ctx.ownerId, ctx.leaseTtlMs, now);

  if (activeHandle && (!receipt || receipt.runId !== runId)) {
    return { task, run: ctx.store.activeRun(task.id), message: `无头任务 ${task.id} 仍在后台运行中（pid=${activeHandle.pid ?? "?"}）`, screen };
  }
  if (receipt) {
    if (receipt.exitCode === 0 && !receipt.timedOut && !receipt.aborted && !receipt.error) {
      const updated = ctx.store.markWaitingReview(task.id, "done", null, now);
      const report = ctx.computeAndSaveArtifacts(updated, now);
      const artifactNote = report
        ? `；已刷新新鲜产物快照（${report.artifacts.length} 个变更文件，hash=${report.artifactsHash.slice(0, 10)}）`
        : "";
      return {
        task: updated,
        run: ctx.store.activeRun(task.id),
        message: `无头任务 ${task.id} 已退出（exitCode=0）并进入待验收（waiting_review）${artifactNote}，请检查产物后调用 task_finish(accept/rework)`,
        screen,
      };
    }
    const reason = receipt.error ?? `无头进程非零退出（exitCode=${receipt.exitCode ?? "null"}）`;
    const failed = ctx.store.markFailed(task.id, reason, now);
    return { task: failed, run: ctx.store.activeRun(task.id), message: `无头任务 ${task.id} 执行未成功（${reason}），已标记为 failed`, screen };
  }
  if (meta && isProcessAlive(meta.pid)) {
    return { task, run: ctx.store.activeRun(task.id), message: `无头任务 ${task.id} 进程仍在运行（pid=${meta.pid}）`, screen };
  }
  const failed = ctx.store.markFailed(task.id, "无头进程已退出且缺少退出回执", now);
  return { task: failed, run: ctx.store.activeRun(task.id), message: `无头任务 ${task.id} 进程已退出且缺少退出回执，已标记为 failed`, screen };
}

/** 一键解卡并刷新窗格/进程状态与新鲜产物快照。 */
export async function resumeSimpleTask(ctx: SimpleDispatchContext, task: SimpleDispatchTask): Promise<FinishResult> {
  ctx.cancelWatcher(task.id);
  if (task.executionMode === "headless") {
    return resumeHeadlessTask(ctx, task);
  }
  let agent: HerdrAgent;
  const now = ctx.now();
  try {
    agent = await ctx.deps.herdr.getAgent(task.paneId);
  } catch (error) {
    const reason = `核查窗格失败（${error instanceof Error ? error.message : String(error)}）`;
    const failed = ctx.store.markFailed(task.id, reason, now);
    return { task: failed, run: ctx.store.activeRun(task.id), message: `任务 ${task.id} 对应的窗格已不存在：${reason}` };
  }
  const meta = herdrAgentMeta(agent);
  let screen = "";
  try { screen = await ctx.deps.herdr.readAgent(task.paneId, 80); } catch { /* ignore */ }
  if (task.terminalId && meta.terminalId && task.terminalId !== meta.terminalId) {
    const failed = ctx.store.markFailed(task.id, "原窗格终端会话已更换，不能继续绑定旧任务", now);
    return { task: failed, run: ctx.store.activeRun(task.id), message: `任务 ${task.id} 原终端已更换，已标记为 failed，请确认后重新派发`, screen };
  }
  if (task.activeRunId) {
    ctx.store.claimLease(task.id, task.activeRunId, ctx.ownerId, ctx.leaseTtlMs, now);
  }
  if (agent.state === "working") {
    const updated = ctx.store.markWorking(task.id, meta.stateChangeSeq ?? null, now);
    if (ctx.canUseWatchers()) ctx.ensureWatcher(updated);
    return { task: updated, run: ctx.store.activeRun(task.id), message: `任务 ${task.id} 的 Worker 仍在运行中，已恢复监控`, screen };
  }
  if (agent.state === "blocked") {
    const updated = ctx.store.markBlocked(task.id, tailLines(screen, 15) || "等待人工确认", meta.stateChangeSeq ?? null, false, now);
    if (ctx.canUseWatchers()) ctx.ensureWatcher(updated);
    return { task: updated, run: ctx.store.activeRun(task.id), message: `任务 ${task.id} 当前卡在弹窗/提问，请用 worker_tell 回复或按键`, screen };
  }
  const updated = ctx.store.markWaitingReview(task.id, agent.state ?? "idle", meta.stateChangeSeq ?? null, now);
  const report = ctx.computeAndSaveArtifacts(updated, now);
  const artifactNote = report
    ? `；已刷新新鲜产物快照（${report.artifacts.length} 个变更文件，hash=${report.artifactsHash.slice(0, 10)}）`
    : "";
  return {
    task: updated,
    run: ctx.store.activeRun(task.id),
    message: `任务 ${task.id} 已解卡并进入待验收（waiting_review）${artifactNote}，请检查产物后调用 task_finish(accept/rework)`,
    screen,
  };
}

/** 取消任务：先撤 watcher 防止竞态写入，再按模式中止无头进程树或发送 esc/关闭本次新建窗格。 */
export async function cancelSimpleTask(
  ctx: SimpleDispatchContext,
  task: SimpleDispatchTask,
  closePane: boolean,
  reason?: string,
): Promise<FinishResult> {
  // 取消前先中止 watcher，防止发 esc / 关窗格瞬间 watcher 抢先写入 waiting_review 或 failed。
  ctx.cancelWatcher(task.id);
  if (task.executionMode === "headless") {
    const notes: string[] = [];
    const handle = ctx.getHeadlessHandle(task.id);
    if (handle) {
      handle.abort(reason?.trim() || "任务已取消");
      ctx.deleteHeadlessHandle(task.id);
      notes.push("已中止无头进程树");
    } else {
      notes.push("无头进程已不在运行");
    }
    const detail = [reason?.trim() || "已取消", ...notes].join("；");
    const updated = ctx.store.markCancelled(task.id, detail, ctx.now());
    ctx.expireRelayEvents(task.id, "任务已取消");
    return { task: updated, run: ctx.store.activeRun(task.id), message: `任务 ${task.id} 已取消（${detail}）` };
  }
  const notes: string[] = [];
  try {
    const agent = await ctx.deps.herdr.getAgent(task.paneId);
    const meta = herdrAgentMeta(agent);
    const sameTerminal = !task.terminalId || !meta.terminalId || task.terminalId === meta.terminalId;
    if (sameTerminal) {
      if (agent.state === "working") {
        await ctx.deps.herdr.interruptAgent(task.paneId);
        notes.push("已发送 esc 中断");
      }
      if (closePane && task.workerCreated) {
        await ctx.deps.herdr.closePane(task.paneId);
        notes.push("已关闭本次新建窗格");
      } else if (closePane && !task.workerCreated) {
        notes.push("该窗格为复用已有窗格，未关闭");
      }
    } else {
      notes.push("原终端已变更，跳过发送中断键");
    }
  } catch {
    notes.push("窗格已退出，直接取消记录");
  }
  const detail = [reason?.trim() || "已取消", ...notes].join("；");
  const updated = ctx.store.markCancelled(task.id, detail, ctx.now());
  ctx.expireRelayEvents(task.id, "任务已取消");
  return { task: updated, run: ctx.store.activeRun(task.id), message: `任务 ${task.id} 已取消（${detail}）` };
}

/** 发起返工：校验返工上限、重拍目录基线快照，并创建独立子 Run 派回无头进程或原 Herdr 窗格。 */
export async function reworkSimpleTask(
  ctx: SimpleDispatchContext,
  task: SimpleDispatchTask,
  feedback: string,
  force: boolean,
): Promise<FinishResult> {
  const text = feedback.trim();
  if (!text) throw new Error("rework 必须提供具体的修改要求 feedback");
  if (!force && task.reworkCount >= task.maxReworks) {
    throw new Error(`任务 ${task.id} 已达到返工上限（${task.reworkCount}/${task.maxReworks}），请向用户汇报当前问题；若用户明确同意继续修改可传 force=true`);
  }
  ctx.cancelWatcher(task.id);
  if (task.executionMode === "headless") {
    const existing = ctx.getHeadlessHandle(task.id);
    if (existing) {
      existing.abort("开始新一轮返工");
      ctx.deleteHeadlessHandle(task.id);
    }
    const now = ctx.now();
    const watchedPaths = extractMentionedFilePaths(`${task.task}\n${text}`, task.cwd, task.deliverFile);
    const { baseline, baselineHash } = captureRunBaseline(task.cwd, watchedPaths, now);
    const prevTail = task.activeRunId
      ? readHeadlessOutputTail(ctx.deps.stateRoot, task.id, task.activeRunId, 30)
      : "";
    const updated = ctx.store.markRework(task.id, text, null, null, now, {
      baseline,
      baselineHash,
      ownerId: ctx.ownerId,
      leaseTtlMs: ctx.leaseTtlMs,
    });
    ctx.expireRelayEvents(task.id, "已派发返工");
    const newRunId = updated.activeRunId!;
    const reworkPrompt = [
      `原任务：${task.task}`,
      ...(prevTail ? ["", "上一轮执行输出末尾摘录：", prevTail] : []),
      "",
      `主 Agent 验收未通过（第 ${updated.reworkCount} 轮无头返工），请在工作区 ${task.cwd} 针对以下具体问题修改并自检：`,
      "",
      text,
    ].join("\n");
    ctx.launchHeadlessRun(updated, newRunId, reworkPrompt);
    return {
      task: updated,
      run: ctx.store.activeRun(updated.id),
      message: `已为无头任务 ${updated.id} 创建返工 run=${newRunId}（第 ${updated.reworkCount}/${updated.maxReworks} 轮，基线 ${baselineHash.slice(0, 10)}），已启动新一轮无头 ${updated.workerKind} 进程`,
    };
  }
  const agent = await ctx.deps.herdr.getAgent(task.paneId);
  const meta = herdrAgentMeta(agent);
  if (task.terminalId && meta.terminalId && task.terminalId !== meta.terminalId) {
    throw new Error("原 Worker 终端已更换，无法复用原会话返工，请用 dispatch 重新派发");
  }
  const now = ctx.now();
  // 为新一轮返工重拍独立基线快照，使返工产出的新鲜文件可与上一轮区分核对
  const watchedPaths = extractMentionedFilePaths(`${task.task}\n${text}`, task.cwd, task.deliverFile);
  const { baseline, baselineHash } = captureRunBaseline(task.cwd, watchedPaths, now);
  let screenHash: string | null = null;
  try { screenHash = hashTail(await ctx.deps.herdr.readAgent(task.paneId, 40)); } catch { /* ignore */ }
  const reworkPrompt = `主 Agent 验收未通过（第 ${task.reworkCount + 1} 轮返工），请针对以下具体问题修改并自检：\n\n${text}`;
  await ctx.deps.herdr.promptDirect(task.paneId, reworkPrompt);
  const updated = ctx.store.markRework(task.id, text, meta.stateChangeSeq ?? null, screenHash, now, {
    baseline,
    baselineHash,
    ownerId: ctx.ownerId,
    leaseTtlMs: ctx.leaseTtlMs,
  });
  ctx.expireRelayEvents(task.id, "已派发返工");
  if (ctx.canUseWatchers()) ctx.ensureWatcher(updated);
  return {
    task: updated,
    run: ctx.store.activeRun(task.id),
    message: `已为任务 ${updated.id} 创建返工 run=${updated.activeRunId ?? "-"}（第 ${updated.reworkCount}/${updated.maxReworks} 轮，基线 ${baselineHash.slice(0, 10)}），指令已发给 ${updated.workerName}（${updated.paneId}）`,
  };
}
