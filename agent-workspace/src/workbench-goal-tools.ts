import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { Type } from '@sinclair/typebox';
import type { BackgroundGoals } from './background-goals.ts';
import { formatGoalHistory, formatTasks } from './format.ts';
import { deliverGoal, type GoalDeliveryDeps } from './goal-delivery.ts';
import type { WorkStore } from './store.ts';

export interface WorkbenchGoalToolDeps extends GoalDeliveryDeps {
  store: Pick<WorkStore, 'recentTasks'>;
  backgroundGoals: Pick<BackgroundGoals, 'get'>;
}

/** 主入口分两处注册以保留创建工具的位置；隔离调用可一次注册相同的三个工具。 */
export function registerWorkbenchGoalTools(
  pi: Pick<ExtensionAPI, 'registerTool'>, deps: WorkbenchGoalToolDeps, group: 'all' | 'delivery' | 'queries' = 'all',
): void {
  if (group !== 'queries') pi.registerTool({
    name: "delivery_goal_deliver",
    label: "Deliver Accepted Goal",
    description: "Send an accepted goal and its verified artifact evidence to Telegram, recording real message IDs as the delivery receipt.",
    parameters: Type.Object({ goal_id: Type.String({ minLength: 1 }) }),
    async execute(_toolCallId, params) {
      try {
        const text = await deliverGoal(deps, params.goal_id);
        return { content: [{ type: "text", text }], details: { message: text } };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { content: [{ type: "text", text: `投递失败：${message}` }], details: { message }, isError: true };
      }
    },
  });

  if (group === 'delivery') return;
  const { delivery, backgroundGoals, goalEvents, store } = deps;
  pi.registerTool({
    name: "delivery_goal_status",
    label: "Delivery Goal Status",
    description: "Read the durable state, active run, verification, and delivery receipt for a goal.",
    parameters: Type.Object({ goal_id: Type.String({ minLength: 1 }) }),
    async execute(_toolCallId, params) {
      const goal = delivery.getGoal(params.goal_id);
      const workflow = backgroundGoals.get(goal.id);
      const run = goal.activeRunId ? delivery.getActiveRun(goal.id) : undefined;
      const source = run?.hasEvidence ? delivery.getActiveRunEvidence(goal.id).sourceSnapshot : undefined;
      let sourceCheck: string = '历史或非 Git 结果没有源码快照，需人工核对';
      if (source) {
        try { delivery.assertArtifacts(goal.id); sourceCheck = '当前源码与执行提交快照一致'; }
        catch (error) { sourceCheck = error instanceof Error ? error.message : String(error); }
      }
      const sourceIdentity = source ? {commit:source.commit,tree:source.tree,fileCount:source.files.length,check:sourceCheck} : {check:sourceCheck};
      const text = `目标：${goal.title}\nID：${goal.id}\n状态：${goal.status}\n运行：${goal.activeRunId ?? "尚未开始"}\n工作区：${run?.workspace ?? '-'}\n源码身份：${JSON.stringify(sourceIdentity)}\n返工：${goal.reworkCount}/${goal.maxReworks}\n验收：${JSON.stringify(goal.verification)}\n投递回执：${JSON.stringify(goal.delivery)}\n补充要求：${JSON.stringify(workflow ? { revision: workflow.revision, reviewRevision: workflow.reviewRevision, requirements: workflow.notes } : null)}\n通知：${JSON.stringify(goalEvents.status(goal.id))}`;
      return { content: [{ type: "text", text }], details: { goal, sourceIdentity } };
    },
  });

  pi.registerTool({
    name: "work_history",
    label: "Work History",
    description: "Read recent delegated work and its completion status.",
    parameters: Type.Object({
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
    }),
    async execute(_toolCallId, params) {
      const tasks = store.recentTasks(params.limit ?? 10);
      const goals = delivery.recentGoals(params.limit ?? 10).map(g => delivery.getGoal(g.id));
      return {
        content: [{ type: "text", text: `${formatGoalHistory(goals)}\n\n旧工作记录（兼容）：\n${formatTasks(tasks)}` }],
        details: { tasks, goals },
      };
    },
  });
}

/** 评测可用同一签名记录重派意图，生产仍由原执行器处理。 */
export const deliveryGoalExecuteSpec = {
  name: "delivery_goal_execute",
  label: "Execute Delivery Goal",
  description: "新后台任务默认在独立后台进程中启动一次性 runner，worker 退出后写不可变 result.json，由收据决定成功；worker_launch 显式选择执行命令。已有运行按原来源恢复，历史绑定目标保留原常驻助手协议。",
  parameters: Type.Object({
    goal_id: Type.String({ minLength: 1 }),
    workspace: Type.String({ minLength: 1, description: '任务指定的项目绝对目录，例如 C:/workspace/work-pi/tmp/example-project。不得使用主 Pi 用户目录；缺失时先确认项目路径。' }),
    worker_launch: Type.Optional(Type.Object({
      command: Type.Optional(Type.String({minLength:1,description:'Coder 可执行程序；省略时使用当前 Node。直接传程序与 argv，不拼 shell 字符串。'})),
      args: Type.Array(Type.String(),{description:'完整启动参数，自行选择模型、扩展和 MCP；{prompt_path} 替换成本轮任务文件路径。仅作用于 Coder，验收由主 Agent 实际完成。命令须遵守结果文件契约。'}),
    })),
    target: Type.Optional(Type.String({minLength:1,description:'历史常驻 Herdr 助手的名称或 pane ID；新目标由 runner 自行创建窗格，不使用此参数。'})),
    base_ref: Type.Optional(Type.String({minLength:1,description:'显式选择 Git 隔离基线；不包含源目录未提交修改。只在目标首次执行前使用。'})),
    reuse_worktree: Type.Optional(Type.Boolean({description:'显式复用调用方已准备的专属 Git worktree；核对分支、基线及独占登记。'})),
    timeout_seconds: Type.Optional(Type.Integer({ minimum: 60, maximum: 1800 })),
  }),
};
