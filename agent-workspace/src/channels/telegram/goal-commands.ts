import { join } from 'node:path';
import { registerTelegramCommand } from '@llblab/pi-telegram/commands';
import type { DeliveryProtocol } from '../../delivery-protocol.ts';
import type { EgoLifecycle } from '../../ego-lifecycle.ts';
import type { HerdrGoals } from '../../herdr-goals.ts';
import { withTelegramError } from './command-error.ts';
import type { GoalEvents } from '../../goal-events.ts';
import type { GoalOrchestrator } from '../../goal-orchestrator.ts';
import { goalView, type GoalActionsSurface } from '../../telegram-goal-actions.ts';

interface GoalCommands {
  delivery: DeliveryProtocol;
  herdrGoals: HerdrGoals;
  orchestrator: GoalOrchestrator;
  goalEvents: GoalEvents;
  browserLifecycle: Pick<EgoLifecycle, 'tick'>;
  simpleDispatch: boolean;
  defaultWorkspace: string;
  taskFiles: () => string;
  getGoalActions: () => GoalActionsSurface | undefined;
  recover: (id: string) => Promise<{ message: string }>;
  deliver: (id: string) => Promise<string>;
}

export function registerGoalCommands(disposers: Array<() => void>, deps: GoalCommands): void {
  const { delivery, herdrGoals, orchestrator, goalEvents, browserLifecycle } = deps;
  disposers.push(registerTelegramCommand({
    name: 'cancelgoal',
    description: '停止交付目标及其所属执行进程',
    showInMenu: true,
    emoji: '🛑',
    order: 20,
    handler: async (ctx) => withTelegramError(ctx, async () => {
      const id = ctx.args.trim();
      if (!id) throw new Error('用法：/cancelgoal <目标 ID>');
      try {if (delivery.isHerdrGoal(id)) await herdrGoals.cancel(id); else orchestrator.cancel(id);}
      finally {await browserLifecycle.tick();}
      let status = 'cancelling';
      for (let attempt = 0; attempt < 20; attempt++) {
        try { status = (delivery.isHerdrGoal(id) ? await herdrGoals.reconcile(id) : await orchestrator.recover(id)).status; break; }
        catch { await new Promise(resolve => setTimeout(resolve, 250)); }
      }
      await ctx.reply(status === 'cancelled' ? `目标 ${id} 已取消，当前运行的停止证据已核实。` : `目标 ${id} 停止中，尚未确认当前运行停止；请用 /recovergoal ${id} 核查。`);
    }),
  }));

  disposers.push(registerTelegramCommand({
    name: "recovergoal",
    description: "检查并恢复中断的目标",
    showInMenu: true,
    emoji: "♻️",
    order: 20,
    handler: async (ctx) => withTelegramError(ctx, async () => {
      const id = ctx.args.trim();
      if (!id) {
        await ctx.reply("用法：/recovergoal <目标 ID>");
        return;
      }
      const result = await deps.recover(id);
      await ctx.reply(result.message);
    }),
  }));

  disposers.push(registerTelegramCommand({
    name: "delivergoal",
    description: "重新投递已验收目标",
    showInMenu: false,
    order: 20,
    handler: async (ctx) => withTelegramError(ctx, async () => {
      const id = ctx.args.trim();
      if (!id) throw new Error("用法：/delivergoal <目标 ID>");
      await ctx.reply(await deps.deliver(id));
    }),
  }));

  disposers.push(registerTelegramCommand({
    name: "goal",
    description: "交代一个后台派活任务",
    showInMenu: true,
    emoji: "🎯",
    order: 19,
    handler: async (ctx) => {
      const instruction = ctx.args.trim();
      if (!instruction) {
        await ctx.reply("用法：/goal <你最终想得到的结果>");
        return;
      }
      if (deps.simpleDispatch) {
        await ctx.enqueuePrompt(
          `用户通过 Telegram 交代了一个任务：\n\n${instruction}\n\n` +
          "先判断前台还是后台：几分钟内能完的问答或小改直接处理；能独立完成的开发、调研或报告任务，直接调用 dispatch 工具派给 Herdr Worker（写代码传 kind=\"coding\" 默认 claude，通用/调研传 kind=\"general\" 默认 agy，用户指定谁就传 worker，不要手写 JSON 任务文件）。提交后简短告知任务 ID、窗格和验收标准并结束本轮，等待自动唤醒后实际核验产物再回复结果。",
        );
        return;
      }
      await ctx.enqueuePrompt(
        `用户通过 Telegram 创建了一个交付目标：\n\n${instruction}\n\n` +
        "先判断前台还是后台：几分钟能完成的问答/小改直接做；能独立完成、有明确验收标准的后台任务写自包含任务文件（task_id、title、instruction、workspace、acceptance 每项 text+method、review_strategy、max_reworks、timeout_seconds、delivery_file_name，代码任务可给 base_ref；用户指定 Codex 或 Claude 执行时填写 worker_kind 为 codex 或 claude）并调用 delivery_task_dispatch。" +
        `任务文件放在项目内的绝对路径（例如 ${JSON.stringify(deps.taskFiles())}\\<task_id>.json）；workspace 未指定时使用 ${JSON.stringify(deps.defaultWorkspace)}/<稳定task_id>。` +
        "提交成功后简短告知任务 ID、目标 ID 与验收标准，然后结束本轮；queued 只表示已排队，结果由后台事件接回来由你实际验收。不把模型口头声称完成当成交付完成。",
      );
    },
  }));

  disposers.push(registerTelegramCommand({
    name: "closegoal",
    description: "按“未证实执行”关闭运行（需人工检查结论）",
    showInMenu: false,
    order: 20,
    handler: async (ctx) => withTelegramError(ctx, async () => {
      const match = ctx.args.trim().match(/^(\S+)\s+([\s\S]+)$/u);
      if (!match) throw new Error("用法：/closegoal <目标 ID> <人工检查结论>");
      const closed = orchestrator.closeUnproven(match[1], match[2]);
      await ctx.reply(`目标 ${closed.id} 已按“未证实执行”关闭（状态 ${closed.status}）。没有为它补造任何执行结果。`);
    }),
  }));

  disposers.push(registerTelegramCommand({
    name: "terminategoal",
    description: "人工结束“退出未证实”的运行（先核查进程身份，不补造收据）",
    showInMenu: false,
    order: 20,
    handler: async (ctx) => withTelegramError(ctx, async () => {
      const match = ctx.args.trim().match(/^(\S+)\s+([\s\S]+)$/u);
      if (!match) throw new Error("用法：/terminategoal <目标 ID> <人工检查结论>");
      const ended = orchestrator.terminateUnproven(match[1], match[2]);
      await ctx.reply(`目标 ${ended.id} 已按“退出未证实”结束（状态 ${ended.status}）。没有为它补造退出收据，也没有标记成功。`);
    }),
  }));

  disposers.push(registerTelegramCommand({
    name: "startgoal",
    description: "启动目标的多 Agent 执行与验收",
    showInMenu: true,
    emoji: "🚀",
    order: 19,
    handler: async (ctx) => {
      const match = ctx.args.trim().match(/^(\S+)(?:\s+(.+))?$/u);
      if (!match) {
        await ctx.reply("用法：/startgoal <目标 ID> [项目绝对路径]");
        return;
      }
      const id = match[1];
      const goal = delivery.getGoal(id);
      if (goal.dispatchMode === 'herdr-direct') {
        // herdr-direct 保留任务文件派发协议名，由原入口管理启动和对账。
        await ctx.reply(`目标 ${id} 由任务派发入口管理，/startgoal 不适用。当前状态 ${goal.status}；查进度用 /goalstatus ${id}，需要重新核对用 /recovergoal ${id}。`);
        return;
      }
      const workspace = match[2]?.trim() || join(deps.defaultWorkspace, id);
      await ctx.enqueuePrompt(
        `先核对目标 ${id} 的状态和原执行来源。尚未运行的目标调用 delivery_goal_execute，传 goal_id 和 workspace=${JSON.stringify(workspace)}。已有运行只对账，不能重复派发或改换执行方式。成功与否以本轮收据为准，结果回流主 Agent 验收。`,
      );
    },
  }));

  disposers.push(registerTelegramCommand({
    name: "goalstatus",
    description: "查看交付目标状态",
    showInMenu: true,
    emoji: "🧾",
    order: 20,
    handler: async (ctx) => withTelegramError(ctx, async () => {
      const id = resolveGoalId(delivery, ctx.args.trim());
      if (!id) throw new Error("用法：/goalstatus <目标 ID>（可只写 /workbench 显示的 8 位前綴）");
      const goal = delivery.getGoal(id);
      const reason = goal.activeRunId ? orchestrator.convergence(id).verdict.reason : '尚未开始执行';
      const text = `目标：${goal.title}\nID：${goal.id}\n状态：${goal.status}\n原因：${reason}\n运行：${goal.activeRunId ?? "尚未开始"}\n返工：${goal.reworkCount}/${goal.maxReworks}\n通知：${JSON.stringify(goalEvents.status(goal.id))}`;
      // 会话重建后按钮处理器会变更，回复时再取当前实例。
      const goalActions = deps.getGoalActions();
      if (goalActions && await goalActions.replyDetail(ctx, text, goalView(delivery, goal))) return;
      await ctx.reply(text);
    }),
  }));
}

/** /workbench 展示短 ID，多个目标匹配时要求用户提供完整 ID。 */
export function resolveGoalId(delivery: DeliveryProtocol, raw: string): string {
  if (!raw) return '';
  try { return delivery.getGoal(raw).id; } catch { /* 再按前缀匹配 */ }
  const matches = delivery.recentGoals(50)
    .filter(goal => goal.id === raw || goal.id.startsWith(raw) || goal.id.slice(0, 8) === raw);
  if (matches.length === 1) return matches[0].id;
  if (matches.length > 1) throw new Error(`“${raw}”匹配到 ${matches.length} 个目标，请写完整的 36 位 ID`);
  throw new Error(`目标 ${raw} 不存在（/workbench 只显示前 8 位，请照抄那一行）`);
}
