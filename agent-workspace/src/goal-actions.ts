/**
 * Workbench goal actions: "开始执行" and "查看结果" buttons for delivery goals.
 *
 * The module is deliberately free of bridge imports: buttons are pure functions of a
 * `StatusView`, and the callback adapter depends only on narrow ports, so every state check can
 * be exercised without Telegram. The bridge wiring (section, token, delivery) lives in
 * `telegram-goal-actions.ts`.
 *
 * Safety rules encoded here:
 * - A click re-reads the goal. "开始执行" is only performed while the goal is still
 *   `planning` with no run and no schedule; anything else is refused with a reason. The
 *   orchestrator's SQLite execution lease backs this up, so a racing second start cannot run
 *   twice even across processes.
 * - "查看结果" is read-only: it never starts a run and never re-sends artifacts.
 * - Delivery is only reported as 已送达 with a real message id; a delivered status without a
 *   receipt is explicitly reported as unproven.
 */
import { basename } from 'node:path';
import { formatUserTime, MAX_PER_SECTION, stageLabel, type GoalView, type StatusView } from './status.ts';

export type GoalActionKind = 'start' | 'view';

export interface GoalAction {
  kind: GoalActionKind;
  goalId: string;
  /** Fully precomputed callback payload: `<goal8>` or `<goal8>:<run8|->`. */
  payload: string;
  label: string;
}

export interface InlineKeyboardButton {
  text: string;
  callback_data: string;
}

export interface InlineKeyboard {
  inline_keyboard: InlineKeyboardButton[][];
}

export interface GoalActionView {
  text: string;
  parseMode?: 'plain' | 'html' | 'markdown';
  replyMarkup?: InlineKeyboard;
}

export interface GoalActionRun {
  id: string;
  status?: string;
  agent?: string;
}

/** Structurally satisfied by the protocol's StoredRunEvidence. */
export interface GoalEvidenceView {
  artifacts?: Array<{ path: string; size: number; sha256: string }>;
  checks?: Array<{ name?: string; passed?: boolean }>;
  summary?: string;
  error?: string;
}

export interface StatusViewGoalSelection {
  buttons: GoalAction[];
  truncated: boolean;
}

export const MAX_ACTION_BUTTONS = MAX_PER_SECTION * 4;
/** The bridge enforces 64 bytes; keep headroom like the delete-approval cards do. */
const CALLBACK_DATA_SAFETY_BYTES = 60;
const START_ACTION = 'start';
const VIEW_ACTION = 'view';
const GOAL_REF = /^[0-9a-fA-F-]{8,36}$/;
const RUN_REF = /^[0-9a-fA-F-]{1,36}$/;

const id8 = (id: string) => id.slice(0, 8);
const clip = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, max)}…`);
const firstLine = (text: string | undefined) => (text ?? '').split('\n').map(line => line.trim()).find(line => line.length > 0) ?? '';
const describeError = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Why a goal must not be manually started right now, or undefined when it may.
 * Shared by the button builder and the click handler so both agree by construction.
 */
export function manualStartBlock(goal: GoalView): string | undefined {
  if (goal.activeRunId) return '目标已有运行记录，不能重复开始';
  if (goal.status !== 'planning') return `目标当前状态为「${stageLabel(goal.status)}」，不能开始`;
  if (goal.scheduleState) return `该目标关联定时安排（${goal.scheduleState}），由安排负责触发；如需立即执行请人工核查`;
  return undefined;
}

/** Payload is the 8-char goal prefix; view adds the run prefix it was rendered from. */
export function goalActionPayload(goal: GoalView, kind: GoalActionKind): string {
  return kind === 'start' ? id8(goal.id) : `${id8(goal.id)}:${goal.activeRunId ? id8(goal.activeRunId) : '-'}`;
}

export function parseGoalAction(action: string, payload: string):
  { kind: GoalActionKind; goalRef: string; runRef?: string } | undefined {
  if (action === START_ACTION) {
    return GOAL_REF.test(payload) ? { kind: 'start', goalRef: payload } : undefined;
  }
  if (action === VIEW_ACTION) {
    const [goalRef, runRef = '-'] = payload.split(':');
    if (!GOAL_REF.test(goalRef) || (runRef !== '-' && !RUN_REF.test(runRef))) return undefined;
    return { kind: 'view', goalRef, runRef };
  }
  return undefined;
}

function actionFor(kind: GoalActionKind, goal: GoalView): GoalAction {
  return { kind, goalId: goal.id, payload: goalActionPayload(goal, kind),
    label: `${kind === 'start' ? '🚀 开始执行' : '📄 查看结果'} ${id8(goal.id)}` };
}

/**
 * Buttons for one overview: starts for goals that may be started, then result views in message
 * order (todo → active → attention → done).
 *
 * Only the rows the message actually shows get a button: an invisible goal behind "…还有 N 个"
 * must not consume a slot, and every shown row should keep its action. The cap equals the
 * displayed ceiling (MAX_PER_SECTION rows × 4 sections), so in practice nothing is truncated;
 * the mechanism stays for a caller that passes a smaller budget.
 */
export function goalActionButtons(view: StatusView, max = MAX_ACTION_BUTTONS): StatusViewGoalSelection {
  const candidates: GoalAction[] = [];
  const seen = new Set<string>();
  const push = (kind: GoalActionKind, goal: GoalView): void => {
    if (seen.has(goal.id)) return;
    seen.add(goal.id);
    candidates.push(actionFor(kind, goal));
  };
  const shown = <T>(rows: T[]): T[] => rows.slice(0, MAX_PER_SECTION);
  for (const goal of shown(view.todo)) if (!manualStartBlock(goal)) push('start', goal);
  const attentionGoals = shown(view.attention)
    .map(item => view.goals.find(goal => goal.id === item.goalId))
    .filter((goal): goal is GoalView => Boolean(goal));
  for (const goal of [...shown(view.active), ...attentionGoals, ...shown(view.done)]) {
    if (goal.hasEvidence) push('view', goal);
  }
  const buttons = candidates.slice(0, Math.max(0, max));
  return { buttons, truncated: candidates.length > buttons.length };
}

/** Buttons offered for one goal in its detail view. */
export function goalDetailButtons(goal: GoalView): GoalAction[] {
  const buttons: GoalAction[] = [];
  if (!manualStartBlock(goal)) buttons.push(actionFor('start', goal));
  if (goal.hasEvidence) buttons.push(actionFor('view', goal));
  return buttons;
}

export function goalActionKeyboard(buttons: GoalAction[], callbackData: (action: string, payload: string) => string): InlineKeyboard | undefined {
  const rows: InlineKeyboardButton[][] = [];
  const encoder = new TextEncoder();
  for (const button of buttons) {
    const data = callbackData(button.kind, button.payload);
    if (encoder.encode(data).byteLength > CALLBACK_DATA_SAFETY_BYTES) continue;
    const last = rows.at(-1);
    const item = { text: button.label, callback_data: data };
    if (last && last.length < 2) last.push(item);
    else rows.push([item]);
  }
  return rows.length ? { inline_keyboard: rows } : undefined;
}

/** Wait helper that never keeps the process (or a test) alive on its own. */
function delay(ms: number): Promise<void> {
  return new Promise(resolve => { const timer = setTimeout(resolve, ms); timer.unref?.(); });
}

export interface GoalActionProtocolPort {
  getGoal(goalId: string): GoalView;
  getActiveRun(goalId: string): GoalActionRun | undefined;
  getActiveRunEvidence(goalId: string): GoalEvidenceView;
  scheduleForGoal(goalId: string): { state: string } | undefined;
}

export interface GoalOverviewSnapshot {
  text: string;
  view: StatusView;
}

export interface GoalActionCallbackContext {
  action: string;
  payload: string;
  chatId: number;
  messageId?: number;
  answerCallback(text?: string): Promise<void>;
  edit(view: GoalActionView): Promise<void>;
  open(view: GoalActionView): Promise<void>;
}

export interface GoalActionTelegramDeps {
  protocol: GoalActionProtocolPort;
  /** Resolves an 8-char prefix to the full goal id; throws when unknown or ambiguous. */
  resolveGoalId(raw: string): string;
  /** The orchestrator's own execution entry point; rejects when the lease is held. */
  startExecution(goalId: string, workspace: string): Promise<unknown>;
  /** Same default as `/startgoal <目标 ID>`: <goal-workspace-root>/<goal id>. */
  defaultWorkspace(goalId: string): string;
  /** Fresh state for refreshing the overview after an action. */
  overview(): Promise<GoalOverviewSnapshot>;
  /** Builds `section:<token>:<action>:<payload>`; routing is handled by the bridge section. */
  callbackData(action: string, payload: string): string;
  settleMs?: number;
  maxButtons?: number;
  onLog?: (message: string, error?: unknown) => void;
}

export type GoalStartOutcome =
  | { kind: 'started'; workspace: string }
  | { kind: 'adopted' }
  | { kind: 'failed'; message: string }
  | { kind: 'already-starting' };

export interface GoalActionTelegram {
  /** Section callback entry point. Returns "pass" for actions this module does not own. */
  handleCallback(context: GoalActionCallbackContext): Promise<'handled' | 'pass'>;
  /** Waits for executions this module started, so teardown never closes state under them. */
  stop(): Promise<void>;
  inFlight(): number;
}

/** Build the overview message view (text + buttons); undefined when there is nothing to add. */
export function goalOverviewView(text: string, view: StatusView, callbackData: (action: string, payload: string) => string, maxButtons = MAX_ACTION_BUTTONS): GoalActionView | undefined {
  const { buttons, truncated } = goalActionButtons(view, maxButtons);
  const keyboard = goalActionKeyboard(buttons, callbackData);
  if (!keyboard) return undefined;
  const note = truncated ? `\n（按钮仅列前 ${buttons.length} 项；其余目标可用 /goalstatus <目标ID前8位> 查看）` : '';
  return { text: `${text}${note}`, parseMode: 'plain', replyMarkup: keyboard };
}

function humanBytes(size: number): string {
  if (!Number.isFinite(size) || size < 0) return '大小未知';
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

/** "已送达" requires a real receipt; everything else says exactly which stage it reached. */
function deliveryLine(goal: GoalView): string {
  const delivery = goal.delivery;
  if (goal.status === 'delivered') {
    if (delivery?.messageId) {
      const channel = delivery.channel ? ` · ${delivery.channel}` : '';
      const at = delivery.deliveredAt ? ` · ${formatUserTime(delivery.deliveredAt)}` : '';
      return `已送达 ✅${channel} · msgId ${delivery.messageId}${at}`;
    }
    return '状态记录为已送达，但缺少真实投递回执 —— 按未证实处理，请核查';
  }
  if (goal.status === 'accepted') return '未送达 ⏳（验收通过，尚无投递回执；确需重试时用 /delivergoal）';
  return '尚未进入投递（需要先通过主 Agent 验收）';
}

export function formatGoalResult(
  goal: GoalView,
  run: GoalActionRun | undefined,
  evidence: GoalEvidenceView | undefined,
  options: { runRef?: string } = {},
): string {
  const lines = [`📄 目标结果 · ${goal.title}`, `ID：${goal.id}`, `状态：${stageLabel(goal.status)}`];
  lines.push(run ? `运行：${id8(run.id)}${run.status ? ` · ${run.status}` : ''}${run.agent ? ` · ${run.agent}` : ''}` : '运行：尚未开始');
  if (options.runRef && options.runRef !== '-' && run && id8(run.id) !== options.runRef) {
    lines.push(`注：该按钮生成于运行 ${options.runRef}；以下为当前运行 ${id8(run.id)} 的状态。`);
  }
  if (evidence) {
    const artifacts = evidence.artifacts ?? [];
    lines.push('', artifacts.length ? `产物（${artifacts.length}）：` : '产物：记录为空');
    for (const artifact of artifacts.slice(0, 5)) {
      lines.push(`· ${basename(artifact.path)} · ${humanBytes(artifact.size)} · sha256 ${artifact.sha256.slice(0, 12)}…`);
    }
    if (artifacts.length > 5) lines.push(`· …还有 ${artifacts.length - 5} 个产物`);
    const checks = evidence.checks ?? [];
    if (checks.length) {
      const failed = checks.filter(check => check.passed === false).map(check => check.name?.trim() || '未命名检查');
      const failedNote = failed.length ? `；未通过：${failed.slice(0, 3).join('、')}${failed.length > 3 ? '…' : ''}` : '';
      lines.push(`检查：${checks.length - failed.length}/${checks.length} 通过${failedNote}`);
    }
    if (evidence.error && String(evidence.error).trim()) lines.push(`执行方报告：${clip(firstLine(String(evidence.error)), 200)}`);
  } else {
    lines.push('', '产物：尚无已提交的产物证据');
  }
  const verification = goal.verification;
  if (verification?.passed === true) {
    lines.push(`验收：✅ 主 Agent 验收通过${verification.at ? ` · ${formatUserTime(verification.at)}` : ''}`);
    if (firstLine(verification.evidence)) lines.push(`· ${clip(firstLine(verification.evidence), 300)}`);
  } else if (verification?.passed === false) {
    lines.push(`验收：❌ 未通过${verification.at ? ` · ${formatUserTime(verification.at)}` : ''}`);
    if (firstLine(verification.evidence)) lines.push(`· ${clip(firstLine(verification.evidence), 300)}`);
  } else {
    lines.push('验收：尚无主 Agent 验收结论');
  }
  lines.push(`投递：${deliveryLine(goal)}`);
  return lines.join('\n');
}

export function createGoalActionTelegram(deps: GoalActionTelegramDeps): GoalActionTelegram {
  const settleMs = deps.settleMs ?? 500;
  const maxButtons = deps.maxButtons ?? MAX_ACTION_BUTTONS;
  const starting = new Map<string, Promise<GoalStartOutcome>>();
  const executions = new Set<Promise<unknown>>();

  const log = (message: string, error?: unknown): void => {
    try { deps.onLog?.(message, error); } catch { /* diagnostics never break an action */ }
  };
  const describe = describeError;

  const answer = async (context: GoalActionCallbackContext, text?: string): Promise<void> => {
    try { await context.answerCallback(text); } catch (error) { log('goal-actions: answering the callback failed', error); }
  };

  const overviewView = async (): Promise<GoalActionView> => {
    const snapshot = await deps.overview();
    const built = goalOverviewView(snapshot.text, snapshot.view, deps.callbackData, maxButtons);
    return built ?? { text: snapshot.text, parseMode: 'plain' };
  };

  /** Best-effort refresh; the message stays usable even when fresh state cannot be read. */
  const refresh = async (context: GoalActionCallbackContext): Promise<void> => {
    try { await context.edit(await overviewView()); }
    catch (error) { log('goal-actions: refreshing the overview failed', error); }
  };

  const notice = async (context: GoalActionCallbackContext, text: string): Promise<void> => {
    try { await context.open({ text, parseMode: 'plain' }); }
    catch (error) { log('goal-actions: sending the failure notice failed', error); }
  };

  const start = async (goalId: string): Promise<GoalStartOutcome> => {
    const previous = starting.get(goalId);
    if (previous) return { kind: 'already-starting' };
    const execution = (async (): Promise<GoalStartOutcome> => {
      const workspace = deps.defaultWorkspace(goalId);
      let earlyFailure: unknown;
      let run: Promise<unknown>;
      try { run = Promise.resolve(deps.startExecution(goalId, workspace)); }
      catch (error) { earlyFailure = error; run = Promise.resolve(); }
      const tracked = run.catch(error => {
        earlyFailure = error;
        log(`goal-actions: execution for ${goalId} failed`, error);
      });
      executions.add(tracked);
      void tracked.finally(() => executions.delete(tracked));
      // The orchestrator persists its run (and takes the execution lease) synchronously before
      // it starts waiting on workers; this settle window catches preflight/lease rejections
      // without waiting for the whole run.
      await delay(settleMs);
      let fresh: GoalView | undefined;
      let readError: unknown;
      try { fresh = deps.protocol.getGoal(goalId); } catch (error) { readError = error; }
      if (fresh && (fresh.status !== 'planning' || fresh.activeRunId)) {
        // Our call rejected but the goal moved anyway: another owner took it over (the
        // scheduler or a second process winning the lease); claiming our workspace would lie.
        return earlyFailure ? { kind: 'adopted' } : { kind: 'started', workspace };
      }
      const message = earlyFailure ? describe(earlyFailure)
        : readError ? `无法读取目标状态：${describe(readError)}`
          : '目标未进入执行状态，且没有收到明确错误；请用 /goalstatus 核查';
      return { kind: 'failed', message };
    })();
    starting.set(goalId, execution);
    try { return await execution; }
    finally { starting.delete(goalId); }
  };

  const startAction = async (context: GoalActionCallbackContext, goalRef: string): Promise<void> => {
    let goal: GoalView;
    try { goal = deps.protocol.getGoal(deps.resolveGoalId(goalRef)); }
    catch (error) { await answer(context, `无法定位目标：${describe(error)}`); await refresh(context); return; }
    const block = manualStartBlock(goal);
    if (block) { await answer(context, block); await refresh(context); return; }
    if (starting.has(goal.id)) { await answer(context, '该目标的启动已在处理中，请稍候'); return; }
    // Reserve synchronously, before the first await: a second click that arrives while the
    // first is still answering must see the in-flight start and never call the runner again.
    const pending = start(goal.id);
    await answer(context, '正在启动执行…');
    const outcome = await pending;
    if (outcome.kind === 'already-starting') return;
    await refresh(context);
    if (outcome.kind === 'failed') {
      // The refreshed overview is honest (still planning, button kept); the reason goes out
      // as its own message so a preflight failure is never silently swallowed.
      await notice(context, `⚠️ 目标 ${id8(goal.id)} 未能启动：${outcome.message}`);
    } else if (outcome.kind === 'started') {
      // The default workspace is an existing rule, but an execution can run for a long time:
      // say which directory it actually uses instead of leaving it ambiguous.
      await notice(context, `🚀 目标 ${id8(goal.id)} 已开始执行（项目目录：${outcome.workspace}）`);
    } else if (outcome.kind === 'adopted') {
      await notice(context, `目标 ${id8(goal.id)} 已由其他执行者启动，未重复执行。`);
    }
  };

  const viewAction = async (context: GoalActionCallbackContext, goalRef: string, runRef?: string): Promise<void> => {
    let goal: GoalView;
    try { goal = deps.protocol.getGoal(deps.resolveGoalId(goalRef)); }
    catch (error) { await answer(context, `无法定位目标：${describe(error)}`); await refresh(context); return; }
    let run: GoalActionRun | undefined;
    let evidence: GoalEvidenceView | undefined;
    try { run = deps.protocol.getActiveRun(goal.id); } catch { /* no run yet */ }
    try { evidence = deps.protocol.getActiveRunEvidence(goal.id); } catch { /* no submitted evidence yet */ }
    await answer(context);
    try {
      await context.edit({ text: formatGoalResult(goal, run, evidence, { runRef }), parseMode: 'plain' });
    } catch (error) {
      log('goal-actions: showing the result view failed', error);
    }
  };

  return {
    async handleCallback(context) {
      if (context.action === 'open') {
        // The section framework only answers "pass" callbacks; a handled click must dismiss
        // its own spinner (the Back row re-renders the overview).
        await answer(context);
        await refresh(context);
        return 'handled';
      }
      const parsed = parseGoalAction(context.action, context.payload);
      if (!parsed) return 'pass';
      try {
        if (parsed.kind === 'start') await startAction(context, parsed.goalRef);
        else await viewAction(context, parsed.goalRef, parsed.runRef);
      } catch (error) {
        log(`goal-actions: callback ${context.action} failed`, error);
        await answer(context, `操作失败：${describe(error)}`);
      }
      return 'handled';
    },
    async stop() {
      await Promise.allSettled([...executions]);
    },
    inFlight() { return executions.size; },
  };
}
