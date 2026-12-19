import { registerTelegramCommand } from '@llblab/pi-telegram/commands';
import type { DeliveryProtocol } from '../../delivery-protocol.ts';
import type { EgoLifecycle } from '../../ego-lifecycle.ts';
import type { HerdrGoals } from '../../herdr-goals.ts';
import { withTelegramError } from './command-error.ts';
import { formatAgents, formatGoalHistory, formatTaskDetail, formatTasks } from '../../format.ts';
import type { HerdrClient } from '../../herdr.ts';
import { formatSimpleTaskDetail, formatSimpleTasksList, type SimpleDispatcher } from '../../simple-dispatch.ts';
import type { WorkStore } from '../../store.ts';
import type { TaskCoordinator } from '../../tasks.ts';

const SELECTED_AGENT_KEY = "telegram.selected_agent";

interface TaskCommands {
  delivery: DeliveryProtocol;
  store: WorkStore;
  tasks: TaskCoordinator;
  herdr: HerdrClient;
  herdrGoals: HerdrGoals;
  simpleDispatcher: SimpleDispatcher;
  simpleDispatch: boolean;
  browserLifecycle: Pick<EgoLifecycle, 'tick'>;
  reviewReady: () => boolean;
}

export function registerTaskCommands(disposers: Array<() => void>, deps: TaskCommands): void {
  const { delivery, store, tasks, herdr, herdrGoals, simpleDispatcher, browserLifecycle } = deps;
  disposers.push(registerTelegramCommand({
    name: "work",
    description: "查看最近工作记录",
    showInMenu: true,
    emoji: "📋",
    order: 20,
    handler: async (ctx) => {
      if (deps.simpleDispatch && simpleDispatcher) {
        const recent = simpleDispatcher.store.listRecent(10);
        const sections = [`📋 最近派活任务：\n${formatSimpleTasksList(recent)}`];
        const legacyUnfinished = delivery.recentGoals(20).filter((g) => !['delivered', 'cancelled', 'abandoned'].includes(g.status));
        if (legacyUnfinished.length) {
          sections.push(`历史未结旧目标（${legacyUnfinished.length} 个，可用 /goalstatus 查看）：\n${formatGoalHistory(legacyUnfinished.slice(0, 5).map((g) => delivery.getGoal(g.id)))}`);
        }
        await ctx.reply(sections.join("\n\n"));
        return;
      }
      await ctx.reply(`${formatGoalHistory(delivery.recentGoals(10).map(g=>delivery.getGoal(g.id)))}\n\n旧工作记录（兼容）：\n${formatTasks(store.recentTasks(10))}`);
    },
  }));

  disposers.push(registerTelegramCommand({
    name: "use",
    description: "选择持续对话的 Agent",
    showInMenu: true,
    emoji: "🎯",
    order: 28,
    handler: async (ctx) => withTelegramError(ctx, async () => {
      const target = ctx.args.trim();
      if (!target) {
        const selected = store.getPreference(SELECTED_AGENT_KEY);
        await ctx.reply(selected ? `当前对话 Agent：${selected}` : "尚未选择 Agent。用法：/use <agent-name>");
        return;
      }
      const agent = await herdr.getAgent(target);
      const selected = agent.name ?? agent.paneId ?? target;
      store.setPreference(SELECTED_AGENT_KEY, selected);
      await ctx.reply(`已选择 ${selected}。之后使用 /say <内容> 与它对话。`);
    }),
  }));

  disposers.push(registerTelegramCommand({
    name: "say",
    description: "向已选择的 Agent 发消息",
    showInMenu: true,
    emoji: "💬",
    order: 29,
    handler: async (ctx) => withTelegramError(ctx, async () => {
      const target = store.getPreference(SELECTED_AGENT_KEY);
      if (!target) throw new Error("请先使用 /use <agent-name> 选择 Agent");
      const prompt = ctx.args.trim();
      if (!prompt) throw new Error("用法：/say <内容>");
      if (deps.simpleDispatch && simpleDispatcher) {
        const res = await simpleDispatcher.dispatch({ worker: target, task: prompt });
        await ctx.reply(`已发给 ${res.task.workerName}（${res.task.paneId}），任务 ${res.task.id}；停下后将自动验收。`);
        return;
      }
      if (!deps.reviewReady()) throw Error('可信主验收入口未激活，不能提交后台委派');
      await sendAgentConversation(ctx, herdrGoals, target, prompt);
    }),
  }));

  disposers.push(registerTelegramCommand({
    name: "to",
    description: "单次向指定 Agent 发消息",
    showInMenu: true,
    emoji: "➡️",
    order: 30,
    handler: async (ctx) => withTelegramError(ctx, async () => {
      const match = ctx.args.trim().match(/^(\S+)\s+([\s\S]+)$/u);
      if (!match) throw new Error("用法：/to <agent-name> <内容>");
      if (deps.simpleDispatch && simpleDispatcher) {
        const res = await simpleDispatcher.dispatch({ worker: match[1], task: match[2] });
        await ctx.reply(`已发给 ${res.task.workerName}（${res.task.paneId}），任务 ${res.task.id}；停下后将自动验收。`);
        return;
      }
      if (!deps.reviewReady()) throw Error('可信主验收入口未激活，不能提交后台委派');
      await sendAgentConversation(ctx, herdrGoals, match[1], match[2]);
    }),
  }));

  disposers.push(registerTelegramCommand({
    name: "task",
    description: "查看任务详情并刷新状态",
    showInMenu: true,
    emoji: "🔎",
    order: 23,
    handler: async (ctx) => withTelegramError(ctx, async () => {
      const raw = ctx.args.trim();
      if (!raw) throw new Error("用法：/task <任务ID>");
      if (simpleDispatcher) {
        const simple = simpleDispatcher.store.get(raw);
        if (simple) {
          const detail = await simpleDispatcher.inspect(simple.id, true, 50);
          const liveState = detail.liveAgent
            ? ("gone" in detail.liveAgent ? `已离线：${detail.liveAgent.error}` : detail.liveAgent.state)
            : undefined;
          await ctx.reply(formatSimpleTaskDetail(detail.task!, liveState, detail.screen, {
            activeRun: detail.activeRun,
            freshArtifacts: detail.freshArtifacts,
            lease: detail.lease,
          }));
          return;
        }
      }
      const id = parseTaskId(raw, "/task <任务ID>");
      await tasks.refresh(id);
      const detail = tasks.detail(id);
      await ctx.reply(formatTaskDetail(detail.task, detail.events));
    }),
  }));

  disposers.push(registerTelegramCommand({
    name: "blocked",
    description: "查看需要处理的任务",
    showInMenu: true,
    emoji: "✋",
    order: 24,
    handler: async (ctx) => withTelegramError(ctx, async () => {
      const lines: string[] = [];
      if (simpleDispatcher) {
        const needAttention = simpleDispatcher.store.listActive().filter((t) => t.status === "blocked" || t.status === "waiting_review");
        if (needAttention.length) {
          lines.push(`✋ 派活待处理（${needAttention.length}）：\n${formatSimpleTasksList(needAttention)}`);
        }
      }
      const blocked = await tasks.blocked();
      if (blocked.length) lines.push(`旧阻塞任务：\n${formatTasks(blocked)}`);
      await ctx.reply(lines.length ? lines.join("\n\n") : "当前没有需要人工处理的任务。");
    }),
  }));

  disposers.push(registerTelegramCommand({
    name: "reply",
    description: "向运行中或受阻的任务传话",
    showInMenu: true,
    emoji: "💬",
    order: 25,
    handler: async (ctx) => withTelegramError(ctx, async () => {
      const match = ctx.args.trim().match(/^(\S+)\s+([\s\S]+)$/u);
      if (!match) throw new Error("用法：/reply <任务ID> <回复内容>");
      if (simpleDispatcher) {
        const simple = simpleDispatcher.store.get(match[1]);
        if (simple) {
          const res = await simpleDispatcher.tell({ taskId: simple.id, message: match[2] });
          await ctx.reply(`已发给 ${res.target}（${simple.id}）：${res.action}`);
          return;
        }
      }
      const legacyId = parseTaskId(match[1], "/reply <任务ID> <回复内容>");
      const task = await tasks.reply(legacyId, match[2]);
      await ctx.reply(`回复已发送给任务 #${task.id}，Agent 已继续工作。`);
    }),
  }));

  disposers.push(registerTelegramCommand({
    name: "keys",
    description: "向任务窗格发送按键",
    showInMenu: false,
    order: 26,
    handler: async (ctx) => withTelegramError(ctx, async () => {
      const parts = ctx.args.trim().toLowerCase().split(/\s+/u).filter(Boolean);
      const rawId = parts.shift() ?? "";
      if (!rawId || parts.length === 0) {
        throw new Error("用法：/keys <任务ID> <up|down|left|right|enter|esc|tab|space|ctrl+c|y|n> [...]");
      }
      if (simpleDispatcher) {
        const simple = simpleDispatcher.store.get(rawId);
        if (simple) {
          const res = await simpleDispatcher.tell({ taskId: simple.id, keys: parts });
          await ctx.reply(`已向 ${res.target}（${simple.id}）发送按键：${parts.join(" ")}`);
          return;
        }
      }
      const id = parseTaskId(rawId, "/keys <任务编号> <按键...>");
      await tasks.sendKeys(id, parts);
      await ctx.reply(`已向任务 #${id} 发送按键：${parts.join(" ")}`);
    }),
  }));

  disposers.push(registerTelegramCommand({
    name: "cancel",
    description: "取消正在执行的任务",
    showInMenu: true,
    emoji: "🛑",
    order: 27,
    handler: async (ctx) => withTelegramError(ctx, async () => {
      const raw = ctx.args.trim();
      if (!raw) throw new Error("用法：/cancel <任务ID>");
      if (simpleDispatcher) {
        const simple = simpleDispatcher.store.get(raw);
        if (simple) {
          const res = await simpleDispatcher.finish({ taskId: simple.id, action: "cancel" });
          await ctx.reply(res.message);
          return;
        }
      }
      const id = parseTaskId(raw, "/cancel <任务编号>");
      try {await tasks.cancel(id);}
      finally {await browserLifecycle.tick();}
      await ctx.reply(`任务 #${id} 已取消。关联浏览器按独立清理回执确认释放，未确认时继续保留占用。`);
    }),
  }));

  disposers.push(registerTelegramCommand({
    name: "agents",
    description: "查看 Herdr Agent 状态",
    showInMenu: true,
    emoji: "🤖",
    order: 21,
    handler: async (ctx) => {
      try {
        if (simpleDispatcher) {
          const data = await simpleDispatcher.listWorkers();
          const lines = data.agents.length
            ? data.agents.map((a) => {
              const tag = [a.isSelf ? "主Pi" : "", a.taskId ? `任务 ${a.taskId}` : ""].filter(Boolean).join(" · ");
              return `• ${a.name} [${a.kind} · ${a.state}] (${a.paneId})${tag ? ` — ${tag}` : ""}\n  ${a.cwd}`;
            })
            : ["当前 Herdr 中没有在线 Agent。"];
          lines.push("", `默认派活：写代码 → ${data.defaults.coding}，通用/调研 → ${data.defaults.general}`);
          await ctx.reply(lines.join("\n"));
          return;
        }
        await ctx.reply(formatAgents(await herdr.listAgents()));
      } catch (error) {
        await ctx.reply(error instanceof Error ? error.message : String(error));
      }
    },
  }));

  disposers.push(registerTelegramCommand({
    name: "delegate",
    description: "向 Herdr Agent 委派任务",
    showInMenu: true,
    emoji: "🚀",
    order: 22,
    handler: async (ctx) => {
      const match = ctx.args.trim().match(/^(\S+)\s+([\s\S]+)$/u);
      if (!match) {
        await ctx.reply("用法：/delegate <agent-name|claude|codex|agy> <任务描述>");
        return;
      }
      if (deps.simpleDispatch) {
        await ctx.enqueuePrompt(
          `请调用 dispatch 工具，指定 worker=${JSON.stringify(match[1])}，把以下任务派发出去；确认提交后告知任务 ID、窗格和验收标准并结束本轮，等待自动唤醒后实际验收。\n\n${match[2]}`,
        );
        return;
      }
      await ctx.enqueuePrompt(
        `请调用 herdr_delegate_async 工具，将以下后台任务登记到统一目标并委派给 Herdr Agent ${match[1]}；填写实际验收标准，提交后结束本轮，等待可信主验收事件。\n\n${match[2]}`,
      );
    },
  }));
}

function parseTaskId(value: string, usage: string): number {
  const id = Number(value.trim());
  if (!Number.isInteger(id) || id < 1) throw new Error(`用法：${usage}`);
  return id;
}

async function sendAgentConversation(
  ctx: { reply(text: string): Promise<unknown> },
  tasks: HerdrGoals,
  target: string,
  prompt: string,
): Promise<void> {
  const {goal,delegation}=await tasks.submit({target,prompt});
  const queued=tasks.protocol.queuedExecutions().some(q=>q.goal_id===goal.id);
  await ctx.reply(`${target}：${queued?'已排队，尚未启动':delegation.submitState==='confirmed'?'已提交，等待验收':delegation.submitState==='unknown'?'提交未知，等待核对':'明确未提交，需核查'}。\n任务：${goal.title}`);
}
