# Pi Agent Workspace

<!-- memory-fact: delivery.review-policy = main-pi-review -->

查找功能请先看[开发导航](docs/README.md)。按 [派发配置](../config/workbench.json) 区分当前的简单派发与交付目标协议。

一个基于 Pi、Herdr 和 `@llblab/pi-telegram` 的手机 Agent 工作台扩展，目标覆盖工作台任务交付、多 Agent 协作、长期协作记忆、邮件/外部事件、主动提醒与人工接管（不纳入 Personal IP Agent / 个人知识分身）。

---

## 主入口与普通交互实例

- 直接输入 `pi` 默认仅加载工具，不启动 Watchdog、目标恢复/投递、定时任务、委派对账、Relay 或邮件同步定时器。
- Telegram 主实例通过根目录 `run-pi-joye.ps1`（或兼容入口 `run-pi.ps1`）启动；脚本仅在本次调用期间设置 `PI_AGENT_WORKSPACE_ROLE=main`，退出时恢复环境。不要将该变量写入 Windows 用户环境，也不要同时启动多个主入口。从主进程派生的启用扩展的 Pi 必须清除或覆盖该变量。
- 主实例默认经 `agent-workspace/src/pi-supervisor.mjs` 启动（Telegram `/new`、`/restart`、`/pi_status` 依赖它持有子进程；见 [Telegram 会话控制](README-pi-control.md)）；`-Interactive` 与 `PI_AGENT_PI_SUPERVISOR=off` 保持直接启动行为。
- 经 Bootstrap 启动时，工作台扩展每 2 秒向 Launcher 发布实例绑定健康回执（区分 factory 初始化、session 就绪、失败与关闭，过期保留未知）；runtime control 仅证明同进程同 session 的 Telegram Relay 所有权，不证明网络可达或业务验收。见 [Bootstrap](../launcher/README.md)。
- 扩展与源码升级需在**无正在执行任务的空闲窗口**执行 `/reload` 或重启主实例才会生效。

---

## 可核验交付协议

### 状态机与职责边界

协议持久化区分执行、主 Agent 验收与真实投递：

`planning → running → executed → verifying → accepted → delivered`

- 验收失败进入 `rework`（`delivery_goal_create` 可设 `max_reworks` 0–5，默认 2；未启动的 `planning` 目标可通过 `setPlanningReworkLimit` 调整）；超过上限进入 `blocked` 由人工决定。
- 异常中断、超时、缺收据或产物变更进入 `needs_reconciliation`；取消确认前为 `cancelling`，证实退出后进入 `cancelled`；人工核实进程已退出且无收据时经 `/terminategoal` 进入 `abandoned`。
- **统一主 Agent 验收（`main-pi-review`）**：所有新目标与历史目标读取统一走主 Agent 验收（历史专审字段只读归一，不改写旧收据；不再启动独立 Reviewer 进程）。`goal_review_begin` 领取证据与验收 token，`goal_review_submit` 提交 `passed` + `evidence` 文件（兼容旧 `items` 格式）；`unknown` 不计返工，核对后用 `goal_review_retry` 重试；需求变更用 `goal_review_revise` 升级标准版本并失效旧 token。
- 协议代码由 [delivery-protocol.ts](src/delivery-protocol.ts) 作为统一门面（唯一持有 SQLite 连接与 `BEGIN IMMEDIATE` 写事务），内部按子域拆分为 `src/delivery/{types,context,schema,evidence,schedules,capacity,review,recovery}.ts`。

### 执行宿主与任务文件派发

- 普通后台任务通过自包含任务文件与 `delivery_task_dispatch` 登记目标、创建独立 Git worktree，默认由独立后台进程运行 `run-supervisor.mjs` 启动有限生命周期 Pi worker（角色 worker、`--no-extensions`，保留 MCP）。
- 任务文件可指定 `"worker_kind": "codex"` 或 `"worker_kind": "claude"` 使用具名 Herdr 会话；省略时默认一次性 Pi runner。`PI_AGENT_RUNNER_HOST` 未设置时默认 `herdr`（隔离测试可显式 `detached`）。
- 证据目录：`<PI_CODING_AGENT_DIR>/delivery-goals/<goal>/<run>/coder/`，结果通过临时文件 fsync 后硬链接原子发布为不可变 `result.json`（须带回 `startRun` 认领时间）。Herdr `idle/done` 或 worker 自述均不代替真实收据与业务验收。
- 执行者如实声明无法完成（`{"reason":"error"|"read_error"|"http_error"|"time_budget"|"page_budget"|"budget_exhausted", ...}`）记为 `worker_declined` 进入 `needs_reconciliation`，不判格式错误、不自动重跑。
- 细节见 [工作流](README-workflow.md) 与 [后台任务派发](docs/herdr-direct-dispatch.md)。

### 源码快照核验与投递防重边界

- 新 Git 执行提交时保存源码快照（[run-files.mjs](src/run-files.mjs)），并在验收与投递前后复核；同步 `gitSourceSnapshot` 与非阻塞异步 `gitSourceSnapshotAsync` 均合并冗余 Git 调用并缓存父目录符号链接检查，且耗时核验移出 SQLite `BEGIN IMMEDIATE` 写事务。
- **投递阶段分离与防重（[goal-delivery.ts](src/goal-delivery.ts)、[goal-events.ts](src/goal-events.ts)）**：
  1. **页面预检与发布（仅 `pageDelivery`）**：此时 Telegram `goal_outbox` 保持 `pending`（不提前进入 `sending`），页面发布账本（`page_publications`）独立记账。预检、数据库初始化或发布失败记为 `failed` 并阻止自动重跑；若进程在 PUT 在途骤停，重启后凭 `intent` 状态走只读 `GET` 对账，不重复上传。
  2. **Telegram 发送前核验**：每次发网前（含页面上传回读完成后）执行完整异步源码与产物核验；可证明未发出的前置失败（产物缺失/篡改、文件不可读、配置/目标不可用、明确拒绝）落 `failed`，允许人工 `/delivergoal` 修复后补发并重新核验。
  3. **Telegram 发送与确认送达**：紧邻发网前原子领取 `sending` 租约。收到有效回执后进入确认阶段，执行完整异步源码/产物复核并将 `delivery_goals` 置为 `delivered`；若发网期间租约恰好到期导致 outbox 暂标为 `unknown`，凭同一 `claim.token` 收敛为 `success` 保持两账本一致。一旦收到回执，确认阶段的任何异常均由阶段防线强制收口为 `unknown` 禁止重发。
- 文件投递须指定单个 `delivery_file_name`（≤ 20 MB，目标为 `telegram.json` 默认私聊）；未指定时发送文本摘要。

### 中断恢复、取消与后台对账

- 主 Pi 加载后立即对账并每 10 秒轮询；执行租约 60 秒到期、每 10 秒续期。
- 超时退出且已核实旧 worker/监督器/直接子进程均停止、无外部未对账副作用且续作额度未耗尽时，后台经可信 Relay 交主 Agent 只读核查（`goal_recovery_submit`：`continue` / `wait` / `escalate`）。基础设施续作记为 `origin=infrastructure`，不占用业务 `reworkCount`（新目标默认最多 2 次、累计附加时间不超过原预算 2 倍；旧目标默认 0 次）。
- `/cancelgoal <目标 ID>` 持久化取消并通知所属 supervisor 终止进程树；收据未证实退出时保持 `cancelling`。`delivery_goal_cancel` 仅接受当前用户完整发送的 `取消任务 <目标 ID>` 或 `/cancelgoal <目标 ID>`。
- `/terminategoal <目标 ID> <人工检查结论>`（`delivery_goal_terminate`）仅在无收据、无存活进程且身份核实已退出时置为 `abandoned`，绝不伪造 `result.json`。
- 异常关注通知在 `goal_outbox` 按 `(goal, run, status, issue)` 稳定去重，持续 30 分钟或 `blocked` 时提醒一次。

---

## 一次性纯提醒、持续跟进与外部事件

- **一次性纯提醒**：通过 `reminder_create` / `reminder_list` / `reminder_cancel` 管理（持久化于 `scheduled_reminders`，不创建交付目标）。主实例每 10 秒检查，离线恢复后在 `grace_seconds`（默认 300 秒）内补发一次，超时记 `skipped`；发送前先原子标 `unknown`，取得真实消息回执才记 `sent`，不自动重发。
- **持续跟进与授权执行**：主 Pi 在线且可信 Relay 激活时按时间或关联任务变化核对事项，无变化静默；自动执行须预先通过 `followup_execution_schedule` 保存绑定目标、条件与项目目录的一次性授权。
- **外部事件入口**：默认关闭，可选启动本机签名 Webhook 写入独立 SQLite 状态机；申请类与外部发布类事件只记录待审或通知，不自动批准或启动任务。公开页面首次核验后自动入账为保留来源事件。配置见 [外部事件入口](README-webhooks.md)。
- **网页交互与 ego 绑定**：网页任务使用 `ego-browser` skill；主实例清扫已确认终态且 `ownership=agent` 的关联空间，并在空间从 `agentDelegatedToUser` 交回 `agent` 时唤醒原任务（旧浏览器模块已冻结，历史说明见 [README-browser.md](README-browser.md)）。

---

## 主 Pi 持续协调（单助手闭环）

- 主 Pi 经 `herdr_delegate_async` 异步委派助手，结果由 `result-v<N>.json`（临时文件 fsync + 硬链接原子发布）写盘，后台对账生成 `relay_inbox` 持久事件（`pending → enqueued → consumed → handled`，另有 `expired` / `needs_attention`），并通过 `sendMessage({ triggerTurn: true })` 唤醒主 Pi 复核或返工。
- 提交与等待分离（`intent → confirmed | unknown | rejected`），`pane` 占用由数据库部分唯一索引保护且不因租约到期自动释放；用户输入优先，会话非空闲或静默窗口内暂缓注入。
- 新主实例后台 Herdr 委派与正式交付目标共用验收与投递门禁（见 [统一登记说明](docs/herdr-unified-goals.md)）。

---

## 任务总览与操作（`/workbench`）

总览复用现有任务库与交付协议，四段语义严格分开（每段最多 3 条，时间按 `Asia/Shanghai` 渲染）：

| 段 | 内容 | 判定依据 |
|---|---|---|
| ⏳ 待开始 | 已登记但尚未执行的交付目标 | `planning` |
| 🔵 正在做 | 执行/待验收/验收中/返工中目标，及排队/运行中的普通委派 | `running`/`executed`/`verifying`/`rework`；任务 `queued`/`running` |
| ⚠️ 需要我处理 | 等待人工决定的目标与异常观察，附该状态实际可用命令 | `blocked`/`needs_reconciliation`/`cancelling`，`run_attention_required` |
| ✅ 最近完成 | 验收通过的目标及真实送达状态 | `accepted`/`delivered` |

- **操作按钮**：`🚀 开始执行` 仅对无运行且无定时安排的 `planning` 目标显示（默认工作区 `<主 Pi 当前目录>/goal-workspaces/<目标 ID>`）；`📄 查看结果` 仅对已有产物证据的目标显示且严格只读。回调经桥接 section 授权 + 会话 token + 进程内去重 + SQLite 执行租约兜底。
- 详情见 [状态展示说明](README-presentation.md)。

---

## 常用命令

- Telegram 的 [`/goal <目标>` 处理器](src/channels/telegram/goal-commands.ts) 将需求提交给主 Pi。简单派发模式下提示主 Pi 调用 `dispatch`；交付目标模式下进入登记、验收与投递流程。
- Bot 菜单默认固定展示 `/start`、`/goal`、`/workbench`、`/work`、`/blocked`、`/density` 六个入口，其余命令（`/goalstatus`、`/startgoal`、`/recovergoal`、`/delivergoal`、`/cancelgoal`、`/terminategoal`、`/agents`、`/use`、`/say`、`/to`、`/delegate`、`/task`、`/reply`、`/keys`、`/cancel`、`/new`、`/restart`、`/pi_status`）可手动输入。
- 普通委派的 `succeeded` 仅表示 Herdr 等待已返回，不代表验收通过；`/keys` 只允许有限导航键，`/reply` 仅对 `blocked` 任务开放。

---

## 前置条件、安装与验证

### 前置条件

- Node.js 22.22.2+ / 24.15+ / 26+（评测依赖不接受 23、25 等奇数版本）
- Pi 0.84.4+、Herdr（位于 `PATH`）与 `@llblab/pi-telegram`
- Windows 下 Git bash 路径需在 Pi `settings.json` 明确配置 `shellPath`（如 `D:/Git/bin/bash.exe`），避免误触发 WSL 启动器。

### 安装与配置

将 Telegram 插件放在本扩展之前加载：

```json
{
  "packages": [
    "npm:@llblab/pi-telegram",
    "<WORK_PI_ROOT>/agent-workspace"
  ]
}
```

默认数据库位于 `~/.pi/agent/agent-workspace.db`（设置了 `PI_CODING_AGENT_DIR` 时跟随该目录，也可用 `PI_AGENT_WORKSPACE_DB` 覆盖）；Watchdog 间隔可用 `PI_AGENT_WORKSPACE_WATCHDOG_MS` 调整（最小 1000 ms）。

### 验证入口

```powershell
# 在 agent-workspace/ 目录下：工作台类型检查 + 记忆扩展类型检查 + 全量隔离测试
npm install
npm run check

# 可重复证据检查（隔离临时数据库 + 合成传输）
npm run evidence:check
```

- 核对本机真实 Pi 安装与会话控制时显式设置 `WORK_PI_REAL_TEST=1`。
- Windows CI（[.github/workflows/windows-check.yml](../.github/workflows/windows-check.yml)）除运行 `npm run check` 外，还通过原生 `node --test` 运行 `.pi-agent-joye/tests/` 记忆 TS 测试与 Python 检索测试。
- 隔离测试使用真实 Windows Node 子进程模拟有限 worker 与模拟传输，不调用真实模型或发送真实 Telegram 消息。
