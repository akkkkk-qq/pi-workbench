# 从一个任务读懂 work-pi

源码核对日期：2026-10-05。面向第一次系统学习 Agent 的项目维护者。

先读本文第 1～4 节，再做 [第一个 eval 练习](learning-first-eval.md)。第一轮只需要理解一条任务流程，不用读完整个仓库。

本文以有限执行目标为例。仓库当前的简单派发路径请从[开发导航](README.md)进入。运行中的主 Pi 可能尚未重载本地源码。

## 1. 先认识三种角色

**模型**根据提示和上下文决定说什么、调用什么工具。例如，把“给我做份报告”整理成任务说明与验收要求。

**Agent**是模型加上工具与持续执行的循环。主 Pi 可以查询任务、委派助手；Coder 可以编辑文件；主 Agent 可以检查产物。这里的“独立验收”指验收由主 Agent 在另一回合按持久标准实际检查，不另起验收进程，也不表示它不会犯错。

**工作台程序（Harness）**负责模型之外的执行条件：启动进程、保存状态、核对文件、安排恢复、发送消息。模型说“完成”是一段输出，程序还要核对证据。

Pi 提供基础 Agent 运行时；本仓库在 Joye 公开的部分配置、扩展和补丁基础上做 Windows 适配，并增加本地交付与管理能力。不要把本仓库全部逻辑归为上游源码。

## 2. 仓库只先看这几处

| 位置 | 你来这里找什么 |
|---|---|
| [src/index.ts](../src/index.ts) | 扩展如何组装命令、工具与后台服务 |
| [goal-commands.ts](../src/channels/telegram/goal-commands.ts) | Telegram 如何接收目标、查状态、请求恢复与投递 |
| [src/goal-orchestrator.ts](../src/goal-orchestrator.ts) | Coder → Reviewer → 有限返工的执行顺序 |
| [src/delivery-protocol.ts](../src/delivery-protocol.ts) | 哪些证据允许任务变成下一状态；SQLite 保存什么 |
| [src/evidence-runner.ts](../src/evidence-runner.ts) | 请求如何交给真实进程，返回收据如何检查 |
| [src/telegram-document-delivery.ts](../src/telegram-document-delivery.ts) | 已验收文件如何发送，什么叫发送结果未知 |
| [tests/delivery-protocol.test.ts](../tests/delivery-protocol.test.ts) | 用短例子学习状态之间不能混淆的规则 |

外围模块按需阅读：`launcher/` 管启动；`.pi-agent-joye/extensions/` 管记忆等本地扩展；`patches/` 管配套补丁；博客等目录是任务产物项目。安装包、缓存、真实会话和备份不是这次入门阅读的起点。

启动时，[run-pi-joye.ps1](../../run-pi-joye.ps1) 通过已有解析器确定唯一 Pi 运行时，初始化环境、设置主实例角色，并在受管模式下启动 [pi-supervisor.mjs](../src/pi-supervisor.mjs)。Pi 加载本扩展时，`index.ts` 的 `agentWorkspace` / `initialize` 建立存储、工具、命令与后台观察。配置详情见 [运行时说明](../../README-pi-runtime.md)。

## 3. 跟一份报告走完整条交付流程

阅读示例：“在指定练习目录生成 study-report.md，列出三条学习要点，验收后以附件发给我。”这是解释用的输入，本轮没有执行。

```mermaid
flowchart TD
  A[用户提出要求] --> B[主 Pi 整理验收要求并选择有限执行路径]
  B --> C[delivery_goal_create 保存 planning 目标]
  C --> D[用户启动 /startgoal]
  D --> E[模型调用 delivery_goal_execute]
  E --> F[Coder 生成文件与执行收据]
  F --> G[主 Agent 领取并实际验收]
  G -->|通过| H[accepted 已验收]
  G -->|不通过且可返工| F
  G -->|超过返工上限| I[blocked 等待决定]
  H --> J[投递器核对文件并发送]
  J -->|取得有效消息回执| K[delivered 已送达]
```

图只画正常路径与业务返工。模型额度不足、进程故障、取消、未知投递另有处理，不应套入“验收失败”分支。

### 第一步：收到要求，还没有开始干活

在 [goal-commands.ts](../src/channels/telegram/goal-commands.ts) 搜索 `name: "goal"`。`ctx.enqueuePrompt` 把需求交给主 Pi。收到命令时还不能认定已经创建目标或启动执行器。

在 [index.ts](../src/index.ts) 搜索 `name: "delivery_goal_create"`。开放旧版写入工具时，这个工具接收标题、任务说明、验收标准和可选交付文件名，调用 `DeliveryProtocol.createGoal` 写入数据库，目标为 `planning`。

理解要点：**命令**是用户入口，**工具**是模型可选择调用的函数。提示里要求调用工具，不等于模型实际调用成功；评估模型时要看工具轨迹和结果。

### 第二步：一次目标可以有多次运行

在 [goal-commands.ts](../src/channels/telegram/goal-commands.ts) 查找 `startgoal`，在 [workbench-goal-tools.ts](../src/workbench-goal-tools.ts) 查找 `delivery_goal_execute`。对于尚未启动的有限执行目标，命令解析目标和目录，再要求模型调用执行工具。已有运行先对账。

目标（goal）保存“最终要什么”；运行（run）保存“这一次具体怎么执行”。返工会有新的 run，历史证据仍保留。源码默认目录及显式传入目录的差异在这里可见；本文没有新增目录绑定功能。

`execute` 领取执行权，检查状态和工作目录，再调用 `startRun`。目录、run ID 和执行状态先保存，随后启动实际执行。

### 第三步：生成文件和退出收据

`GoalOrchestrator.request` 生成 Coder 提示和结果格式要求；`EvidenceRunner.run` 写入 `request.json` / `prompt.txt`，启动 [run-supervisor.mjs](../src/run-supervisor.mjs)。

监督器持有 worker 子进程，记录进程身份、退出情况、文件变化等证据。`workerArgs` 使用 `--print --no-extensions --no-session` 启动有限生命周期的 Pi；这条交付路径的 Coder/Reviewer 不通过 Herdr 常驻 pane 运行。

注意两个文件的责任不同：

- `coder-result.json`：Coder 写的业务清单，说明它认为做了什么。
- `result.json`：监督器生成的运行收据，包含实际退出和产物等证据。

`EvidenceRunner.read` 核对 task/run/phase、退出证据、取消标记和产物哈希。退出码 0 或 Coder 自述都不足以代替这些检查。哈希是文件内容的指纹，用来判断之后的文件是否还是当时那一份。

### 第四步：让 Reviewer 独立检查

`submitCoder` 将结果提交给协议；`review` 启动另一次 Reviewer 执行。Reviewer 应实际读取文件、核对验收要求并运行适用检查，不能只照抄 Coder 的结论。

`DeliveryProtocol.verify` 核对对应收据和交付文件要求后决定 `accepted`、`rework` 或 `blocked`。`execute` 的循环只在可继续的状态推进，因此业务返工有上限。

这就是测试和 eval 会相遇的地方：程序能检查“有没有对应的验收收据”，但 Reviewer 的检查是否充分，仍需要评价。结构正确的收据不保证报告内容有用。

### 第五步：验收通过后才进入投递

目标进入 `accepted` 后，投递逻辑见 [goal-delivery.ts](../src/goal-delivery.ts) 的 `deliverGoal`。投递领取和结果保存在 [goal-events.ts](../src/goal-events.ts)，用于处理重复请求与不确定结果。

文件交付进入 `sendVerifiedTelegramDocument`：再次核对内容哈希和大小，发送附件，校验 Telegram 返回的消息 ID、文件名和大小，再调用 `confirmDelivery` 记为 `delivered`。

如果远端可能收到、但本地没有拿到可靠回执，就保持“不确定”，不盲目重发。`delivered` 证明系统取得了发送回执，不证明用户已经打开文件或对内容满意。

后台 [GoalMonitor](../src/goal-monitor.ts) 也会观察目标并按证据恢复或投递。它和前台共享协议与领取规则，不以“后台看到进程闲了”替代验收。

## 4. 只记住这张状态表

| 状态 | 目前能确认什么 | 还不能说什么 |
|---|---|---|
| planning | 目标已登记 | 已经执行 |
| running | 当前运行已经开始 | 已生成合格产物 |
| executed | 执行结果已按协议提交 | 独立验收通过 |
| verifying | 正在独立验收 | 结果一定合格 |
| accepted | 独立验收与协议检查通过 | 已经送到用户手里 |
| delivered | 取得符合协议的投递回执 | 用户已阅读、满意 |
| rework / blocked | 需返工，或需人工决定 | 可以无限重试 |
| needs_reconciliation / cancelling | 有待核对的执行或退出事实 | 已失败、已停止、可以安全重跑 |

当前状态以任务数据库、当前 run 收据和产物证据共同核对。历史聊天、recap 和记忆只提供线索。

## 5. 第二条流程：Herdr 助手为什么能自动叫回主 Pi

等读懂交付流程后，再看这一条：

```text
herdr_delegate_async
  → coordinator.ts / delegateAsync：提交给已有 Herdr 助手
  → 助手发布带版本和产物哈希的结果信封
  → observeDelegation：核对结果、登记持久事件
  → relay.ts：在符合所有权和空闲条件时触发主 Pi 回合
  → 主 Pi 核对结果并通过 task_event_finish 留下处理记录
```

入口分别见 [coordinator.ts](../src/coordinator.ts)、[delegation.ts](../src/delegation.ts)、[relay.ts](../src/relay.ts)、[relay-inbox.ts](../src/relay-inbox.ts)。配套握手位于 [internal-control.ts](../src/internal-control.ts)。

`confirmed` 表示委派提交被接受；`handled` 表示事件已有持久处置。它们均不能直接替代交付目标的 `accepted` 或 `delivered`。普通 `/delegate` 又使用 `TaskCoordinator` / `WorkStore`，其等待返回状态同样不构成独立验收。

阅读旧文档时注意：[工作台 README](../README.md) 前段仍有交付目标经 Herdr 创建 Coder/Reviewer 的历史描述，后段说明有限 Runner。当前这两条源码路径应分开理解。本文没有覆盖修改正在开发的 README。

## 6. 之后再读什么

- 要看“它为什么记得我”：读 [记忆说明](../../.pi-agent-joye/README-memory.md)。`memory-inject` 在模型回答前召回；`mem0-autosediment` 在回合结束时筛选稳定事实。两者不拥有任务完成状态。
- 要看“手机显示为什么和真实进度不同”：读 [status.ts](../src/status.ts) 与 [展示说明](../README-presentation.md)。展示读取状态，不创造执行或投递证据。
- 要看“重启后怎么办”：读 `GoalMonitor`、`GoalOrchestrator.recover` 和 [运行时说明](../../README-pi-runtime.md)。主 Pi 监督器和任务 worker 监督器承担不同职责。
- 要看“邮箱如何接入”：读 [邮件说明](../README-mail.md)。邮件是另一类输入，先掌握任务流程再展开。

## 7. 三个学习检查

1. 从 `/goal` 找到第一次数据库写入。预期能解释为什么登记成功不等于启动了 Coder。
2. 阅读 `delivery-protocol.test.ts` 的 `requires acceptance and separates execution, verification, and delivery`。预期能指出执行、验收、投递需要不同证据。
3. 完成 [第一个 eval](learning-first-eval.md)。预期得到逐案例的实际回答与评分，而不是一句“模型看起来不错”。

本轮无需改代码。以后改了工作台代码，在 `agent-workspace/` 运行 `npm run check`；测试使用现有隔离入口。不要通过修改生产数据库来学习状态转换。
