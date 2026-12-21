/**
 * 隔离验证入口：用真实的 RelayPoller、RelayInbox 与 GoalReviewRelay 驱动收尾事件。
 * 只经 `--no-extensions -e` 显式加载，不加载 Telegram 桥，因此不会连接真实 Bot。
 */
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { Type } from '@sinclair/typebox';
import { appendFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DeliveryProtocol } from '../src/delivery-protocol.ts';
import { GoalReviewRelay } from '../src/goal-review-relay.ts';
import { finishRelayEvent, RelayPoller } from '../src/relay.ts';
import { RelayInbox } from '../src/relay-inbox.ts';

export default function verifyCloseoutRecovery(pi: ExtensionAPI) {
  const root = process.env.WORK_PI_CLOSEOUT_ROOT;
  const goalId = process.env.WORK_PI_CLOSEOUT_GOAL;
  if (!root || !isAbsolute(root) || !goalId) throw Error('需要绝对 WORK_PI_CLOSEOUT_ROOT 与 WORK_PI_CLOSEOUT_GOAL');
  const dbPath = join(root, 'state.db');
  const protocol = new DeliveryProtocol(dbPath);
  const inbox = new RelayInbox(dbPath);
  const reviews = new GoalReviewRelay(protocol, inbox);
  const log = (stage: string, value: unknown = {}) =>
    appendFileSync(join(root, 'evidence.jsonl'), JSON.stringify({ at: new Date().toISOString(), stage, value }) + '\n');
  const generation = process.env.WORK_PI_CLOSEOUT_GENERATION ?? randomUUID();
  // 不使用内部控制通道：隔离进程没有桥接 owner。这里走 RelayPoller 自带的普通消息路径，
  // 领取、消费、失效复核与处置校验仍由同一套持久状态机完成。
  const poller = new RelayPoller({
    inbox, generation, intervalMs: 1000, quietMs: 0,
    isStillValid: event => reviews.followupValid(event),
    render: event => reviews.renderFollowup(event),
    sendMessage: (message, opts) => pi.sendMessage(message as never, opts),
    appendEntry: (type, data) => pi.appendEntry(type, data),
    onLog: (message, error) => log('relay', { message, error: error === undefined ? undefined : String(error) }),
  });
  pi.registerTool({
    name: 'delivery_goal_status', label: 'Delivery Goal Status',
    description: 'Read the durable state, active run, and verification for a goal.',
    parameters: Type.Object({ goal_id: Type.String({ minLength: 1 }) }),
    async execute(_id, params) {
      const goal = protocol.getGoal(params.goal_id);
      const run = goal.activeRunId ? protocol.getActiveRun(goal.id) : undefined;
      return { content: [{ type: 'text' as const, text:
        `目标：${goal.title}\nID：${goal.id}\n状态：${goal.status}\n运行：${goal.activeRunId ?? '尚未开始'}\n` +
        `工作区：${run?.workspace ?? '-'}\n验收：${JSON.stringify(goal.verification)}` }],
        details: { goal } };
    },
  });
  pi.registerTool({
    name: 'task_event_finish', label: 'Finish Relay Event',
    description: '结束一个后台事件并记录处置。必须给出证据，不能用“收到/稍后处理”结束事件。',
    parameters: Type.Object({
      event_id: Type.String({ minLength: 1 }),
      disposition: Type.Union([Type.Literal('action'), Type.Literal('verified'), Type.Literal('question'), Type.Literal('terminal')]),
      evidence: Type.String({ minLength: 1 }),
      summary: Type.String({ minLength: 1 }),
      action_id: Type.Optional(Type.String({ minLength: 1 })),
    }),
    async execute(_callId, params) {
      return finishRelayEvent(inbox, params as never, poller.activeOwner(params.event_id));
    },
  });
  let timer: NodeJS.Timeout | undefined;
  pi.on('session_start', (_event, ctx) => {
    log('session_start', { sessionId: ctx.sessionManager.getSessionId() });
    poller.attach({ isIdle: () => ctx.isIdle(), hasPendingMessages: () => ctx.hasPendingMessages(), sessionId: () => ctx.sessionManager.getSessionId() });
    timer = setInterval(() => {
      try { reviews.wakeFollowup(goalId); } catch (error) { log('wake-error', String(error)); }
    }, 1000);
    timer.unref?.();
  });
  pi.on('input', () => poller.noteUserInput());
  pi.on('message_start', event => {
    try { poller.onMessageStart(event.message as { role: string; customType?: string; details?: unknown }); }
    catch (error) { log('message-start-error', String(error)); }
  });
  pi.on('tool_execution_end', event => log('tool_end', { name: event.toolName, isError: event.isError }));
  pi.on('session_shutdown', () => { if (timer) clearInterval(timer); poller.detach(); });
}
