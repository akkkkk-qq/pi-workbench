# 入口、恢复与来源

按当前问题读取对应一节；普通派发沿 SKILL.md 的正常流程执行。

## 无任务文件工具

1. 核对当前会话实际注册的 `delivery_goal_create` 和 `delivery_goal_execute` 参数及可用能力。
2. 用 `delivery_goal_create` 登记 `title`、自包含 `instruction`、带 `text` / `method` 的 `acceptance`，以及需要的 `delivery_file_name`、`max_reworks`、验收策略。
3. 所有新任务固定 `main-pi-review`。不创建 `independent-reviewer`，不调用已停用的 `goal_review_upgrade`；主验收能力未就绪时报告具体缺口，不降级。
4. 用返回的 `goal_id` 调用 `delivery_goal_execute`，传入实际项目绝对目录 `workspace`；按当前工具要求提供其他参数。不要照搬其他版本的参数、模型或执行方式。
5. 保存返回状态。当前版本可能使用有限 runner 或已登记的常驻 Herdr 助手，以工具定义与当前目标绑定为准；没有就绪助手或可信回流时报告具体缺口，不自行降级验收。

报告可使用 `report_format: "mobile-html"`、`delivery_file_name: "report.html"`；页面链接另需已配置且已授权的 `page_delivery`。这些字段是否可用以当前工具定义为准。

已有目标先查 `delivery_goal_status`，不因缺少新入口重新登记目标。任务文件工具存在但派发出错时，也不能将另一入口当作重试方式。历史专审目标读取时归一为主验收，按原收据核对；不迁移历史数据、不改写原策略字段或收据。

## 已有目标、需求变更与返工

- 用户询问进度或要求继续：定位原 goal/run，调用 `delivery_goal_status`，读取当前状态、验收及投递证据。排队、运行中或结果未知时不重复派发。
- 用户补充需求：先用 `coordination_anchor(action=note)` 记录，再用 `delivery_goal_amend` 排入后续执行/验收；验收中的标准变更用 `goal_review_revise` 保存新版本。保留完整新标准和原因，执行中不覆盖原标准，也不向正在运行的 worker 私自注入修改。
- 业务验收未通过：`goal_review_submit` 保存实际失败证据并登记有限返工，不自动再派。主 Agent 在持久 `goal-closeout` 事件中读取失败证据、组织要求，再沿原入口启动新 run：herdr-direct 使用 `task_run_record`，其他目标使用 `delivery_goal_execute`；不需要用户逐轮手工派单，也不手工启动第二条执行链。
- 检查条件不足：保留未知。条件恢复后按当前工具提示使用 `goal_review_retry` 等合法动作；不能以额度、启动或通信失败消耗业务返工。
- `task_run_record` 仅在工具实际提供、目标允许 planning/rework 显式重试时使用。它不是成功后任意续接新阶段的入口；紧密相关步骤应在首次任务包中写完整。
- 验收通过：主 Agent 在接续事件中核对已有授权的合入、安装、加载和真实服务。上线前复核验收源码身份与部署计划，主实例空闲且无在途任务时安排受管重载；缺少授权或条件时保留具体阻塞，`accepted` / `delivered` 不证明功能已生效。

## 取消、未知与重启

- 用户要求取消时使用 `delivery_goal_cancel`，核对目标和 run；取消请求不等于进程已退出，迟到结果也不能覆盖取消事实。
- `delivery_goal_recover` 用原 run 的收据对账。缺收据、进程身份不明或启动响应丢失时保留未知，不按 pane 状态、时间经过或重复提示推断成功。
- 执行超时且旧执行已核实停止时，后台生成 `goal-recovery` 事件交给主 Agent 核查：`goal_recovery_begin` 读取证据，`goal_recovery_submit` 提交 continue / wait / escalate；续作 run 不占业务返工次数，取消优先，外部副作用未确认时不自动重跑。
- 没有任何退出收据、进程已核实停止且满足终止关卡时，才用 `delivery_goal_terminate` 人工结束并写入检查结论；不得手写状态或伪造收据。
- 重启后沿持久目标与事件接续，不另建目标、不重放历史通知、不删除旧收据。
- `accepted` 但无投递回执时，说明“验收通过，送达未确认”。上传或 Telegram 回执未知时先核对原对象/消息，不自动重传。
- 不直接编辑状态数据库或把状态手写成 `accepted` / `delivered`。
- 新 Git 执行证据保存源码 commit/tree 与实际文件快照，领取、提交验收及确认投递前复核。源码变化使旧验收失效，不消耗业务返工次数；历史无快照收据不能补造身份。会写文件的检查在临时副本进行。

## 手动 Herdr

仅在用户明确要求手动终端或 Agent 控制时读取官方 `herdr` skill（本机在 `.pi-agent-joye/skills/herdr/SKILL.md`，内容与 `herdr --skill` 输出一致）。官方技能不可用时报告缺口，不能把本地任务协调说明当成完整 CLI 手册。

核对 `HERDR_ENV=1`、调用者会话、目标 pane/agent 与实际工具返回的 ID。Windows 使用 PowerShell 和 `ConvertFrom-Json`；复杂任务说明先写文件，后台操作保持 `--no-focus`。当前 CLI 的 `--help` 是命令语法依据。

不要照抄上游 Bash、jq、nohup、macOS 私有目录或 launchd 命令。正式任务由运行时准备工作区和证据链，不另用 `agent start/prompt` 派发同一目标。官方 skill 不授予外部发送、模型切换、权限放宽或控制其他会话的授权。

## 来源与适配边界

上游：[joyehuang/skills — personal/herdr-workflow/SKILL.md](https://github.com/joyehuang/skills/blob/master/personal/herdr-workflow/SKILL.md)。本地保留的[原文](joye-herdr-workflow.md)对应 blob `0fad2831eb98da4896122be368b9c9f66b0ff8a2`（上游提交 `74b23ba9`，2026-09-18；2026-11-21 已核对）。核对移植来源或流程差异时再读原文，不要求每个任务先加载全文。

该版上游把后台任务、执行器、任务协议和 skill 分开描述，并说明实际派发可能走 headless `codex exec` 而非 Herdr pane；本地的 dispatch、runner、验收和投递仍以当前工作台实现为准，按上文核对，不照搬原文的 `task_protocol.py` 路径与参数。

沿用上游的前后台分类、主 Agent / worker 分工、文件化交接、按证据验收、有限返工与 HTML 链接交付。Windows 工具入口、独立工作区管理及本地执行/验收/投递协议属于本地适配与新增实现，不将上游产品描述当成本地实现证据。

原文中的 `task_protocol.py`、私有目录、守护进程与 CLI 示例属于其原环境。当前工作台使用已注册的 delivery、review 和 Relay 入口，不另启上游任务账本；原文示例中的模型和权限参数不构成本地默认配置。
