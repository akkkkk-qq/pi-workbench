/**
 * 旧交付目标协议与传统 Herdr 委派工具集中注册模块。
 *
 * 极简派活模式下默认通过 `registerLegacyWriteTools` / `registerLegacyReadTools` 受控隐藏写工具，
 * 保留只读查询与历史兼容能力，使主入口保持聚焦。
 */
import { readFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import type { BackgroundGoals } from "../background-goals.ts";
import type { CoordinationAnchorStore } from "../coordination-anchor.ts";
import { observeDelegation } from "../coordinator.ts";
import type { DelegationLedger } from "../delegation.ts";
import type { DeliveryProtocol } from "../delivery-protocol.ts";
import type { EgoLifecycle } from "../ego-lifecycle.ts";
import { formatAgents } from "../format.ts";
import { registerGoalCancelTool } from "../goal-cancel-tool.ts";
import type { GoalEvents } from "../goal-events.ts";
import type { GoalOrchestrator } from "../goal-orchestrator.ts";
import type { recoverGoal } from "../goal-recovery.ts";
import { requirementSource } from "../goal-requirements.ts";
import type { HerdrGoals } from "../herdr-goals.ts";
import type { HerdrClient } from "../herdr.ts";
import { internalTurnActive, relayControlReady } from "../internal-control.ts";
import { pageDestination } from "../page-publication.ts";
import type { RelayInbox } from "../relay-inbox.ts";
import type { RelayHandle } from "../relay.ts";
import { parseTaskFile } from "../task-file.ts";
import {
  deliveryGoalExecuteSpec,
  registerWorkbenchGoalTools,
  type WorkbenchGoalToolDeps,
} from "../workbench-goal-tools.ts";
import type { DiagnosticReporter } from "./types.ts";

/** 注册旧版自然对话任务锚点工具（仅主实例且允许旧写工具时注册）。 */
export function registerCoordinationAnchorTool(
  pi: ExtensionAPI,
  delivery: DeliveryProtocol,
  anchors: CoordinationAnchorStore,
): void {
  pi.registerTool({
    name: "coordination_anchor",
    label: "Current Conversation Task",
    description: "关联自然对话与已登记目标；note 仅保存补充，不会向 worker 发送或修改验收标准；clear 仅结束协调，不取消执行。",
    parameters: Type.Object({
      action: Type.Union([Type.Literal("current"), Type.Literal("set"), Type.Literal("note"), Type.Literal("clear")]),
      goal_id: Type.Optional(Type.String({ minLength: 1 })),
      text: Type.Optional(Type.String({ minLength: 1 })),
    }),
    async execute(_id, params) {
      try {
        // 先核对真实目标；已经投递、取消或放弃的目标不能重新关联为活动任务。
        if (params.action === "set") {
          const goal = delivery.getGoal(params.goal_id ?? "");
          if (["delivered", "cancelled", "abandoned"].includes(goal.status)) throw Error("终态目标不能作为活动任务");
          anchors.set(goal.id, goal.title, params.text ?? goal.instruction);
        } else if (params.action === "note") {
          anchors.note(params.text ?? "", params.goal_id);
        } else if (params.action === "clear") {
          anchors.clear(params.text ?? "", params.goal_id);
        }
        const anchor = anchors.current();
        const goal = anchor ? delivery.getGoal(anchor.goalId) : undefined;
        const tasks = anchors.list();
        return { content: [{ type: "text", text: JSON.stringify({ anchor, goal, tasks }) }], details: { anchor, goal, tasks } };
      } catch (error) {
        return { content: [{ type: "text", text: String(error) }], details: undefined, isError: true };
      }
    },
  });
}

export interface LegacyWriteToolsDeps {
  readonly pi: ExtensionAPI;
  readonly piDir: string;
  readonly background: boolean;
  readonly delivery: DeliveryProtocol;
  readonly anchors: CoordinationAnchorStore;
  readonly orchestrator: GoalOrchestrator;
  readonly backgroundGoals: BackgroundGoals;
  readonly herdr: HerdrClient;
  readonly herdrGoals: HerdrGoals;
  readonly delegations: DelegationLedger;
  readonly relayInbox: RelayInbox;
  readonly browserLifecycle: EgoLifecycle;
  readonly goalToolDeps: WorkbenchGoalToolDeps;
  readonly getReviewRelayHandle: () => RelayHandle | undefined;
  readonly recover: (goalId: string) => ReturnType<typeof recoverGoal>;
  readonly report: DiagnosticReporter;
}

/** 注册旧版交付目标写操作工具（恢复、归档、执行、任务文件派发、续跑、补充、取消、终结、创建与投递）。 */
export function registerLegacyGoalWriteTools(deps: LegacyWriteToolsDeps): void {
  const {
    pi,
    piDir,
    background,
    delivery,
    anchors,
    orchestrator,
    backgroundGoals,
    herdrGoals,
    browserLifecycle,
    goalToolDeps,
    getReviewRelayHandle,
    recover,
    report,
  } = deps;

  pi.registerTool({
    name: "delivery_goal_recover",
    label: "Recover Interrupted Delivery Goal",
    description: "Reconcile interrupted runs from their existing result receipts. Unknown state or missing receipts retain the run for manual investigation; never blindly restart.",
    parameters: Type.Object({ goal_id: Type.String({ minLength: 1 }) }),
    async execute(_toolCallId, params) {
      try {
        const result = await recover(params.goal_id);
        return { content: [{ type: "text", text: result.message }], details: result };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { content: [{ type: "text", text: `无法恢复：${message}` }], details: { message }, isError: true };
      }
    },
  });

  pi.registerTool({
    name: "delivery_workspace_archive",
    label: "Archive Task Workspace",
    description: "显式归档已确认取消或真实交付任务的目录登记；保留所有文件、分支和历史，不合并或删除。",
    parameters: Type.Object({ goal_id: Type.String({ minLength: 1 }) }),
    async execute(_id, params) {
      try {
        const record = orchestrator.workspaces.archive(params.goal_id, delivery);
        return { content: [{ type: "text" as const, text: JSON.stringify(record) }], details: { message: "工作区已归档，文件与分支保留" } };
      } catch (error) {
        return { content: [{ type: "text", text: String(error) }], details: { message: String(error) }, isError: true };
      }
    },
  });

  pi.registerTool({
    ...deliveryGoalExecuteSpec,
    async execute(_toolCallId, params) {
      try {
        if (params.worker_launch) delivery.setWorkerLaunch(params.goal_id, params.worker_launch);
        const current = delivery.getGoal(params.goal_id);
        if (current.dispatchMode === "herdr-direct") {
          if (!background || !relayControlReady() || !getReviewRelayHandle()) throw Error("后台派发的可信验收回流尚未激活");
          if (current.status !== "planning" || current.activeRunId) {
            return { content: [{ type: "text", text: `目标 ${current.id} 已有运行，按原 run 对账，不重复派发。` }], details: { message: current.status } };
          }
          const result = await herdrGoals.createDirectRun({
            goalId: current.id,
            workspace: params.workspace,
            baseRef: params.base_ref,
            reuseWorktree: params.reuse_worktree,
            timeoutMs: (params.timeout_seconds ?? 900) * 1000,
          });
          const message = `后台任务 ${current.id}：${result.queued ? "已排队" : result.submitState}；成功与否以本轮 result.json 收据为准。`;
          return { content: [{ type: "text", text: message }], details: { message } };
        }
        if (params.base_ref || params.reuse_worktree) {
          if (current.status !== "planning" || current.activeRunId) throw Error("已有运行不能更换隔离基线");
          orchestrator.workspaces.prepare(current.id, params.workspace, params.base_ref, params.reuse_worktree);
        }
        if (!background || !relayControlReady() || !getReviewRelayHandle()) throw Error("主验收自动回流尚未激活；执行统一由主实例启动");
        const setting = backgroundGoals.get(params.goal_id);
        const goal = delivery.isHerdrGoal(params.goal_id)
          ? await herdrGoals.execute(params.goal_id, params.workspace, params.target)
          : setting
            ? await backgroundGoals.submit(params.goal_id, params.workspace, params.timeout_seconds === undefined ? setting.timeoutMs : params.timeout_seconds * 1000)
            : await orchestrator.dispatch(params.goal_id, (params.timeout_seconds ?? 900) * 1000, params.workspace);
        const message = delivery.queuedExecutions().some((q) => q.goal_id === goal.id)
          ? `目标 ${goal.id} 已排队，等待执行容量；尚未启动。`
          : `目标 ${goal.id} 已提交，状态 ${goal.status}，等待主 Agent 验收。`;
        return { content: [{ type: "text", text: message }], details: { message } };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { content: [{ type: "text", text: `目标执行失败：${message}` }], details: { message }, isError: true };
      }
    },
  });

  /** 派活工具的返回细节：只描述提交事实，不描述完成。 */
  type DispatchDetails = {
    message: string;
    taskId?: string;
    goalId?: string;
    runId?: string | null;
    queued?: boolean;
    submitState?: string;
    stage?: string;
    recovery?: string;
  };

  pi.registerTool({
    name: "delivery_task_dispatch",
    label: "Dispatch Background Task File",
    description: "新后台任务的默认派活入口：读取自包含任务文件，用 task_id 幂等登记目标，建立独立 Git worktree。任务文件填写 worker_kind=codex 或 claude 时，由 Herdr 启动具名会话，再发送任务；省略时默认在独立后台进程中启动一次性 runner。queued 表示已持久排队，confirmed 表示派发已确认。成功与否由主 Agent 按本轮结果收据验收。报告类任务在任务文件里填 page_delivery（如 {\"destination\":\"reports\",\"visibility\":\"public\"}），投递时发核对过的页面链接而不是附件。",
    parameters: Type.Object({
      task_file: Type.String({ minLength: 1, description: "任务文件绝对路径（UTF-8 JSON）" }),
    }),
    async execute(_toolCallId, params) {
      let taskId: string | undefined;
      let goalId: string | undefined;
      let stage = "preflight";
      try {
        if (!background) throw Error("只有主实例能派发后台任务");
        if (!relayControlReady() || !getReviewRelayHandle()) throw Error("主 Agent 的可信验收回流尚未激活，不能派发");
        // 任务文件只描述任务；读取后立即规范化，派发使用的不是本地文件的后续版本。
        const spec = parseTaskFile(JSON.parse(readFileSync(params.task_file, "utf8").replace(/^\uFEFF/u, "")));
        if (spec.worker_kind && process.env.HERDR_ENV !== "1") {
          const message = "具名 Worker 由 Herdr 管理；请在 Herdr 内运行的主实例派发。";
          return { content: [{ type: "text", text: message }], details: { message, taskId: spec.task_id }, isError: true };
        }
        taskId = spec.task_id;
        // 页面渠道在登记前核对：缺配置时明确失败，不派出一个注定投不出去的任务。
        if (spec.page_delivery) pageDestination(piDir, spec.page_delivery);
        const goal = delivery.registerTaskFile(spec, params.task_file);
        goalId = goal.id;
        stage = "registered";
        // 关联当前对话，方便后续“继续/取消它”定位；锚点只是定位信息，不构成验收证据，失败不影响派发。
        try { if (!anchors.get(goal.id)) anchors.set(goal.id, goal.title, goal.instruction); }
        catch (error) { report("[agent-workspace] 任务锚点登记失败", error); }
        if (goal.status !== "planning" || goal.activeRunId) {
          const message = `任务 ${spec.task_id} 已登记为目标 ${goal.id}，当前状态 ${goal.status}；不重复派单。`;
          return { content: [{ type: "text", text: message }], details: { message, taskId: spec.task_id, goalId: goal.id } as DispatchDetails };
        }
        stage = "dispatching";
        const result = herdrGoals.owns(goal.id)
          ? await herdrGoals.recordExternalRun({ goalId: goal.id, prompt: spec.instruction, timeoutMs: spec.timeout_seconds * 1000 })
          : await herdrGoals.createDirectRun({ goalId: goal.id, timeoutMs: spec.timeout_seconds * 1000 });
        const state = result.queued ? "已排队，等待执行容量；容量释放后只派出一次，不需要守住本轮"
          : result.submitState === "confirmed" ? (spec.worker_kind ? "已发送给具名 Worker，等待本轮结果收据和主 Agent 验收" : "已交给 runner 宿主；只证明监督器已启动，成功与否等 result.json 收据")
            : result.submitState === "unknown" ? "启动响应丢失，可能已运行；保留未知，不重发，等对账"
              : "启动被明确拒绝，可以证明未执行；修复后由你显式重试";
        const message = `任务 ${spec.task_id} → 目标 ${goal.id} / run ${result.runId ?? "-"} / runner ${result.agentName ?? "-"} / pane ${result.paneId ?? "-"}；${state}。现在结束本轮。`;
        return {
          content: [{ type: "text", text: message }],
          details: { message, taskId: spec.task_id, goalId: goal.id, queued: result.queued, submitState: result.submitState },
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // 登记后失败必须返回原目标；未知启动沿原 run 对账，不能靠改 ID 或覆盖包重派。
        if (!goalId && taskId) {
          try { goalId = delivery.taskFileRecord(taskId).goalId; } catch { /* 尚未登记，不生成恢复身份。 */ }
        }
        const current = goalId ? delivery.getGoal(goalId) : undefined;
        const namedWorker = current && delivery.taskFileForGoal(current.id)?.worker_kind;
        const recovery = current
          ? current.activeRunId
            ? `先用 delivery_goal_status 核对目标 ${current.id} / run ${current.activeRunId}；保留原运行，不重新派单。`
            : namedWorker
              ? `目标 ${current.id} 已登记，尚无 run。若 Worker 启动结果不明，用同一 task_id 核对原 pane 和会话；不要换 ID 重派。`
              : `目标 ${current.id} 已登记但未启动；保持原任务包，用 delivery_goal_execute 传 goal_id、workspace 和明确 base_ref 补全执行基线，不改 task_id。`
          : "任务尚未登记、未启动；修正路径或明确 base_ref 后，用同一 task_id 重新提交。";
        return {
          content: [{ type: "text", text: `任务派发失败：${message}\n${recovery}` }],
          details: {
            message,
            taskId,
            goalId,
            stage,
            runId: current?.activeRunId,
            submitState: current?.activeRunId || (namedWorker && stage === "dispatching") ? "unknown" : "not_started",
            recovery,
          } as DispatchDetails,
          isError: true,
        };
      }
    },
  });

  pi.registerTool({
    name: "task_run_record",
    label: "Record a Follow-up Run on the Herdr Worker",
    description: "显式重试可执行的 planning/rework 目标并新建 run：新目标启动一次性 runner，历史绑定目标复用原常驻 Worker 会话。不是成功阶段续接入口；executed/accepted 目标须先按验收协议处理。首次派发用 delivery_task_dispatch；上一轮委派未核对结束时拒绝。",
    parameters: Type.Object({
      goal_id: Type.String({ minLength: 1 }),
      prompt: Type.String({ minLength: 1 }),
      timeout_seconds: Type.Optional(Type.Integer({ minimum: 60, maximum: 1800 })),
    }),
    async execute(_toolCallId, params) {
      try {
        if (!background) throw Error("只有主实例能派发 herdr-direct");
        if (!relayControlReady() || !getReviewRelayHandle()) throw Error("主 Agent 的可信验收回流尚未激活，不能派发");
        const result = await herdrGoals.recordExternalRun({
          goalId: params.goal_id,
          prompt: params.prompt,
          ...(params.timeout_seconds === undefined ? {} : { timeoutMs: params.timeout_seconds * 1000 }),
        });
        const state = result.queued ? "已排队，等待执行容量"
          : result.submitState === "confirmed" ? "已启动本轮 runner，成功与否等 result.json 收据"
            : result.submitState === "unknown" ? "启动响应丢失，保留未知，不重发"
              : "启动被明确拒绝，可证明未执行";
        const text = `目标 ${params.goal_id} 已登记后续 run ${result.runId ?? "-"}，runner ${result.agentName ?? "-"}，pane ${result.paneId ?? "-"}；${state}。`;
        return { content: [{ type: "text", text }], details: { message: text, queued: result.queued, submitState: result.submitState } as DispatchDetails };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { content: [{ type: "text", text: `后续 run 登记失败：${message}` }], details: { message } as DispatchDetails, isError: true };
      }
    },
  });

  pi.registerTool({
    name: "delivery_goal_amend",
    label: "Supplement Current Goal",
    description: "将当前前台用户原文的新增要求绑定明确原目标及 expected_run_id（规划时 null）。执行中只持久保存，退出后进入原目标验收，不向 worker 注入或新建任务。",
    parameters: Type.Object({
      goal_id: Type.String({ minLength: 1 }),
      requirement: Type.String({ minLength: 1 }),
      expected_run_id: Type.Optional(Type.Union([Type.String({ minLength: 1 }), Type.Null()])),
    }),
    async execute(_id, params, _signal, _update, ctx) {
      if (!background) throw Error("补充要求由主实例协调");
      const anchor = anchors.get(params.goal_id);
      if (!anchor) throw Error("补充必须关联明确的活动任务");
      if (params.expected_run_id === undefined) throw Error("补充须明确 expected_run_id；规划时传 null");
      const source = requirementSource(
        ctx.sessionManager,
        relayControlReady() && Boolean(getReviewRelayHandle()) && !internalTurnActive(ctx.sessionManager.getSessionId()),
        params.requirement,
      );
      delivery.rememberRequirement({
        goalId: params.goal_id,
        expectedRunId: params.expected_run_id,
        sourceKey: `requirement:${JSON.stringify([params.goal_id, source])}`,
        requirement: params.requirement,
      });
      const goal = delivery.applyRequirements(params.goal_id);
      return { content: [{ type: "text", text: "补充已绑定原目标并持久保存；执行退出后进入原目标验收，当前 worker 不会收到重复派单。" }], details: { goal } };
    },
  });

  registerGoalCancelTool(pi, {
    requireUser(ctx) {
      if (!background || !relayControlReady() || !getReviewRelayHandle() || internalTurnActive(ctx.sessionManager.getSessionId())) {
        throw Error("取消只能由已就绪主 Pi 的前台用户回合发起");
      }
      const entry = ctx.sessionManager.getBranch().filter((e) => e.type === "message" && e.message.role === "user").at(-1);
      const content = entry?.type === "message" && entry.message.role === "user" ? entry.message.content : undefined;
      const userText = typeof content === "string"
        ? content
        : Array.isArray(content)
          ? content.filter((c) => c.type === "text").map((c) => (c as { text: string }).text).join("\n")
          : "";
      if (!userText.trim()) throw Error("取消需要当前前台用户消息");
    },
    cancel: async (id) => (delivery.isHerdrGoal(id) ? await herdrGoals.cancel(id) : orchestrator.cancel(id)),
    after: () => browserLifecycle.tick(),
  });

  pi.registerTool({
    name: "delivery_goal_terminate",
    label: "Terminate Unproven Goal",
    description: "End a run whose worker exit can never be proven: verifies the recorded process identity is gone, refuses when any receipt exists or a process is still alive or its identity cannot be checked, records the findings as an audit record, and never fabricates an exit receipt or marks the goal successful.",
    parameters: Type.Object({ goal_id: Type.String({ minLength: 1 }), findings: Type.String({ minLength: 5 }) }),
    async execute(_id, params) {
      try {
        const goal = orchestrator.terminateUnproven(params.goal_id, params.findings);
        const text = `目标 ${goal.id} 已按“退出未证实”人工结束（状态 ${goal.status}）。未补造退出收据，也未标记成功；人工检查结论与进程身份核查已写入审计记录。`;
        return { content: [{ type: "text", text }], details: { message: text } };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { content: [{ type: "text", text: `未能结束：${message}` }], details: { message }, isError: true };
      }
    },
  });

  registerWorkbenchGoalTools(pi, goalToolDeps, "delivery");

  pi.registerTool({
    name: "delivery_goal_create",
    label: "Create Verifiable Delivery Goal",
    description: "有限执行目标的登记入口：保存标准后由 delivery_goal_execute 启动 Coder，统一由主 Agent 实际验收。新的普通后台任务默认走 delivery_task_dispatch（任务文件 + 一次性后台 runner），不要为同一任务同时使用两条路径。",
    parameters: Type.Object({
      title: Type.String({ minLength: 1 }),
      instruction: Type.String({ minLength: 1 }),
      acceptance: Type.Array(Type.Union([
        Type.String({ minLength: 1 }),
        Type.Object({
          id: Type.Optional(Type.String({ minLength: 1 })),
          text: Type.String({ minLength: 1 }),
          method: Type.String({ minLength: 1 }),
          required: Type.Optional(Type.Boolean()),
        }),
      ]), { minItems: 1 }),
      review_strategy: Type.Optional(Type.Literal("main-pi-review", { description: "新任务统一由主 Agent 实际验收。" })),
      review_reason: Type.Optional(Type.String({ minLength: 1, description: "可选的验收说明；不改变验收主体。" })),
      max_reworks: Type.Optional(Type.Integer({ minimum: 0, maximum: 5, description: "主 Agent 组织业务返工的上限；未指定时默认 2。用户明确指定时必须传入。" })),
      dispatch_mode: Type.Optional(Type.Union([Type.Literal("finite"), Type.Literal("herdr-direct")], { description: "派活方式；本工具默认 finite，显式 herdr-direct 须随后由 delivery_goal_execute 传 workspace 启动。创建后不可修改。" })),
      delivery_file_name: Type.Optional(Type.String({ minLength: 1, description: "需要作为 Telegram 文件附件投递时填写本次要生成的单个文件名，例如 report.md；未填写则只发送摘要文本。" })),
      report_format: Type.Optional(Type.Literal("mobile-html", { description: "报告采用手机可读 HTML；未指定文件名时使用 report.html，未配置发布渠道则作为附件交付。" })),
      page_delivery: Type.Optional(Type.Object({
        destination: Type.String({ minLength: 1 }),
        visibility: Type.Union([Type.Literal("private"), Type.Literal("public")]),
      }, { description: "仅在用户已授权目的地及访问范围、且本地已配置该渠道时使用。不能把私密任务默认公开。" })),
    }),
    async execute(_toolCallId, params) {
      // schema 之外仍拒绝旧模型调用，不能静默把专审请求解释成另一份任务。
      if (params.review_strategy && params.review_strategy !== "main-pi-review") throw Error("新任务统一由主 Agent 验收");
      if (background) anchors.releaseResolved(delivery);
      if (params.report_format && params.delivery_file_name && !params.delivery_file_name.toLowerCase().endsWith(".html")) {
        throw Error("手机 HTML 报告须使用 .html 交付文件名");
      }
      if (params.page_delivery) pageDestination(piDir, params.page_delivery);
      const goal = delivery.createGoal({
        title: params.title,
        instruction: params.instruction,
        acceptance: params.acceptance.map((item) => (typeof item === "string" ? { text: item } : item)),
        maxReworks: params.max_reworks,
        // 执行来源与验收主体分开：有限 runner 也统一交回主 Agent 验收。
        // 新后台任务的默认路径是任务文件 + delivery_task_dispatch（一次性后台 runner）；
        // 显式选择 herdr-direct 时不创建任务包，仍可由 delivery_goal_execute 传 workspace 启动。
        dispatchMode: params.dispatch_mode ?? "finite",
        deliveryFileName: params.delivery_file_name ?? (params.report_format || params.page_delivery ? "report.html" : undefined),
        pageDelivery: params.page_delivery,
        reviewStrategy: "main-pi-review",
        reviewReason: params.review_reason,
      });
      const text = `目标已登记：${goal.id}\n状态：${goal.status}\n验收标准：\n${goal.acceptance.map((item, i) => `${i + 1}. ${item.text}`).join("\n")}\n\n主 Agent 根据当前讨论调用执行工具继续；用户可用 /startgoal ${goal.id} 手动接管。`;
      return { content: [{ type: "text", text }], details: { goal } };
    },
  });
}

/** 注册旧版 Herdr 委派与 Relay 观测工具。 */
export function registerLegacyHerdrTools(deps: LegacyWriteToolsDeps): void {
  const { pi, piDir, background, delivery, herdr, herdrGoals, delegations, relayInbox, getReviewRelayHandle } = deps;

  pi.registerTool({
    name: "herdr_agents",
    label: "Herdr Agents",
    description: "List agents currently managed and recognized by Herdr.",
    parameters: Type.Object({}),
    async execute() {
      const agents = await herdr.listAgents();
      return {
        content: [{ type: "text", text: formatAgents(agents) }],
        details: { agents },
      };
    },
  });

  pi.registerTool({
    name: "herdr_delegate",
    label: "Delegate to Herdr Agent",
    description: "Send a task to an existing named Herdr agent, wait for it to settle, and record the result.",
    parameters: Type.Object({
      target: Type.String({ description: "Herdr agent name or pane id" }),
      prompt: Type.String({ minLength: 1, description: "Self-contained task for the target agent" }),
      timeout_seconds: Type.Optional(Type.Integer({ minimum: 10, maximum: 1800 })),
    }),
    async execute(_toolCallId, params) {
      try {
        if (background) {
          if (!relayControlReady() || !getReviewRelayHandle()) throw Error("可信主验收入口未激活，不能提交后台委派");
          const { goal, delegation } = await herdrGoals.submit({ target: params.target, prompt: params.prompt });
          const text = `目标 ${goal.id} / run ${goal.activeRunId ?? "-"} / 委派 ${delegation.id} [${delegation.submitState}]；${delegation.submitState === "rejected" ? "明确未提交，修复后显式重试" : delegation.submitState === "unknown" ? "提交未知，不重发" : "已接受提交，等待主 Agent 按标准验收"}。`;
          return { content: [{ type: "text", text }], details: { message: text } };
        }
        throw Error("辅助实例不能另行派单；请由主工作台统一登记、排队和验收");
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          content: [{ type: "text", text: `委派失败：${message}` }],
          details: { message },
          isError: true,
        };
      }
    },
  });

  pi.registerTool({
    name: "herdr_task_handoff",
    label: "Hand off a Herdr Agent session",
    description: "只在用户明确要求接手或交回具名 Herdr 会话时调用。交回前须确认 Agent 已空闲且还是该 run 的原会话。",
    parameters: Type.Object({
      goal_id: Type.String({ minLength: 1 }),
      action: Type.Union([Type.Literal("take"), Type.Literal("return")]),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      try {
        if (!background || !relayControlReady() || !getReviewRelayHandle() || internalTurnActive(ctx.sessionManager.getSessionId())) {
          throw Error("接手或交回需要在主 Pi 的用户回合明确发起");
        }
        const result = await herdrGoals.handoff(params.goal_id, params.action);
        const message = params.action === "take"
          ? `窗格 ${result.paneId} 的当前 run 已交给你。操作完后等 Agent 空闲，再说「交回主 Pi」。`
          : `窗格 ${result.paneId} 的当前 run 已交回主 Pi，后台会按该轮结果收据接续。`;
        return { content: [{ type: "text", text: message }], details: result };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { content: [{ type: "text", text: message }], details: { message }, isError: true };
      }
    },
  });

  pi.registerTool({
    name: "herdr_delegate_async",
    label: "Delegate Asynchronously to a Herdr Agent",
    description:
      "把任务异步提交给一个已就绪的 Herdr Agent 并立即返回，不等待完成。返回委派 ID 与提交状态：confirmed（已接受）、unknown（可能已提交，响应丢失，不重发）、rejected（可证明未提交）。需可信控制运行时完整加载才启用自动回流。同一 pane 不允许两个活跃委派。报告类任务默认按页面链接交付：填写 report_format=mobile-html 与 page_delivery，最终 HTML 核对通过后才发链接。",
    parameters: Type.Object({
      target: Type.String({ description: "Herdr agent name or pane id" }),
      prompt: Type.String({ minLength: 1, description: "自包含的任务说明" }),
      result_path: Type.Optional(Type.String({ description: "可选：助手应发布结果信封的绝对路径；省略时系统为本次委派生成隔离路径。" })),
      acceptance: Type.Optional(Type.String({ description: "验收要求摘要" })),
      criteria: Type.Optional(Type.Array(Type.Object({
        id: Type.Optional(Type.String({ minLength: 1 })),
        text: Type.String({ minLength: 1 }),
        method: Type.Optional(Type.String({ minLength: 1 })),
        required: Type.Optional(Type.Boolean()),
      }), { minItems: 1 })),
      workspace: Type.Optional(Type.String({ description: "任务项目绝对目录；省略时核对目标 Agent 的 cwd" })),
      max_reworks: Type.Optional(Type.Integer({ minimum: 0, maximum: 5 })),
      delivery_file_name: Type.Optional(Type.String({ minLength: 1 })),
      report_format: Type.Optional(Type.Literal("mobile-html", { description: "报告采用手机可读 HTML；未指定 delivery_file_name 时使用 report.html。" })),
      page_delivery: Type.Optional(Type.Object({
        destination: Type.String({ minLength: 1 }),
        visibility: Type.Union([Type.Literal("private"), Type.Literal("public")]),
      }, { description: "报告默认按页面链接交付时填写，须与本地已授权渠道一致；不能把私密任务默认公开。" })),
      goal_id: Type.Optional(Type.String({ description: "父目标关联。仍创建新的委派目标，不能用来继续或补充原任务；原任务补充使用 delivery_goal_amend。" })),
    }),
    async execute(_toolCallId, params) {
      try {
        if (!relayControlReady()) throw Error("可信控制运行时未完整加载，异步自动跟进未启用");
        if (!background) throw Error("辅助会话不能承担主 Agent 的后台协调");
        if (params.goal_id) delivery.getGoal(params.goal_id);
        if (!background || !getReviewRelayHandle()) throw Error("主 Agent 的可信验收回流未激活");
        if (params.report_format && params.delivery_file_name && !params.delivery_file_name.toLowerCase().endsWith(".html")) {
          throw Error("手机 HTML 报告须使用 .html 交付文件名");
        }
        // 登记前先核对渠道，缺配置或未授权时明确失败，不先建一个投不出去的目标。
        if (params.page_delivery) pageDestination(piDir, params.page_delivery);
        const { goal, delegation: record } = await herdrGoals.submit({
          ...(params.criteria ? { criteria: params.criteria } : {}),
          ...(params.workspace ? { workspace: params.workspace } : {}),
          ...(params.max_reworks === undefined ? {} : { maxReworks: params.max_reworks }),
          ...(params.delivery_file_name || params.report_format || params.page_delivery ? { deliveryFileName: params.delivery_file_name ?? "report.html" } : {}),
          ...(params.page_delivery ? { pageDelivery: params.page_delivery } : {}),
          target: params.target,
          prompt: params.prompt,
          ...(params.result_path ? { resultPath: params.result_path } : {}),
          ...(params.acceptance ? { acceptance: params.acceptance } : {}),
          ...(params.goal_id ? { goalId: params.goal_id } : {}),
        });
        const state = record.submitState === "rejected"
          ? "明确未提交，修复就绪或准备问题后显式重试"
          : record.submitState === "unknown"
            ? "可能已提交，保留不确定性，不重发"
            : "已接受提交，等待主 Agent 实际验收与真实投递";
        const message = `目标 ${goal.id} / run ${goal.activeRunId ?? "-"} / 委派 ${record.id} [${record.submitState}] pane=${record.paneId ?? "-"}；${state}。`;
        return { content: [{ type: "text", text: message }], details: { message } };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { content: [{ type: "text", text: `异步委派失败：${message}` }], details: { message }, isError: true };
      }
    },
  });

  pi.registerTool({
    name: "delegation_observe",
    label: "Observe an Async Delegation",
    description:
      "从外部核对一次异步委派：读取助手状态与结果信封，必要时产生回流事件。不重新派单，不凭 Herdr idle/done 认定完成；done 而没有有效结果只产生异常观察。",
    parameters: Type.Object({ delegation_id: Type.String({ minLength: 1 }) }),
    async execute(_toolCallId, params) {
      try {
        const outcome = herdrGoals.ownsDelegation(params.delegation_id)
          ? await herdrGoals.reconcile(delegations.get(params.delegation_id).goalId!)
          : await observeDelegation(herdr, delegations, relayInbox, params.delegation_id);
        const text = JSON.stringify(outcome);
        return { content: [{ type: "text", text }], details: { message: text } };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { content: [{ type: "text", text: `核对失败：${message}` }], details: { message }, isError: true };
      }
    },
  });

  pi.registerTool({
    name: "relay_status",
    label: "Relay Inbox Status",
    description: "查看回流事件的计数（待处理/已入队/已消费/已处置/已过期/需人工）与最近事件。",
    parameters: Type.Object({}),
    async execute() {
      const counts = relayInbox.counts();
      const recent = relayInbox.recent(8);
      return { content: [{ type: "text", text: JSON.stringify({ counts, recent }, null, 2) }], details: { counts, recent } };
    },
  });
}

/** 注册旧版一次性定时任务查询/取消工具（纯提醒仍由 reminder_* 工具单独提供）。 */
export function registerLegacyScheduleTools(
  pi: ExtensionAPI,
  delivery: DeliveryProtocol,
  goalEvents: GoalEvents,
): void {
  pi.registerTool({
    name: "task_schedule_list",
    label: "List Scheduled Tasks",
    description: "查询一次性安排、绝对执行时间、关联目标和 Run ID、验收结果、通知回执。dispatched 仅表示已触发，不等于执行完成。",
    parameters: Type.Object({}),
    async execute() {
      const schedules = delivery.schedules().map((s) => ({
        ...s,
        due_at_utc: new Date(s.due_ms).toISOString(),
        goal: delivery.getGoal(s.goal_id),
        notifications: goalEvents.status(s.goal_id),
      }));
      return { content: [{ type: "text", text: JSON.stringify(schedules, null, 2) }], details: { schedules } };
    },
  });

  pi.registerTool({
    name: "task_schedule_cancel",
    label: "Cancel Pending Schedule",
    description: "取消尚未触发的一次性安排。已触发的任务使用 delivery_goal_cancel 停止，不混淆两种操作。",
    parameters: Type.Object({ schedule_id: Type.String({ minLength: 1 }) }),
    async execute(_id, p) {
      const schedule = delivery.cancelSchedule(p.schedule_id);
      return { content: [{ type: "text", text: JSON.stringify(schedule) }], details: { schedule } };
    },
  });
}
