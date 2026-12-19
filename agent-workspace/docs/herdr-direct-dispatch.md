# 后台任务派发

来源：Joye 的公开 [herdr-workflow](https://github.com/joyehuang/skills/blob/master/personal/herdr-workflow/SKILL.md)（固定 blob `708484bb23b45a6b576d508260585491dc4ab3ef`，原文在 `.pi-agent-joye/skills/work-pi-delegation/references/joye-herdr-workflow.md`）提供「主 Agent 组织任务 → 独立 Worker 实现 → 主 Agent 验收 → 真实交付」的分工。上游后来在 `joyehuang/pi-agent-config` 的 `task_protocol.py` 改为 runner + 不可变 `result.json` 契约；本版 herdr-direct 新目标按这一代实现，不再依赖常驻 Agent 的 `agent prompt` 与自述式 DONE/结果信封。并发上限、排队策略、worktree 基线与投递规则属于本地新增，不宣称上游已有。

## 默认路径

省略 `worker_kind` 的任务默认启动独立后台监督器。需要在会话里查看、补指令或接手时，可选择具名 Herdr Worker（`worker_kind=codex` 或 `claude`）。派发入口要求主实例的可信验收回流已就绪，只有具名 Worker 要求主实例处于 Herdr 内。

新后台任务：

1. 主 Agent 判断前台/后台；后台先给出目标与可核对的验收标准，授权明确就同轮提交。
2. 写自包含 UTF-8 JSON 任务文件（背景、范围、产物、验收标准、项目目录、已确认事实与未确定事项）。
3. 调用 `delivery_task_dispatch`（参数只有任务文件绝对路径）。
4. 确认提交或排队后结束本轮，不 `--wait`、不 sleep、不轮询。

工具内部按固定顺序完成：

| 步骤 | 实现 | 证据 |
|---|---|---|
| 源目录预检 | `inspectTaskSource`（路径、脏工作树、base_ref） | 新任务预检失败不固定任务包，可补基线后用同一 task_id 提交；启动时再次核对 |
| 任务身份 | `parseTaskFile` + `delivery_task_files`（task_id + 内容哈希） | 同 task_id 同内容只对应一个目标；已固定内容漂移拒绝 |
| 工作树 | `TaskWorkspaces.prepare`（Git worktree，固定基线） | `workspace-registry.db` 记录源目录、基线提交、分支、目录 |
| 认领 | `DeliveryProtocol.startRun(goal, 'pi-runner', ...)`，与容量检查、删除排队行同一事务 | `delivery_runs.runner_started_at` / `launch_command_hash` |
| 启动 | `EvidenceRunner.launch` 默认独立派生 `run-supervisor.mjs` | `request.json`、`supervisor.json`；显式 Herdr 宿主额外写入窗格及 admission 记录 |
| 执行 | 监督器启动一次性 Pi worker，写 `baseline.json`、`process.json`、`stdout/stderr.log`、`attempts.json` | 进程 PID/创建时间、退出码、信号、尝试次数 |
| 结果 | 监督器校验业务 JSON 与产物后写不可变 `result.json`；`GoalMonitor` 读取收据 | `result.json`、`drift.json`、`run_submitted` / `run_attention_required` 事件 |

任务文件可选 `page_delivery`（`{destination, visibility}`，只写本地已授权的渠道）：报告类任务登记时就固定页面渠道，投递阶段发核对过的 HTTPS 链接；不填则仍按 `delivery_file_name` 附件交付。字段形状与 `.html` 文件名在 `parseTaskFile` 校验，渠道授权在登记时由 `pageDestination` 核对。

为兼容历史记录，任务文件登记的 `dispatch_mode` 仍为 `herdr-direct`。一次性任务没有 `herdr_goal_bindings` 行，因此 `isHerdrGoal()` 为 false，后续按有限 pi-runner 目标的取消、恢复、主验收与投递协议处理。

## 三方职责

- **主 Agent**：分类、任务文件、派发、验收（`goal_review_begin/submit`）、返工判定、真实投递核对、长期记忆。不做实现，不用 pane 的 idle/done、进程退出或 worker 自述当完成证据。
- **一次性 Worker**（监督器启动的有限 Pi 进程）：只实现任务；结果必须写入本轮 `coder-result.json`，满足 `result-contract.mjs` 的字段、身份、产物变化与交付文件约束。不加载主实例后台服务，不写验收结论。
- **后台观察器**（GoalMonitor + GoalReviewRelay + RelayInbox）：只观察、恢复与投递事件。对没有绑定的 herdr-direct 目标调用 `HerdrGoals.reconcile`；只有 `result.json` 成功收据才提交为 `executed`，随后产生 `goal-review` 可信事件。主实例忙时事件持久保留，空闲后接回。

## 结果判定

成功必须同时满足：

1. `result.json` 的 `taskId` / `runId` / `phase` 与本轮一致，且带回的 `startedAt` 与 `startRun` 登记的认领时间一致（升级前的旧格式收据没有该字段，仍按身份与唯一目录核对）；
2. `reason === 'goal_complete'`、`exitCode === 0`、`error` 为空，且存在进程出生身份；
3. 业务对象 `reason === 'goal_complete'`，`summary`、`artifacts`、`checks` 与收据一致；
4. 产物真实存在、在本轮工作区内、相对 `baseline.json` 有内容变化，且声明了交付文件时恰好一份同名产物；
5. 本目录没有 `cancel.json`。

退出码 0、stdout 非空、报告文件存在、pane 显示 done、Herdr `agent_status` 都不能单独证明成功。`result.json` 以排他写创建，后续核对不覆盖旧收据。

## 多任务、并发与等待

- 独立任务可并行；执行容量由 `execution.maxConcurrent`（`config/workbench.json`）约束，运行中、验收中、待核对和取消中的运行都占名额。
- 同一项目目录不允许两个运行并行修改（目录包含关系也拒绝）。
- 容量满时不创建工作区/pane：登记 `herdr` 队列并返回 `queued`；`startRun` 在同一事务里删除队列行，所以恢复后只派一次。
- 同项目并行修改各有独立 worktree，结果说明分支与基线，**不宣称自动合并**。

## 返工

- 主验收失败由主 Agent 提交 `goal_review_submit`（`passed=false` + 实际 evidence），目标进入 `rework` 或达到上限后 `blocked`。监控不自动派发业务返工：持久 `goal-closeout:<goalId>` 事件唤醒主 Pi，由其读取具体失败意见、组织完整返工说明，再调用 `task_run_record` 显式启动**新的** pi-runner run（新目录、新基线、新收据）。历史常驻目标沿原绑定；其他有限目标使用 `delivery_goal_execute`，不改换执行来源。
- 接续事件绑定当前 run 和验收记录哈希；重复检查、重启和 accepted → delivered 不产生第二次收尾事件。换 run 或取消后旧事件失效。事件处理本身仍需主 Pi 核对已有动作及回执，不能把事件幂等当作外部操作可安全重放的证明。
- 未知、额度、启动与通信故障不算业务返工，也不消耗 `max_reworks`。
- 同一目标已有活动 run 时，`task_run_record` 仍要求目标处于 planning/rework，不能凭旧收据重发。

## 取消、未知与重启

- 取消：`/cancelgoal` 对没有绑定的 herdr-direct 目标调用 `GoalOrchestrator.cancel`，写入本阶段目录的 `cancel.json`。`reconcile` 只有在收据带真实退出证据（整数退出码或信号）时才确认 `cancelled`；没有收据就保持 `cancelling`。迟到的成功结果不会进入验收或投递。
- 启动响应丢失：`launch` 抛错或超时后保留 run 与 `needs_reconciliation`，不重发；监督器之后写出的迟到收据仍可按原 run 核对。
- 启动前失败（`reason=preflight_error`、`launchAttempted=false`、身份与退出码均为空）：保留原收据，把 run 标记 `interrupted`、目标回到 `rework`，由显式重试换出新 run；不计业务返工。
- 超时收据是退出事实而非成功收据。监控按统一评估核对 worker、监督器与直接子进程的停止证明：都已证实退出且续作预算充足时，生成 `goal-recovery` 持久事件交可信主 Agent 核查；主 Agent 用 `goal_recovery_submit` 登记 `continue` 后，后台在原目标、原工作区启动新 run（`origin=infrastructure`，不占业务返工次数），旧 run 的收据与阶段文件保持不变。停止未证实、预算耗尽或存在未对账的外部副作用时只说明缺项，不自动重跑。
- 其他运行失败、契约失败：标记 `needs_reconciliation`，保留失败类别与处置说明，等人工核查；不自动重跑。
- 主实例重启：`GoalMonitor.tick` 从持久 run、`result.json` 与排队行重新对账；重复 tick、崩溃重启都不会启动第二个 runner。
- 监督器自身被杀且没有收据：`reconcile` 在 `running` 状态下核对 `supervisor.json` 的进程身份（PID + 创建时间）；证明已退出时登记 `run_attention_required` 并把目标置为 `needs_reconciliation`，不自动重发。Herdr 宿主还会用 `host-started.json` 的 supervisor PID 覆盖 `supervisor.json` 尚未落盘的启动窗口；监督器仍存活或身份无法核实则保持 `running`。detached 宿主没有 `host-started.json`，只依赖 `supervisor.json`。

## 验收与投递

- 只认 `goal_review_begin` 领取的逐项证据；`executed`、`accepted`、`delivered` 三个状态分别核对。
- 没有真实投递回执时停在 `accepted`，不冒充 `delivered`。
- 新 Git run 在协议接收执行证据时保存 `sourceSnapshot={commit,tree,files}`，文件项记录实际内容 hash 和 mode。领取、提交验收与确认投递时复核；源码变化使旧验收失效，不计业务返工；领取前失效可沿显式恢复核对原收据及原执行者已退出后进入 rework，再显式启动新 run，不自动重跑。历史收据不补造身份，非 Git 结果仍需人工核对源码。此快照是本地补强，不宣称 Joye 通用协议已有该能力。
- baseline/artifact 不再整棵排除 `.pi-agent-joye`：Git 受控安全源码可纳入；新增文件限已有受控源码区域的非 ignored 代码/Markdown。凭据、本机配置、数据库、会话、运行目录、依赖和递归 worktrees 继续排除；不跟随产物链接读取外部文件。
- 验收通过也产生 `goal-closeout`：主 Pi 核对并继续用户已授权的合入、安装、加载、真实服务验证与生产观察；上线前复核精确源码身份和部署计划，空闲窗口受管重载。缺授权、凭据或范围排除时说明具体阻塞。`accepted` / `delivered` 不证明功能已安装或生效。
- 派发失败返回 taskId、已登记的 goalId/runId、失败阶段与恢复说明。已登记任务包不可覆盖；有 run 先对账，无 run 按返回说明补执行基线，不换 task_id 重派。

## 与旧路径的关系

| 入口 | 用途 | 说明 |
|---|---|---|
| `delivery_task_dispatch`（默认） | 新后台任务 | 任务文件 + 一次性后台 runner，或显式指定的具名 Worker |
| `task_run_record` | planning/rework 显式重试 | 新目标启动新 runner；历史绑定目标复用原 Worker |
| `herdr_delegate_async` | 用户明确指定的常驻 Herdr Agent | 历史委派契约，不创建 worktree |
| `delivery_goal_create` + `delivery_goal_execute` | 有限 runner 的主 Agent 验收目标 | 所有新目标固定主验收；历史策略只读归一，不启动验收进程 |
| 已有 `herdr_goal_bindings` 的目标 | 历史 herdr-direct | 仍走常驻 Agent + 结果信封；不迁移、不重跑 |

Herdr 0.9.0 的 `agent list/get` 不返回 `agent_session`，会阻塞常驻 Agent 的会话身份检查；一次性后台 runner 无需 Herdr 服务或 `agent_session`。

## 验证

`tests/herdr-direct.test.ts`（模拟 runner、临时 SQLite、临时 git 仓库）覆盖：派发即返回、两任务并行不串线、容量等待只派一次、收据驱动自动回流、主验收失败后换新 run、启动响应丢失不重派、无收据不按 pane 推断完成、取消与迟到结果竞态、启动前失败保留收据、失败收据只告警一次、历史绑定目标不切换路径、旧专审策略在登记前拒绝。
`tests/herdr-goals.test.ts` 保留常驻 Agent 历史协议的回归；`tests/runner-host-policy.test.ts` 覆盖 Herdr 宿主/监督器的启动、准入与拒绝路径；`tests/task-file.test.ts` 覆盖任务文件解析、路径边界、agent 名派生与登记幂等。

其中一条用例用真实 `EvidenceRunner` 的 detached 宿主启动临时 finite worker，实际经过 `run-supervisor.mjs` 写出收据后再提交，验证宿主/监督器/收据链路；另覆盖收据认领时间错配不提交、修正后可继续对账，以及监督器已退出且无收据时只登记待核对、仍存活时保持等待。这些测试不调用真实模型、真实 Herdr 或 Telegram；真实 Herdr 托管、主验收与 Telegram 送达需另行验证。

## 激活与回退

- 源码在 `<WORK_PI_ROOT>/agent-workspace`；`config/workbench.json` 的 `execution.defaultDispatchMode=herdr-direct` 表示新任务默认走任务文件派发（提示与 `/goal` 入口据此生成）。一次性 runner 默认使用 detached 宿主，显式设置 `PI_AGENT_RUNNER_HOST=herdr` 可恢复有限 runner 的窗格托管。
- 加载：主 Pi 空闲且无运行中任务时 `/reload`（重启则用 `./run-pi.joye.ps1` 等既有启动脚本）。扩展重载只改变进程内实现，不影响已有目标的 run 与收据。
- 回退：`config/workbench.json` 改回 `"defaultDispatchMode": "finite"`，新后台任务恢复有限 Coder 说明；已登记的 herdr-direct 目标仍按本协议对账/验收，不回滚成 finite 运行（避免重复执行）。
- 任务文件、worktree 与历史绑定都持久保存；回退不删除 `delivery_task_files`、`herdr_goal_bindings` 和 worktree。

## 未完成、不可承诺

- 真实模型驱动的 Worker 交互质量、长时间多轮返工、Herdr 崩溃后的 pane 回收未实测。
- 监督器在写出 `supervisor.json` 之前的极短窗口被杀、且 detached 宿主没有 `host-started.json` 时，没有进程身份可核对，目标保持 `running`；worker 与监督器同时失联时只登记待核对，不自动重跑。
- 关闭主 Pi 期间队列保留但不会接续；监控在进程内运行，没有独立守护进程。
- 不自动合并分支、不自动归档 worktree（需 `delivery_workspace_archive` 显式确认终态）。
