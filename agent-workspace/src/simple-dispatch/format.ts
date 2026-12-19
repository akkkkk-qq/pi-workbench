/**
 * 极简派活的 Relay 事件判定/渲染，以及任务列表与详情的人读格式化工具。
 */
import type { RelayEvent } from "../relay-inbox.ts";
import type { FreshArtifactsReport } from "../simple-dispatch-artifacts.ts";
import type {
  SimpleDispatchLease,
  SimpleDispatchRun,
  SimpleDispatchStore,
  SimpleDispatchTask,
} from "../simple-dispatch-store.ts";
import { formatUserTime } from "../status.ts";
import { clipText, parseFreshArtifacts, tailLines } from "./helpers.ts";
import { simpleTaskIdFromEvent, simpleTaskStageLabel } from "./types.ts";

/** 判断一条极简派活 Relay 事件是否仍然有效（任务已流转走就自动失效）。 */
export function isSimpleRelayEventValid(store: SimpleDispatchStore, event: RelayEvent): boolean {
  const parsed = simpleTaskIdFromEvent(event);
  if (!parsed) return false;
  const task = store.get(parsed.taskId);
  if (!task || String(task.round) !== event.runId) return false;
  return parsed.kind === "review" ? task.status === "waiting_review" : task.status === "blocked";
}

/** 生成唤醒主 Agent 的简短、清晰指令（附带当前 runId 与自动算出的新鲜产物哈希清单）。 */
export function renderSimpleRelayEvent(store: SimpleDispatchStore, event: RelayEvent): string {
  const parsed = simpleTaskIdFromEvent(event);
  if (!parsed) return "";
  const task = store.get(parsed.taskId);
  if (!task) return `[派活事件] 任务 ${parsed.taskId} 已不存在，无需处理。`;
  const activeRun = store.activeRun(task.id);
  if (parsed.kind === "blocked") {
    return [
      `[派活弹窗提醒] 任务 ${task.id}（run=${activeRun?.id ?? "-"} · ${task.title}）的 Worker ${task.workerName}（${task.paneId}）当前处于 blocked。`,
      `工作区：${task.cwd}`,
      task.blockedSnapshot ? `当前屏幕末尾：\n${task.blockedSnapshot}` : "",
      "请用 task_status 核对现场：如果是你在授权范围内可直接回答的常规提示，用 worker_tell 回复或按键；如果需要用户本人拍板或输入敏感信息，用 send_to_user 简短告知用户并结束本轮。",
    ].filter(Boolean).join("\n");
  }
  const fresh = parseFreshArtifacts(activeRun);
  const freshLines = fresh
    ? (fresh.artifacts.length > 0
      ? [
        `本轮自动检测的新鲜产物（相对基线，总 hash=${fresh.artifactsHash.slice(0, 10)}${fresh.headChanged ? "，Git HEAD 有新提交" : ""}）：`,
        ...fresh.artifacts.slice(0, 12).map((a) => `  - [${a.change}] ${a.relativePath}（${a.size}B，sha256=${a.sha256.slice(0, 10)}）`),
        ...(fresh.artifacts.length > 12 ? [`  …另有 ${fresh.artifacts.length - 12} 个文件`] : []),
      ]
      : ["本轮未检测到目录新增/修改文件（如为纯调研回答属正常，如要求产出文件请重点检查）。"])
    : [];
  return [
    `[派活待验收] 任务 ${task.id}（run=${activeRun?.id ?? "-"} · ${task.title}）的 Worker ${task.workerName}（${task.workerKind}，${task.paneId}）已停下（第 ${task.round} 轮，已返工 ${task.reworkCount}/${task.maxReworks}）。`,
    `工作区：${task.cwd}${task.branchName ? `（分支 ${task.branchName}）` : ""}`,
    `交付模式：${task.deliverMode}${task.deliverFile ? `（文件：${task.deliverFile}）` : ""}`,
    `原任务要求：${clipText(task.task, 800)}`,
    ...freshLines,
    "",
    "请执行主 Agent 实际验收（不要仅凭 Worker 停下或自述放行）：",
    `1. 调用 task_status(task_id="${task.id}", read_screen=true) 读取屏幕输出，并用读文件/命令实际核对改动或产物。`,
    `2. 验收通过 → 调用 task_finish(task_id="${task.id}", action="accept", summary="结论", checks="实际检查了什么"${task.deliverMode !== "text" ? ', artifact_path="产物绝对路径"' : ""})（提交前会自动复核新鲜产物哈希）。`,
    `3. 验收未通过 → 调用 task_finish(task_id="${task.id}", action="rework", feedback="具体问题与修改要求")（超上限则用 send_to_user 请用户决定）。`,
    `注：本次为后台唤醒回合，task_finish(accept) 会自动把结果发给用户；不要再重复刷屏。`,
  ].join("\n");
}

/** 格式化极简任务列表（供 /work、/workbench、task_status 复用）。 */
export function formatSimpleTasksList(tasks: SimpleDispatchTask[]): string {
  if (tasks.length === 0) return "暂无极简派活任务。";
  return tasks.map((t) => {
    const time = formatUserTime(t.updatedAt);
    const branch = t.branchName ? ` · ${t.branchName}` : "";
    const runTag = t.activeRunId ? ` · ${t.activeRunId}` : "";
    return `• ${t.id} [${simpleTaskStageLabel(t)}] ${t.title}\n  ${t.workerName} (${t.workerKind} · ${t.paneId}${runTag})${branch} · ${time}`;
  }).join("\n");
}

/** 格式化单任务详情（供 /task 与 task_status 共用，含 Run、基线/新鲜产物哈希与屏幕输出）。 */
export function formatSimpleTaskDetail(
  task: SimpleDispatchTask,
  liveState?: string,
  screen?: string,
  extra?: { activeRun?: SimpleDispatchRun; freshArtifacts?: FreshArtifactsReport; lease?: SimpleDispatchLease },
): string {
  const run = extra?.activeRun;
  const fresh = extra?.freshArtifacts ?? parseFreshArtifacts(run);
  const lines = [
    `任务：${task.title}（${task.id}${run ? ` / ${run.id} [${run.origin}]` : ""}）`,
    `状态：${simpleTaskStageLabel(task)}${liveState ? `（窗格实时：${liveState}）` : ""}`,
    `Worker：${task.workerName}（${task.workerKind} · ${task.paneId}）`,
    `目录：${task.cwd}${task.branchName ? ` · 分支 ${task.branchName}` : ""}`,
    `轮次：第 ${task.round} 轮 · 返工 ${task.reworkCount}/${task.maxReworks} · 交付 ${task.deliverMode}${task.deliverFile ? `(${task.deliverFile})` : ""}`,
  ];
  if (run?.baselineHash) {
    lines.push(`基线：${run.baselineHash.slice(0, 12)}${extra?.lease ? ` · 租约 ${extra.lease.ownerId}` : ""}`);
  }
  if (fresh) {
    if (fresh.artifacts.length > 0) {
      lines.push(
        `新鲜产物（${fresh.artifacts.length} 个，快照 ${fresh.artifactsHash.slice(0, 10)}${fresh.headChanged ? " · Git有新提交" : ""}）：`,
        ...fresh.artifacts.slice(0, 10).map((a) => `  - [${a.change}] ${a.relativePath}（${a.size}B · sha256=${a.sha256.slice(0, 10)}）`),
      );
    } else {
      lines.push(`新鲜产物：无文件改动（快照 ${fresh.artifactsHash.slice(0, 10)}）`);
    }
  }
  if (task.acceptanceSummary) lines.push(`验收结论：${task.acceptanceSummary}`);
  if (task.acceptanceChecks) lines.push(`验收依据：${task.acceptanceChecks}`);
  if (task.deliveryReceiptJson) lines.push(`送达回执：${task.deliveryReceiptJson}`);
  if (task.lastError) lines.push(`备注/错误：${task.lastError}`);
  if (screen?.trim()) {
    lines.push("", "--- 窗格近期输出 ---", tailLines(screen, 35));
  }
  return lines.join("\n");
}
