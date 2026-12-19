# Telegram 会话控制（/new、/restart、/pi_status）

手机端远程新建会话与重启恢复。第一版只操作**主 Pi**，只在空闲时受理，失败或不确定时如实报错。

## 命令

| 命令 | 行为 |
| --- | --- |
| `/new` | 新建空白会话：不复制旧对话，旧会话文件保留；新会话使用新的会话 ID |
| `/restart` | 重启主 Pi，并用 `--session <精确会话文件>` 恢复操作前那一个会话与活动分支 |
| `/pi_status` | 当前会话（ID、分支、文件）、主实例与监督器、Telegram 目标、最近控制操作结果 |

三个命令通过桥接既有的 `registerTelegramCommand` 注册菜单。`/new`、`/restart` 的执行通过公开的 update handler 取得准确消息身份，核对当前 owner、profile 配置中的 botId/allowedUserId、私聊目标及执行代次后处理；没有消息身份的命令路径拒绝执行。辅助实例不能执行控制操作。

## 实现路径（为什么 /new 也走受管重启）

Pi 的 `newSession()` / `switchSession()` 只存在于**用户从终端触发的命令上下文**（`ExtensionCommandContext`）；Telegram 桥接给扩展的上下文只有 `name/args/reply/enqueuePrompt`，也没有按名字调用命令的入口。把某个命令上下文留到以后调用属于过期上下文，因此第一版不使用原生会话切换：

- `/new` = 受管重启，且**不传任何续接参数**（去掉 `--continue/-c/--resume/-r/--session/--session-id/--fork`，保留 `--session-dir` 等其它参数）；
- `/restart` = 受管重启 + `--session <提交时刻的精确会话文件>` + `--session-dir <原目录>`（不使用 `--continue` 猜"最近一次会话"）。

## 组成

- 启动链路：`run-pi-joye.ps1`（兼容入口 `run-pi.ps1`）在主实例模式下改为经 `src/pi-supervisor.mjs` 启动；运行时仍由 `resolve-pi-runtime.ps1` 解析，不引入第二套 Pi。`-Interactive` 与 `PI_AGENT_PI_SUPERVISOR=off` 走原直接启动。
- 监督器：只持有它自己派生的 Pi 子进程，审批单个控制操作，确认子进程退出后才拉起替代实例，并核对替代实例的就绪证据。
- 扩展侧：`src/pi-control.ts` 负责准入检查、两阶段提交（请求 → 监督器批准 → 提交并调用受支持的 `ctx.shutdown()` 优雅退出）、就绪证据与完成通知。
- 控制记录：`<PI_CODING_AGENT_DIR>/pi-control/`（`ops/<操作>/…` 单写者文件、`supervisors/`、`instances/`、`active.json`）；扩展与监督器共用 `src/pi-control-files.mjs` 这一份契约。

## 受理条件（任一不满足都会明确拒绝）

- 当前实例是主实例（`PI_AGENT_WORKSPACE_ROLE=main`），且由受管入口启动、监督器心跳正常；
- Telegram 桥接由本进程持有且为该会话的连接，目标私聊已确定；
- 空闲：无对话回合、无排队消息、无待派发、无压缩、队列计数为 0、没有进行中的控制操作；
- `/restart` 还需要当前会话已经有落盘文件（Pi 在出现第一条 assistant 消息前不创建会话文件，此时会拒绝并提示）；
- 当前连接目标包含 threadId 时默认拒绝（退出清理可能删除话题）；要启用需先在 `telegram.json` 设置 `threads.automaticCleanup: false`。共享 state.json 的 botThreadMode（包括 unknown）不作为本实例话题身份的证据。

忙碌时立即拒绝并提示稍后重试；不会无限等待，也不会中断正在运行的命令或工具。

## 消息归属与竞争边界

- 执行前在 `telegram-commands/` 独占登记 bot/profile/update/message 身份。同一消息重放时直接消费，不再次操作或重复回复；不同消息仍可发起新操作。登记后崩溃不会自动重做，用户可查 `/pi_status` 后发送新的命令。登记文件不能在运行期间清除，否则会丢失防重放依据。
- 等待受理回复完成后才允许提交退出；回复失败或执行代次失效则取消本次操作。

- 受理时要求完全空闲：切换前已接收但未处理的消息（若有）会导致拒绝，不会静默丢失或被带进新会话。
- 提交前会再做一次实时核查（空闲、Telegram 目标、话题防护）；期间出现新活动就取消操作并在 Telegram 报告，主实例不变。
- 提交（写 `commit.json`）与 `ctx.shutdown()` 之间不等待；此窗口内到达的消息由桥接的持久化入站日志（journal + 队列凭据）负责，与进程崩溃同一套恢复语义：重启后由新实例的桥接按既有恢复流程处理，不静默丢弃。
- 旧进程退出未确认时不会启动替代实例；超时记为 `exit_unconfirmed`，并在进程真正退出时按已提交的操作重启。
- 同一时间只允许一个控制操作（独占标记 + 监督器单飞）；重复请求被拒绝，不会产生多个会话或主实例。
- 旧请求不会在未来启动时重放：监督器启动时会把它标记为 `abandoned`；非本实例的请求一律不执行。

## 退出与保留语义（已核对）

- 退出走 `ctx.shutdown()`：会话正常收尾，桥接按退出流程挂起轮询；当前部署为非话题模式，不会删除任何话题。
- 工作目录、主实例角色与 Herdr pane 保持不变：监督器只是替换它自己的 Pi 子进程，pane 与其 shell 不动。
- 后台 runner（delivery Coder）由 `evidence-runner.ts` 以 `detached` 派生，主 Pi 退出不会连带终止；交付任务、收据与投递记录保留。
- 替代实例启动后桥接自动接管原 profile 与聊天目标；控制记录里会核对目标是否变化。

## 完成通知与就绪证据

- 操作完成与通知送达分开记录：`result.json`（监督器结算）与 `notice.json`（扩展送达）各自独立；通知失败只记录失败，绝不触发再次新建或重启。
- 替代实例在启动后写入 `ready.json`：实例 ID、pid、会话 ID/文件/分支、是否与预期一致、Telegram 是否已接管。监督器独立复核（会话 ID 必须符合预期：`/restart` 相同、`/new` 不同），只凭 PID 存在不算就绪。
- 迟到结果（因监督器重启等原因未送达的通知）由后续主实例补送，最多尝试 3 次。

## 首次激活（会替换日常主进程，必须先确认空闲）

1. 确认主 Pi 当前回合、工具及消息队列已结束。旧进程尚未加载扩展时没有 `/pi_status`；`/work`、`/blocked` 也不能单独证明主 Pi 空闲。
2. 在主 Pi 里完成手头对话后退出主 Pi（Ctrl+C 两次或 `/quit`），回到 Herdr pane 的 shell。
3. 在 `D:\Game\work-pi` 运行 `./run-pi.ps1`（或 `run-pi-joye.ps1`）。启动后应看到 `Supervised main instance (Telegram /new, /restart available when idle).`。
4. 手机发送 `/pi_status`：监督器一行应为 `pid=… 子实例匹配 心跳=…`；再次确认空闲后逐项实测 `/new`、`/restart`。

无法确认空闲时不要执行第 2 步：保留现有进程，能力保持"尚未激活"（旧入口启动的实例会在 `/pi_status` 里显示"监督器：未接入"，`/new`、`/restart` 均被拒绝）。

## 回滚

- 快速回滚单个实例：退出主 Pi 后以 `$env:PI_AGENT_PI_SUPERVISOR="off"` 运行 `run-pi.ps1`，即恢复旧的直接启动行为（`/new`、`/restart` 随之不可用，`/pi_status` 仍可读）。
- 源码回滚应核对差异，只撤销本功能相关改动，保留文件中其它未提交工作。
- 控制记录位于 `<PI_CODING_AGENT_DIR>/pi-control/`，包含命令去重证据，应保留；不要在运行期间或仍有待处理入站记录时删除。

## 环境变量

生产不需要设置任何变量。以下仅用于隔离验证与排障：

- `PI_AGENT_PI_CONTROL_DIR`、`PI_AGENT_PI_INSTANCE_ID`、`PI_AGENT_PI_SUPERVISOR_PID`：由监督器注入给子进程，手工启动的 Pi 不设置即视为未受管。
- `PI_AGENT_PI_POLL_MS`、`PI_AGENT_PI_APPROVAL_TIMEOUT_MS`、`PI_AGENT_PI_READY_BRIDGE_WAIT_MS`：缩短等待的旋钮（隔离验证用）。
- `PI_AGENT_PI_CONTROL_SELFTEST=new|restart[,…]`：仅隔离验证使用，会话启动时自动发起一次控制操作；监督器拉起替代实例时消耗列表首项。生产环境从不设置。
- `PI_AGENT_PI_SUPERVISOR=off`：紧急回滚为直接启动。

## 验证与边界

已完成的验证（详见 [docs/pi-control-verification-2026-09-27.md](docs/pi-control-verification-2026-09-27.md)）：

- `npm run check`：类型检查 + 271 项测试（269 通过、2 项真实 Pi 验证默认跳过）。
- 监督器隔离集成测试（真实 Windows 子进程 + 假 Pi）：批准/拒绝、外实例请求、退出未确认后迟到重启、替代实例就绪前退出、监督器重启后旧请求作废、未提交超时、退出码传播。
- 扩展侧与协议单元测试：忙碌拒绝、监督器缺失/心跳超时、重复操作、话题防护、提交前核查竞争、就绪证据、通知送达/失败/迟到补送。
- 真实 Pi 隔离验证（`WORK_PI_REAL_TEST=1`，RPC + 本地模拟 provider、不加载 Telegram、不调用外部模型）：`/new` 会话 ID 变化且旧文件保留；`/restart` 恢复同一会话 ID、同一文件与同一活动分支并保留对话内容。

尚未验证（不得当作已通过）：

- 真实 Telegram 端到端（手机 → 桥接 → 命令 → 重启 → 通知）需要激活后单独实测并记录回执；
- 真实主实例在 TUI 下的切换与 Herdr pane 保持需要在激活时观察；
- 话题模式（Threaded Mode）下的行为未实测，第一版按拒绝处理。
