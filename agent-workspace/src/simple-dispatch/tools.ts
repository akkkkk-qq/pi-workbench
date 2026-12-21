/**
 * 极简派活的 Pi 工具注册子域（5 工具：worker_list / dispatch / worker_tell / task_status / task_finish）。
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import type { SimpleDispatcher } from "../simple-dispatch.ts";
import { formatSimpleTaskDetail, formatSimpleTasksList } from "./format.ts";
import { tailLines } from "./helpers.ts";

/** 注册极简 5 工具到 Pi。 */
export function registerSimpleDispatchTools(pi: ExtensionAPI, dispatcher: SimpleDispatcher): void {
  pi.registerTool({
    name: "worker_list",
    label: "查看 Herdr 助手",
    description: "列出 Herdr 里所有在线的 Agent（claude / codex / agy / pi 等）、状态、目录、paneId 以及当前绑定的派活任务与默认分配策略。",
    parameters: Type.Object({}),
    async execute() {
      const data = await dispatcher.listWorkers();
      const lines = data.agents.length
        ? data.agents.map((a) => {
          const flags = [
            a.isSelf ? "主Pi(不可自派)" : "",
            a.taskId ? `任务:${a.taskId}(${a.taskStatus})` : "",
          ].filter(Boolean).join(" · ");
          return `- ${a.name} [${a.kind} · ${a.state}] pane=${a.paneId} cwd=${a.cwd}${flags ? ` (${flags})` : ""}`;
        })
        : ["当前 Herdr 中没有在线 Agent。"];
      lines.push(
        "",
        `默认分配：写代码 -> ${data.defaults.coding}，通用/调研 -> ${data.defaults.general}（回退：${data.defaults.fallback.join(" -> ")}）`,
      );
      return { content: [{ type: "text", text: lines.join("\n") }], details: data };
    },
  });

  pi.registerTool({
    name: "dispatch",
    label: "自动派活给执行助手",
    description: "【多步任务默认主入口】把写代码、改 bug、重构、调研、写报告、独立审计/构建等多步任务派给后台 Worker（claude / codex / agy / pi）异步执行，无需手写 JSON 任务文件，也无需用户提“Herdr”“派活”或指定 Agent 名称。你应根据任务本身自主决定两件事：1）执行模式 `mode`：一次性、边界清晰的任务默认 `headless`（零 Herdr Tab、跑完即销毁）；需要长期多轮迭代、边改边调或复用已有项目窗格的任务选 `interactive`（Herdr 常驻窗格）。2）执行代理 `worker`：按专长自主挑人——`claude`（复杂架构/多文件工程/深度排障）、`codex`（精准修改/严格测试/脚本/代码审查）、`agy`（资料调研/对比分析/文档与 HTML 报告）、`pi`（轻量化通用任务）；省略则按默认路由并自动回退。底层自动维护契约幂等、task/run 账本、租约与目录基线 SHA-256，完成后自动事件唤醒你验收。",
    parameters: Type.Object({
      task: Type.String({ minLength: 1, description: "清晰自包含的任务说明：目标、关键路径/背景、验收要求" }),
      title: Type.Optional(Type.String({ description: "简短任务标题（省略则取首行）" })),
      kind: Type.Optional(Type.Union([Type.Literal("coding"), Type.Literal("general")], {
        description: "任务大类：coding（代码/工程/脚本）或 general（调研/分析/文档/杂项）；省略 worker 时用于默认路由",
      })),
      worker: Type.Optional(Type.String({
        description: "可选：由你根据任务专长自主选择类型（claude / codex / agy / pi），或在需要延续上下文/用户点名时填已有 Herdr Agent 名称/paneId（填已有 Agent 自动走 interactive）；省略则按 kind 默认路由",
      })),
      mode: Type.Optional(Type.Union([Type.Literal("headless"), Type.Literal("interactive")], {
        description: "可选：由你根据任务周期自主判断——headless（一次性无头进程，零 Herdr Tab，跑完即毁，适合脚本/单次调研/报告/审计/孤立修 bug）；interactive（Herdr 常驻窗格，适合长期项目多轮迭代、边改边调或需中途传话/审批）。省略时按 workbench.json 的 dispatch.defaultMode（当前默认 headless）。",
      })),
      cwd: Type.Optional(Type.String({ description: "项目或工作目录绝对路径（省略用当前目录或目标 Agent 目录）" })),
      worktree: Type.Optional(Type.Boolean({ description: "是否建独立 Git worktree（同仓库有并发任务时会自动开启，日常单任务默认 false）" })),
      acceptance: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { description: "可选：结构化验收要点列表（自动写入任务契约）" })),
      idempotency_key: Type.Optional(Type.String({ minLength: 1, description: "可选：外部幂等键，重复提交直接返回原任务不重派" })),
      deliver: Type.Optional(Type.Union([Type.Literal("text"), Type.Literal("file"), Type.Literal("html-link")], {
        description: "交付方式：text（默认文字汇报）、file（发 Telegram 附件）、html-link（发布手机可读 HTML 链接）",
      })),
      deliver_file: Type.Optional(Type.String({ description: "当 deliver 为 file 或 html-link 时的单个文件名（如 report.html）" })),
      max_reworks: Type.Optional(Type.Integer({ minimum: 0, maximum: 5, description: "验收未通过时的最大返工轮数（默认 2）" })),
    }),
    async execute(_id, p) {
      const result = await dispatcher.dispatch({
        task: p.task,
        title: p.title,
        kind: p.kind,
        worker: p.worker,
        mode: p.mode,
        cwd: p.cwd,
        worktree: p.worktree,
        acceptance: p.acceptance,
        idempotencyKey: p.idempotency_key,
        deliver: p.deliver,
        deliverFile: p.deliver_file,
        maxReworks: p.max_reworks,
      });
      const t = result.task;
      const run = result.run;
      const noteText = result.notes.length ? `\n备注：${result.notes.join("；")}` : "";
      const workerDesc = t.executionMode === "headless"
        ? `${t.workerName}（${t.workerKind} · 无头单次进程，零 Herdr Tab，跑完即毁）`
        : `${t.workerName}（${t.workerKind} · ${t.paneId}，${result.reusedWorker ? "复用已有窗格" : "新建独立 Tab"}）`;
      const text = [
        `${result.deduplicated ? "已复用已有任务" : "已派发任务"} ${t.id}${run ? `（run=${run.id}${run.baselineHash ? ` · 基线 ${run.baselineHash.slice(0, 10)}` : ""}）` : ""}：${t.title}`,
        `Worker：${workerDesc}`,
        `目录：${t.cwd}${t.branchName ? `（分支 ${t.branchName}）` : ""}`,
        `提示：已非阻塞提交，结束本轮即可；Worker 停下后会自动计算新鲜产物哈希并唤醒你验收。${noteText}`,
      ].join("\n");
      return { content: [{ type: "text", text }], details: result };
    },
  });

  pi.registerTool({
    name: "worker_tell",
    label: "向助手传话或按键",
    description: "中途给正在跑、弹窗卡住或刚停下的 Worker 补充说明、回答问题、发按键，或传 interrupt=true 先打断当前跑偏输出再改方向。",
    parameters: Type.Object({
      task_id: Type.Optional(Type.String({ description: "任务 ID（如 t-a1b2c3d4，可只写前缀）" })),
      worker: Type.Optional(Type.String({ description: "或者直接传 Herdr Agent 名称 / paneId" })),
      message: Type.Optional(Type.String({ description: "要发给 Worker 的补充说明、回答或新指令" })),
      keys: Type.Optional(Type.Array(Type.String(), { description: "可选按键序列，如 [\"down\", \"enter\"]、[\"esc\"]、[\"y\", \"enter\"]" })),
      interrupt: Type.Optional(Type.Boolean({ description: "Worker 正在运行时，传 true 先发 esc 打断再发送新消息" })),
    }),
    async execute(_id, p) {
      const result = await dispatcher.tell({
        taskId: p.task_id,
        worker: p.worker,
        message: p.message,
        keys: p.keys,
        interrupt: p.interrupt,
      });
      const text = [
        `已处理 ${result.target}（${result.paneId}）：${result.action}${result.task ? `；任务 ${result.task.id} 已回到 running` : ""}`,
        result.screenTail ? `\n--- 当前屏幕末尾 ---\n${result.screenTail}` : "",
      ].filter(Boolean).join("\n");
      return { content: [{ type: "text", text }], details: result };
    },
  });

  pi.registerTool({
    name: "task_status",
    label: "查看派活任务、产物哈希与屏幕",
    description: "不传 task_id 时列出近期派活任务；传入 task_id 时查看任务与当前 Run 状态、自动算出的新鲜产物及 SHA-256 清单、以及 Herdr 窗格最新屏幕输出。",
    parameters: Type.Object({
      task_id: Type.Optional(Type.String({ description: "任务 ID 或前缀；留空列出最近任务" })),
      read_screen: Type.Optional(Type.Boolean({ description: "是否抓取 Herdr 窗格最新屏幕输出（默认 true）" })),
      lines: Type.Optional(Type.Integer({ minimum: 10, maximum: 500, description: "抓取屏幕行数（默认 80）" })),
    }),
    async execute(_id, p) {
      const data = await dispatcher.inspect(p.task_id, p.read_screen ?? true, p.lines ?? 80);
      if (data.tasks) {
        return { content: [{ type: "text", text: formatSimpleTasksList(data.tasks) }], details: data };
      }
      const liveState = data.liveAgent
        ? ("gone" in data.liveAgent ? `已离线：${data.liveAgent.error}` : data.liveAgent.state)
        : undefined;
      return {
        content: [{
          type: "text",
          text: formatSimpleTaskDetail(data.task!, liveState, data.screen, {
            activeRun: data.activeRun,
            freshArtifacts: data.freshArtifacts,
            lease: data.lease,
          }),
        }],
        details: data,
      };
    },
  });

  pi.registerTool({
    name: "task_finish",
    label: "验收、返工、取消或解卡",
    description: "对派活任务统一收口：accept（复核新鲜产物哈希、记录验收依据并按需交付文件/网页链接）、rework（新建独立返工 Run 并直接发到同一窗格）、cancel（中断取消，可选关新建窗格）、resume（异常/卡住或产物变动后一键刷新窗格与新鲜产物快照解卡）。",
    parameters: Type.Object({
      task_id: Type.String({ minLength: 1, description: "任务 ID 或前缀" }),
      action: Type.Union([
        Type.Literal("accept"),
        Type.Literal("rework"),
        Type.Literal("cancel"),
        Type.Literal("resume"),
      ]),
      summary: Type.Optional(Type.String({ description: "accept 时必填：简明验收结论；cancel 时可选取消原因" })),
      checks: Type.Optional(Type.String({ description: "accept 时必填：你实际检查了什么（读了哪些文件、跑了什么命令/测试与结果）" })),
      feedback: Type.Optional(Type.String({ description: "rework 时必填：具体未通过项与修改要求" })),
      artifact_path: Type.Optional(Type.String({ description: "deliver 为 file 或 html-link 时要投递的产物路径（可省略以自动查找 cwd/deliver_file）" })),
      notify_user: Type.Optional(Type.Boolean({ description: "accept 普通文字任务时是否主动推 Telegram（后台唤醒回合默认 true，前台回合默认 false）" })),
      close_pane: Type.Optional(Type.Boolean({ description: "cancel 时是否关闭本次新建的 Herdr 窗格（绝不关闭复用的已有窗格）" })),
      force: Type.Optional(Type.Boolean({ description: "rework 超出返工上限后，用户明确同意继续时传 true" })),
    }),
    async execute(_id, p) {
      const result = await dispatcher.finish({
        taskId: p.task_id,
        action: p.action,
        summary: p.summary,
        checks: p.checks,
        feedback: p.feedback,
        artifactPath: p.artifact_path,
        notifyUser: p.notify_user,
        closePane: p.close_pane,
        force: p.force,
      });
      const text = result.screen
        ? `${result.message}\n\n--- 窗格近期输出 ---\n${tailLines(result.screen, 30)}`
        : result.message;
      return { content: [{ type: "text", text }], details: result };
    },
  });
}
