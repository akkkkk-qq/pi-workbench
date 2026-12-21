import type { HerdrAgent } from "./herdr.ts";
import type { WorkEvent, WorkTask } from "./store.ts";
import type { DeliveryGoal } from './delivery-protocol.ts';

export function formatGoalHistory(goals: DeliveryGoal[]): string {
  const labels:Record<string,string>={planning:'已登记',running:'执行中',executed:'待验收',verifying:'验收中',
    rework:'待返工',blocked:'受阻',accepted:'已验收，待投递',delivered:'已投递',needs_reconciliation:'待核对',
    cancelling:'停止待证实',cancelled:'已取消',abandoned:'已人工结束'};
  return ['后台目标：',...(goals.length?goals.map(g=>
    `· ${g.title}｜${g.reviewState==='unknown'?'验收证据待核对':g.status==='rework'&&!g.reworkCount?'待恢复执行':labels[g.status] ?? g.status}\n  /goalstatus ${g.id}`):['· 无'])].join('\n');
}

export function formatTasks(tasks: WorkTask[]): string {
  if (tasks.length === 0) return "还没有工作记录。";
  return ["最近工作：", ...tasks.map((task) => {
    const target = task.target ? ` · ${task.target}` : "";
    return `#${task.id} [${displayStatus(task)}] ${clip(task.title, 100)}${target}`;
  })].join("\n");
}

export function formatTaskDetail(task: WorkTask, events: WorkEvent[]): string {
  const lines = [
    `任务 #${task.id} [${displayStatus(task)}]`,
    `Agent：${task.target ?? "未指定"}${task.paneId ? ` (${task.paneId})` : ""}`,
    `内容：${task.title}`,
  ];
  if (task.error) lines.push(`错误：${task.error}`);
  if (task.result) lines.push(`\n最近输出：\n${clip(task.result, 2600)}`);
  if (events.length) lines.push(`\n事件：\n${events.map((event) => `${event.createdAt} · ${event.type}`).join("\n")}`);
  return lines.join("\n");
}

export function displayStatus(task: WorkTask): string {
  if (task.status === "succeeded") return "等待已返回，未验收";
  return task.status === "running" && task.agentState ? task.agentState : task.status;
}

function clip(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max)}…`;
}

export function formatAgents(agents: HerdrAgent[]): string {
  if (agents.length === 0) return "Herdr 当前没有识别到 Agent。";
  return ["Herdr Agents：", ...agents.map((agent) => {
    const name = agent.name ?? agent.paneId ?? "unnamed";
    const pane = agent.paneId && agent.paneId !== name ? ` (${agent.paneId})` : "";
    const kind = agent.kind ? ` · ${agent.kind}` : "";
    return `${name}${pane} [${agent.state ?? "unknown"}]${kind}`;
  })].join("\n");
}
