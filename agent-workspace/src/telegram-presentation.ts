// Telegram progress and density preferences through public bridge contracts.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { registerTelegramActivityHandler, type TelegramActivityContext, type TelegramActivityEvent } from '@llblab/pi-telegram/activity';
import { registerTelegramSection, type TelegramSectionContext, type TelegramSectionCallbackContext } from '@llblab/pi-telegram/sections';
import { registerTelegramUpdateHandler } from '@llblab/pi-telegram/updates';
import type { TelegramDeliveryHandle } from '@llblab/pi-telegram/delivery';
import { registerTelegramCommand } from '@llblab/pi-telegram/commands';

export const densityLabels = { quiet: '简洁', thinking: '进度', tools: '操作', verbose: '详细' } as const;
export type Density = keyof typeof densityLabels;
export function isDensity(value: unknown): value is Density {
  return typeof value === 'string' && Object.hasOwn(densityLabels, value);
}

export function densityMenu(mode: Density, callbackData: TelegramSectionContext['callbackData'], changed = false) {
  const button = (value: Density) => ({ text: `${mode === value ? '✓ ' : ''}${densityLabels[value]}`, callback_data: callbackData('density', value) });
  return {
    text: `<b>🎚 信息密度</b>\n${changed ? '已切换为' : '当前：'}<b>${densityLabels[mode]}</b>\n\n<b>简洁</b>  只看状态和结果\n<b>进度</b>  了解当前处理阶段\n<b>操作</b>  查看最近 3 条操作摘要\n<b>详细</b>  查看最近 6 条操作摘要\n\n所有模式均显示耗时。点击下方按钮即可切换。`,
    parseMode: 'html' as const,
    replyMarkup: { inline_keyboard: [[button('quiet'), button('thinking')], [button('tools'), button('verbose')]] },
  };
}

export function registerDensityCommand(path: string): () => void {
  const preferences = densityPreferences(path);
  return registerTelegramCommand({ name: 'density', emoji: '🎚', description: '信息密度：简洁、进度、操作、详细', showInMenu: true, order: 1,
    async handler(ctx) {
      const input = ctx.args.trim();
      const mode = isDensity(input) ? input : (Object.keys(densityLabels) as Density[]).find(key => densityLabels[key] === input);
      if (mode) {
        preferences.set(mode);
        await ctx.reply(`✓ 已切换为「${densityLabels[mode]}」，立即生效。`);
      } else {
        await ctx.reply(`🎚 信息密度 · 当前「${densityLabels[preferences.get()]}」\n\n/density 简洁 — 只看状态和结果\n/density 进度 — 显示当前阶段\n/density 操作 — 最近 3 条操作摘要\n/density 详细 — 最近 6 条操作摘要\n\n也可在 /settings → 🎚 信息密度 中点击切换。`);
      }
    },
  });
}

export function densityPreferences(path: string) {
  return {
    get(): Density {
      try { const value = JSON.parse(readFileSync(path, 'utf8')).density; return isDensity(value) ? value : 'thinking'; }
      catch { return 'thinking'; }
    },
    set(density: Density) {
      mkdirSync(dirname(path), { recursive: true });
      const temp = `${path}.${process.pid}.tmp`;
      writeFileSync(temp, JSON.stringify({ density }, null, 2) + '\n', { mode: 0o600 });
      renameSync(temp, path);
    },
  };
}

type Run = {
  // `id` is the bridge activity id; all events of one user turn share it, including
  // provider retries and post-run continuations.
  id: string;
  // `turnKey` identifies the triggering user message. A new activity id (even for a
  // re-dispatched message) starts a new run; the same id + same key is a continuation.
  // Undefined when the bridge exposes no reply-to message: such a start can never be
  // proven to be a continuation, so it must not inherit an earlier timer.
  turnKey: string | undefined;
  ctx: TelegramActivityContext;
  // Live timer origin: always the moment this turn actually started processing.
  start: number;
  // When the triggering message was first observed, used only for the final note.
  queuedAt?: number;
  phase: string; tools: Set<string>; failures: number; lines: string[];
  handle?: TelegramDeliveryHandle; blocked: boolean; retryAt?: number; retryDelay?: number; ended: boolean;
  models: Set<string>; input: number; output: number; cacheRead: number; cacheWrite: number; cost: number; costComplete: boolean; usageCount: number; usageSkipped: number;
};

type ModelUsage = { role: 'assistant'; model: string; usage: { input: number; output: number; cacheRead: number; cacheWrite: number; cost?: { total: number } } };
let activeUsageRecorder: ((message: unknown) => void) | undefined;
export function recordTelegramModelUsage(message: unknown): void { activeUsageRecorder?.(message); }

// Only tool names/statuses are projected: never reasoning, arguments, or raw results.
function toolLabel(name: string): string {
  const known: Record<string, string> = { memory_search: '查询长期记忆', session_search: '检索历史会话', knowledge_search: '检索知识库', read: '读取文件', bash: '执行命令', edit: '修改文件', write: '写入文件' };
  return known[name] ?? '调用工具';
}

export function createPresentation(options: {
  density: () => Density;
  now?: () => number;
  onError?: (message: string) => void;
}) {
  const now = options.now ?? Date.now;
  const received = new Map<string, number>();
  let run: Run | undefined;
  let active = true;
  let tail = Promise.resolve();
  let pendingTick = false;
  const report = () => options.onError?.('Telegram 状态消息更新失败；请查看桥接连接状态。');
  const key = (chat: number, thread: number | undefined, message: number) => `${chat}:${thread ?? 0}:${message}`;
  const current = (r: Run) => active && run === r;
  const seconds = (ms: number) => `${(Math.max(0, ms) / 1000).toFixed(1)} 秒`;
  const compactTokens = (count: number) => count >= 1000 ? `${(count / 1000).toFixed(1)}k` : count.toLocaleString();
  const compactCost = (cost: number) => cost > 0 && cost < 0.001 ? '<$0.001' : `$${cost.toFixed(3)}`;
  const queue = (action: () => Promise<void>) => { tail = tail.then(action).catch(report); };
  // A turn's identity is the triggering message when the bridge exposes one. Without
  // it, a reused activity id is indistinguishable from a re-dispatched turn, so we
  // fail towards a fresh timer instead of inheriting the previous elapsed time.
  const turnKeyOf = (event: TelegramActivityEvent): string | undefined => {
    if (!event.target || event.replyToMessageId === undefined) return undefined;
    return key(event.target.chatId, event.target.threadId, event.replyToMessageId);
  };
  const frame = (r: Run) => {
    const mode = options.density();
    const phase = mode === 'quiet' ? '正在处理' : r.phase;
    const lines = mode === 'verbose' ? r.lines.slice(-6) : mode === 'tools' ? r.lines.slice(-3) : [];
    return { text: `${phase} · 已用时 ${seconds(now() - r.start)}${lines.length ? '\n' + lines.join('\n') : ''}`, parseMode: 'plain' as const };
  };
  async function publish(r: Run) {
    if (!current(r) || r.blocked || r.ended || now() < (r.retryAt ?? 0)) return;
    const result = r.handle ? await r.ctx.edit(r.handle, frame(r)) : await r.ctx.send(frame(r));
    if (!active) return;
    if (result.ok) {
      r.handle = result.value;
      r.retryAt = r.retryDelay = 0;
      return;
    }
    // 仅对已知单条消息更新最新进度。桥接编辑失败时也会在 partial 中返回原消息。
    if (r.handle?.messageIds.length === 1 &&
        (!result.partial || (result.partial.messageIds.length === 1 && result.partial.messageIds[0] === r.handle.messageIds[0])) &&
        (result.reason === 'transport-failed' || result.reason === 'commit-unknown' || result.reason === 'runtime-unavailable')) {
      r.retryDelay = Math.min((r.retryDelay || 3000) * 2, 60000);
      r.retryAt = now() + r.retryDelay;
    } else r.blocked = true;
    options.onError?.(`Telegram 状态消息更新失败（${result.reason}），${r.blocked ? '停止本轮刷新' : '稍后更新原消息'}。`);
  }
  // Ends one run exactly once. `force` also publishes while the module is stopping
  // (session shutdown / reload), so an interrupted turn leaves a receipt instead of
  // only a frozen status message.
  function finish(r: Run, at: number, terminal: 'done' | 'interrupted', force = false) {
    if (r.ended) return;
    r.ended = true;
    if (run === r) run = undefined;
    const processing = seconds(at - r.start);
    const queueMs = r.queuedAt === undefined ? 0 : Math.max(0, r.start - r.queuedAt);
    const queueNote = queueMs >= 1000 ? ` · 排队 ${seconds(queueMs)}` : '';
    const detail = options.density() === 'tools' || options.density() === 'verbose' ? r.lines.join('\n') : '';
    const lines = [terminal === 'done' ? `⏱ 处理 ${processing}${queueNote}` : `⏹ 本轮中止 · 已处理 ${processing}${queueNote}`];
    if (r.usageCount) {
      const missing = r.usageSkipped ? `，另有 ${r.usageSkipped} 次调用未报告用量` : '';
      // 简洁模式保留一行合计；其余模式分开显示非缓存输入、缓存读取、缓存写入与输出，
      // 便于直接看出提示缓存是否在起作用（缓存读多、非缓存输入少为预期方向）。
      if (options.density() === 'quiet') {
        lines.push(`${[...r.models].join('、')} · 本轮累计 ${compactTokens(r.input + r.output + r.cacheRead + r.cacheWrite)} tokens（${r.usageCount} 次调用，含缓存${missing}）`);
      } else {
        lines.push(`${[...r.models].join('、')} · 输入 ${compactTokens(r.input)} · 缓存读 ${compactTokens(r.cacheRead)} · 缓存写 ${compactTokens(r.cacheWrite)} · 输出 ${compactTokens(r.output)}（${r.usageCount} 次调用${missing}）`);
      }
    } else lines.push(r.usageSkipped ? `模型与用量暂无数据（${r.usageSkipped} 次调用未报告用量）` : '模型与用量暂无数据');
    // 费用与 token 完整性分别统计；仅全部调用都有基准估价时显示整轮费用。
    if (r.costComplete && r.cost > 0) lines.push(`本轮约 ${compactCost(r.cost)}`);
    if (r.failures) lines.push(`⚠️ 工具失败 ${r.failures} 次`);
    const text = `${lines.join('\n')}${detail ? '\n' + detail : ''}`;
    const ctx = r.ctx;
    queue(async () => {
      if (!active && !force) return;
      const result = await ctx.send({ text, parseMode: 'plain' });
      if (!active && !force) return;
      if (!result.ok) { report(); if (r.handle) await ctx.edit(r.handle, { text, parseMode: 'plain' }); }
      else if (r.handle) await ctx.delete(r.handle);
    });
  }
  return {
    observe(update: unknown) {
      if (!active || !update || typeof update !== 'object') return;
      const message = (update as { message?: { chat?: { id?: number }; message_thread_id?: number; message_id?: number } }).message;
      if (typeof message?.chat?.id !== 'number' || typeof message.message_id !== 'number') return;
      const id = key(message.chat.id, message.message_thread_id, message.message_id);
      if (!received.has(id)) received.set(id, now());
      while (received.size > 256) received.delete(received.keys().next().value!);
    },
    accept(event: TelegramActivityEvent, ctx: TelegramActivityContext) {
      if (!active || event.source !== 'telegram' || !event.target) return;
      const turnKey = turnKeyOf(event);
      if (event.type === 'agent-start') {
        // Same activity id AND same triggering message: a provider retry or a
        // post-run continuation. Keep the original timer instead of restarting it.
        if (run && !run.ended && turnKey !== undefined && run.id === event.activityId && run.turnKey === turnKey) { run.ctx = ctx; return; }
        // Anything else (new activity id, or a stale activity id reused for a
        // different or unidentifiable turn) is a genuinely new turn. End the previous
        // one first so nothing keeps accumulating across an abort or a re-dispatch.
        if (run && !run.ended) finish(run, event.timestamp, 'interrupted');
        const arrival = turnKey === undefined ? undefined : received.get(turnKey);
        if (turnKey !== undefined) received.delete(turnKey);
        run = { id: event.activityId, turnKey, ctx, start: event.timestamp, ...(arrival === undefined ? {} : { queuedAt: arrival }), phase: '正在处理', tools: new Set(), failures: 0, lines: [], blocked: false, ended: false, models: new Set(), input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, costComplete: true, usageCount: 0, usageSkipped: 0 };
        const r = run;
        queue(() => publish(r));
        return;
      }
      const r = run;
      if (!r || r.ended || r.id !== event.activityId || r.turnKey !== turnKey) return;
      r.ctx = ctx;
      if (event.type === 'tool-start') {
        r.tools.add(event.toolCallId);
        r.phase = toolLabel(event.toolName);
      } else if (event.type === 'tool-end') {
        r.tools.add(event.toolCallId);
        if (event.isError) r.failures++;
        r.lines.push(`${toolLabel(event.toolName)} · ${event.isError ? '失败' : '已返回'}`);
        r.lines = r.lines.slice(-6);
        r.phase = '正在处理';
      } else if (event.type === 'assistant-text-delta') r.phase = '正在生成回复';
      else if (event.type === 'compaction-start') r.phase = '正在整理上下文';
      else if (event.type === 'compaction-end' || event.type === 'ui-prompt-end') r.phase = '正在处理';
      else if (event.type === 'ui-prompt-start') r.phase = '等待你的输入';
      else if (event.type === 'agent-settled') finish(r, event.timestamp, 'done');
    },
    tick() {
      if (!active || pendingTick || !run || run.ended) return;
      pendingTick = true;
      const r = run;
      queue(async () => { try { await publish(r); } finally { pendingTick = false; } });
    },
    recordUsage(message: unknown) {
      const r = run;
      if (!active || !r || r.ended || !message || typeof message !== 'object') return;
      const m = message as Partial<ModelUsage>;
      if (m.role !== 'assistant' || typeof m.model !== 'string') return;
      r.models.add(m.model);
      const u = m.usage;
      // 先检查每次响应的基准价格，避免缺 token 时提前返回造成整轮费用少算。
      // 沿用 Pi 报告的估价，不在这里调整高峰费率或推算实际账单。
      const cost = u?.cost?.total;
      if (typeof cost === 'number' && Number.isFinite(cost) && cost >= 0) r.cost += cost;
      else r.costComplete = false;
      // 缺字段的用量不按 0 计入合计，只计次并在回执中说明（缺失标未知，不伪造数值）。
      if (!u || ![u.input, u.output, u.cacheRead, u.cacheWrite].every(v => typeof v === 'number' && Number.isFinite(v) && v >= 0)) { r.usageSkipped++; return; }
      r.input += u.input; r.output += u.output; r.cacheRead += u.cacheRead; r.cacheWrite += u.cacheWrite; r.usageCount++;
    },
    stop() {
      const r = run;
      active = false;
      run = undefined;
      received.clear();
      if (r) finish(r, now(), 'interrupted', true);
    },
    idle: () => tail,
  };
}

export function registerPresentation(path: string, onError: (message: string) => void): () => Promise<void> {
  const preferences = densityPreferences(path);
  const presentation = createPresentation({ density: preferences.get, onError });
  activeUsageRecorder = presentation.recordUsage;
  const render = (ctx: TelegramSectionContext) => densityMenu(preferences.get(), ctx.callbackData);
  const callback = async (ctx: TelegramSectionCallbackContext): Promise<'handled' | 'pass'> => {
    if (ctx.action !== 'density' || !isDensity(ctx.payload)) return 'pass';
    preferences.set(ctx.payload);
    await ctx.answerCallback(`已切换为${densityLabels[ctx.payload]}`);
    await ctx.edit(densityMenu(preferences.get(), ctx.callbackData, true));
    return 'handled';
  };
  const disposers: Array<() => void> = [];
  try {
    disposers.push(registerTelegramSection({ id: 'work-pi.presentation', label: '🎚 信息密度', render, handleCallback: callback,
      settings: { label: '🎚 信息密度', getLabel: () => `🎚 信息密度 · ${densityLabels[preferences.get()]}`, open: render, handleCallback: callback } }));
    disposers.push(registerTelegramActivityHandler({ id: 'work-pi.presentation', handle: presentation.accept }));
    disposers.push(registerTelegramUpdateHandler(update => { presentation.observe(update); return 'pass'; }));
  } catch {
    if (activeUsageRecorder === presentation.recordUsage) activeUsageRecorder = undefined;
    presentation.stop();
    for (const dispose of disposers) dispose();
    onError('Telegram 信息密度未启用：桥接尚未初始化，请连接后重载。');
    return async () => {};
  }
  const timer = setInterval(() => presentation.tick(), 3000);
  timer.unref();
  // The returned disposer is async: stopping queues the "本轮中止" receipt, and
  // callers must await it so a session shutdown can still flush that message.
  return async () => { clearInterval(timer); if (activeUsageRecorder === presentation.recordUsage) activeUsageRecorder = undefined; presentation.stop(); for (const dispose of disposers) dispose(); await presentation.idle(); };
}
