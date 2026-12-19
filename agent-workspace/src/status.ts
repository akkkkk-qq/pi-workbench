// Read-only workbench overview for Telegram. It answers one question: "what does this workbench
// owe me right now?" from the same durable state the orchestrator already uses.
//
// Two evidence levels stay apart: a delivery goal is only trusted after the main Agent's own
// check and immutable receipts, while a resident Herdr agent's answer has no such layer. Three
// facts are never collapsed either: a worker finishing, the main Agent accepting the artifacts
// and the artifact actually reaching Telegram are different stages, and every line says which one
// it reached.
// The view is a pure function of `StatusSources`; formatting never reads the database itself.
import { registerTelegramCommand } from '@llblab/pi-telegram/commands';

/** The user's wall clock. Every timestamp the user reads is rendered in this zone. */
export const USER_TIMEZONE = 'Asia/Shanghai';
/** Per-section cap so a long backlog still fits on a phone screen. */
export const MAX_PER_SECTION = 3;

export interface AgentView { name: string; state: string; paneId?: string }

export interface GoalVerification { passed?: boolean; evidence?: string; at?: string }
export interface GoalDelivery {
  channel?: string; messageId?: string; fileName?: string;
  fileSize?: number; sha256?: string; deliveredAt?: string;
}
export interface GoalView {
  id: string; title: string; status: string;
  activeRunId: string | null; reworkCount: number; maxReworks: number;
  deliveryFileName?: string | null;
  verification?: GoalVerification | null;
  delivery?: GoalDelivery | null;
  createdAt?: string; updatedAt?: string;
  /** Current run already submitted artifacts/acceptance evidence. */
  hasEvidence?: boolean;
  /** A schedule row owns this goal's trigger; manual start must stay out of it. */
  scheduleState?: string | null;
  reviewPolicy?: {strategy: 'main-pi-review'} | null;
  reviewState?: 'pending' | 'checking' | 'unknown';
  executionQueue?:{error:string|null};
}
export interface TaskView { id: number; title: string; status: string; target?: string | null; updatedAt?: string }
export interface ScheduleView { id: string; goalId: string; dueMs: number; state: string; timezone: string }
export interface EventView { goalId: string; runId: string | null; type: string; details: string; createdAt: string }

export interface StatusSources {
  agents: () => Promise<AgentView[]>;
  /** Every goal the store knows about; bucketing happens here, not in the caller. */
  goals: () => GoalView[];
  /** Ordinary (non-goal) delegations, newest first. */
  tasks: () => TaskView[];
  schedules: () => ScheduleView[];
  events: () => EventView[];
  goalTitle: (goalId: string) => string | undefined;
  requests?:()=>AttentionItem[];
  now?: () => number;
}

export interface AttentionItem {
  goalId: string; title: string;
  /** The protocol state that needs the human, when the row comes from a goal. */
  status?: string;
  /** Why a human is needed, in the protocol's own words where available. */
  reason: string;
}

export interface StatusView {
  at: number;
  agents: AgentView[];
  agentsError?: string;
  /** Every goal passed in, in source order. Buckets below are views over this list. */
  goals: GoalView[];
  /** Registered but never started. */
  todo: GoalView[];
  /** Running, executed or under main-Agent acceptance. */
  active: GoalView[];
  activeDelegations: TaskView[];
  /** States waiting on a human decision, with reason and applicable next step. */
  attention: AttentionItem[];
  /** Acceptance passed — and whether it actually arrived. Not "a worker exited". */
  done: GoalView[];
  recentDelegations: TaskView[];
  schedules: Array<{ id: string; goalId: string; title: string; dueMs: number; state: string; timezone: string }>;
  hidden: { cancelled: number; abandoned: number };
}

/** Buckets use the protocol's own vocabulary; no state is invented or merged. */
const TODO_STATUS = new Set(['planning']);
const ACTIVE_STATUS = new Set(['running', 'executed', 'verifying', 'rework']);
const ATTENTION_STATUS = new Set(['blocked', 'needs_reconciliation', 'cancelling']);
const DONE_STATUS = new Set(['accepted', 'delivered']);

export async function collectStatus(sources: StatusSources): Promise<StatusView> {
  const at = (sources.now ?? Date.now)();
  let agents: AgentView[] = [];
  let agentsError: string | undefined;
  try { agents = await sources.agents(); }
  catch (error) { agentsError = error instanceof Error ? error.message : String(error); }

  const goals = sources.goals();
  const tasks = sources.tasks();
  const events = sources.events();
  const title = (goalId: string) => sources.goalTitle(goalId) ?? goalId;

  const schedules = sources.schedules().filter(schedule => schedule.state !== 'cancelled')
    .map(schedule => ({ ...schedule, title: title(schedule.goalId) }));

  const attentionGoals = goals.filter(goal => ATTENTION_STATUS.has(goal.status));
  const attention: AttentionItem[] = attentionGoals.map(goal => ({
    goalId: goal.id, title: goal.title, status: goal.status, reason: goalReason(goal, events),
  }));
  attention.push(...(sources.requests?.()??[]));
  // 历史异常仅用于解释当前需处理的目标，不能把已解决或旧 run 的观察重新显示为待办。

  return {
    at, agents, ...(agentsError === undefined ? {} : { agentsError }),
    goals,
    todo: goals.filter(goal => TODO_STATUS.has(goal.status)),
    active: goals.filter(goal => ACTIVE_STATUS.has(goal.status)),
    activeDelegations: tasks.filter(task => task.status === 'running' || task.status === 'queued'),
    attention,
    // "最近完成" has to mean most recently finished, not most recently registered: a goal created
    // weeks ago but delivered today belongs at the top.
    done: goals.filter(goal => DONE_STATUS.has(goal.status)).sort((a, b) => doneAt(b) - doneAt(a)),
    recentDelegations: tasks.filter(task => task.status === 'succeeded' || task.status === 'failed'),
    schedules,
    hidden: {
      cancelled: goals.filter(goal => goal.status === 'cancelled').length,
      abandoned: goals.filter(goal => goal.status === 'abandoned').length,
    },
  };
}

/** When a finished goal actually finished, falling back to its last state change. */
function doneAt(goal: GoalView): number {
  return parseStamp(goal.delivery?.deliveredAt) ?? parseStamp(goal.verification?.at)
    ?? parseStamp(goal.updatedAt) ?? 0;
}

/** Protocol stage names, phrased so "finished" is never mistaken for "accepted". */
const STAGE: Record<string, string> = {
  planning: '待开始（未执行）',
  running: '执行中',
  executed: '执行完成 · 待主 Agent 验收',
  verifying: '主 Agent 验收中',
  rework: '返工中（验收未通过）',
  accepted: '验收通过 · 未送达',
  delivered: '已送达',
  blocked: '受阻（验收未通过且返工达上限）',
  needs_reconciliation: '待人工核对（收据不全或身份不明）',
  cancelling: '取消中（退出未证实）',
};
export function stageLabel(status: string): string { return STAGE[status] ?? status; }

function goalReason(goal: GoalView, events: EventView[]): string {
  const evidence = goal.verification?.evidence;
  if (typeof evidence === 'string' && evidence.trim()) return clip(firstLine(evidence), 70);
  const currentEvents = events.filter(event => !!event.runId && event.goalId === goal.id && event.runId === goal.activeRunId);
  const exact = currentEvents.find(event => event.type === goal.status);
  const fallback = exact ?? currentEvents.find(event => event.type === 'run_attention_required')
    ?? currentEvents[0];
  return fallback ? clip(humanReason(fallback.details), 70) : '无具体原因记录（需核查）';
}

/**
 * Event details are sometimes a JSON receipt. Show the human sentence inside it — a raw
 * `{"taskId":...,"runId":...}` dump tells the user nothing about why they are being asked.
 */
function humanReason(details: string): string {
  const text = firstLine(details);
  if (!text.startsWith('{')) return text;
  try {
    const parsed = JSON.parse(details) as Record<string, unknown>;
    for (const key of ['evidence', 'summary', 'error', 'detail', 'message']) {
      const value = parsed[key];
      if (typeof value === 'string' && value.trim()) return firstLine(value);
    }
  } catch { /* not valid JSON after all: fall through to the raw text */ }
  return text;
}

/** `YYYY-MM-DD HH:MM:SS` rows are SQLite UTC; ISO strings carry their own offset. */
function parseStamp(value?: string): number | undefined {
  if (!value) return undefined;
  const text = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value) ? `${value.replace(' ', 'T')}Z` : value;
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? ms : undefined;
}

export function formatUserTime(value: number | string | undefined): string {
  const ms = typeof value === 'number' ? value : parseStamp(value);
  if (ms === undefined) return '时间未知';
  try {
    return new Intl.DateTimeFormat('zh-CN', { timeZone: USER_TIMEZONE, month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(ms));
  } catch { return new Date(ms).toISOString().slice(5, 16).replace('T', ' '); }
}

function formatDue({ dueMs, timezone, state }: ScheduleView, now: number): string {
  // A malformed row must degrade the report, never throw out of it.
  if (!Number.isFinite(dueMs)) return '时间未知（需核查）';
  let stamp: string;
  try {
    stamp = new Intl.DateTimeFormat('zh-CN', { timeZone: timezone, month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(dueMs));
  } catch { stamp = new Date(dueMs).toISOString().slice(5, 16).replace('T', ' '); }
  return `${stamp} ${state === 'pending' && dueMs <= now ? '（已到期，等待触发）' : ''}`.trim();
}

const clip = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, max)}…`);
const firstLine = (text: string) => (text ?? '').split('\n').map(line => line.trim()).find(line => line.length > 0) ?? '';
/** Exactly eight characters, never with an ellipsis: the footer tells the user to type the prefix. */
const id8 = (id: string) => id.slice(0, 8);
const tag = (id: string) => `〔${id8(id)}〕`;
const clipTitle = (title: string) => clip(title, 28);

/** Ordinary delegations have no acceptance layer; the label has to say so. */
function delegationStage(status: string): string {
  switch (status) {
    case 'queued': return '排队中（未验收）';
    case 'running': return '执行中（未验收）';
    case 'succeeded': return '等待已返回 · 未验收';
    case 'failed': return '执行失败（非验收结论）';
    case 'cancelled': return '已取消';
    default: return status;
  }
}

/** A finished goal must say whether it was reviewed, and whether it actually arrived. */
function doneLine(goal: GoalView): string {
  const review = goal.verification?.passed === true ? '验收通过 ✅'
    : goal.verification?.passed === false ? '验收未通过 ❌' : '验收结论未知';
  if (goal.status === 'delivered') {
    const delivery = goal.delivery ?? {};
    const artifact = delivery.fileName ?? goal.deliveryFileName ?? '无产物';
    const size = typeof delivery.fileSize === 'number' ? ` ${delivery.fileSize}B` : '';
    const receipt = delivery.messageId ? `已送达 msgId ${delivery.messageId}` : '缺投递回执';
    return `· ${tag(goal.id)}${clipTitle(goal.title)} · ${review} · ${receipt} · ${artifact}${size} · ${formatUserTime(delivery.deliveredAt)}`;
  }
  return `· ${tag(goal.id)}${clipTitle(goal.title)} · ${review} · 未送达 ⏳ · ${goal.deliveryFileName ?? '无交付文件'}`;
}

export function formatStatus(view: StatusView): string {
  const lines = [`📊 任务总览 · ${formatUserTime(view.at)}`];

  const agents = view.agentsError
    ? `⛔ 读取失败：${view.agentsError}`
    : view.agents.length
      ? view.agents.slice(0, MAX_PER_SECTION).map(agent => {
        const pane = agent.paneId && agent.paneId !== agent.name ? `(${agent.paneId})` : '';
        return `${agent.name}[${agent.state}]${pane}`;
      }).join(' · ')
      : '无';
  lines.push(`🤖 常驻 agent（运行观察；任务验收看下方目标）：${agents}`);

  lines.push('', `⏳ 待开始 · ${view.todo.length}`);
  if (!view.todo.length) lines.push('· 无');
  else for (const goal of view.todo.slice(0, MAX_PER_SECTION)) {
    lines.push(`· ${tag(goal.id)}${clipTitle(goal.title)} · ${goal.executionQueue?(goal.executionQueue.error?'排队接续待核对':'排队中，等待执行容量'):`登记 ${formatUserTime(goal.createdAt)}`}`);
  }
  more(lines, view.todo.length, '个');

  const activeTotal = view.active.length + view.activeDelegations.length;
  lines.push('', `🔵 正在做 · ${activeTotal}`);
  if (!activeTotal) lines.push('· 无');
  else {
    for (const goal of view.active.slice(0, MAX_PER_SECTION)) {
      const run = goal.activeRunId ? ` · run ${id8(goal.activeRunId)}` : '';
      lines.push(`· ${tag(goal.id)}${clipTitle(goal.title)} · ${goal.reviewState === 'unknown' ? '主验收证据待核对' : goal.status === 'executed' ? '待主 Agent 验收' : goal.status === 'verifying' ? '主 Agent 验收中' : stageLabel(goal.status)}${run} · 返工 ${goal.reworkCount}/${goal.maxReworks}`);
    }
    for (const task of view.activeDelegations.slice(0, MAX_PER_SECTION)) {
      const target = task.target ? ` · ${task.target}` : '';
      lines.push(`· 委派#${task.id} ${clipTitle(task.title)} · ${delegationStage(task.status)}${target}`);
    }
    more(lines, activeTotal, '项');
  }

  lines.push('', `⚠️ 需处理 · ${view.attention.length}`);
  if (!view.attention.length) lines.push('· 无');
  else for (const item of view.attention.slice(0, MAX_PER_SECTION)) {
    const state = item.status ? `${stageLabel(item.status)}：` : '';
    lines.push(`· ${tag(item.goalId)}${clipTitle(item.title)} · ${state}${clip(item.reason, 50)}`);
  }
  more(lines, view.attention.length, '项');

  lines.push('', `✅ 最近完成 · ${view.done.length}`);
  if (!view.done.length) lines.push('· 无');
  else for (const goal of view.done.slice(0, MAX_PER_SECTION)) lines.push(doneLine(goal));
  more(lines, view.done.length, '个');

  if (view.recentDelegations.length) {
    lines.push('', `📨 最近委派（未验收）· ${view.recentDelegations.length}`);
    for (const task of view.recentDelegations.slice(0, MAX_PER_SECTION)) {
      lines.push(`· #${task.id} ${clipTitle(task.title)} · ${delegationStage(task.status)}`);
    }
    more(lines, view.recentDelegations.length, '条');
  }

  if (view.schedules.length) {
    lines.push('', `⏰ 定时 · ${view.schedules.length}`);
    for (const schedule of view.schedules.slice(0, MAX_PER_SECTION)) {
      lines.push(`· ${clipTitle(schedule.title)} · ${formatDue(schedule, view.at)}`);
    }
    more(lines, view.schedules.length, '条');
  }

  lines.push('', '详情：/goalstatus <目标ID前8位> · /task <任务ID> · /work');
  const hidden = view.hidden.cancelled + view.hidden.abandoned;
  if (hidden) lines.push(`（另有 ${hidden} 个已取消/已放弃目标，未列出）`);
  return lines.join('\n');
}

/** One overflow note per section, instead of a sub-line on every row. */
function more(lines: string[], total: number, unit: string): void {
  if (total > MAX_PER_SECTION) lines.push(`· …还有 ${total - MAX_PER_SECTION} ${unit}`);
}

export interface StatusCommandOptions {
  name: string;
  sources: () => StatusSources;
  onError?: (message: string) => void;
  /** 可选前置区块（例如极简派活任务概览），非空时置顶展示。 */
  prependText?: () => string | undefined;
  /**
   * Delivers the overview with action buttons. Returning false (or failing) falls back to a
   * plain `ctx.reply`; a delivery failure must never swallow the report itself.
   */
  interactive?: (ctx: { reply(text: string): Promise<unknown> }, view: StatusView, text: string) => Promise<boolean>;
}

export async function sendStatusOverview(
  ctx: { reply(text: string): Promise<unknown> },
  options: StatusCommandOptions,
): Promise<void> {
  let view: StatusView;
  let text: string;
  try {
    view = await collectStatus(options.sources());
    const prefix = options.prependText?.()?.trim();
    text = prefix ? `${prefix}\n\n${formatStatus(view)}` : formatStatus(view);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    options.onError?.(message);
    await ctx.reply(`📊 工作台任务总览 · 无法读取\n⛔ ${message}`);
    return;
  }
  if (options.interactive) {
    try {
      if (await options.interactive(ctx, view, text)) return;
    } catch (error) {
      options.onError?.(error instanceof Error ? error.message : String(error));
    }
  }
  await ctx.reply(text);
}

export function registerStatusCommand(options: StatusCommandOptions): () => void {
  return registerTelegramCommand({
    name: options.name, emoji: '📊', order: 3, showInMenu: true,
    description: '工作台任务总览与操作：待开始、正在做、需要我处理、最近完成',
    handler: async (ctx) => sendStatusOverview(ctx, options),
  });
}
