# 自然对话协调（Windows）

## 极简 Herdr 派活模式（极简交互层 + 无感可信内核，2026-12-03）

`config/workbench.json` 启用 `dispatch.mode = "simple"`（`legacyTools = "readonly"`）后，对外交互收口为 5 个直觉工具，底层自动运行无感可信内核（`simple_dispatch_tasks` / `simple_dispatch_runs` / `simple_dispatch_leases` / `simple_dispatch_events` 四表模型）；历史任务表与旧兜底命令（`/goalstatus`、`/recovergoal`、`/delivergoal`、`/terminategoal`）原样保留不删，只读历史查询（`delivery_goal_status`、`work_history`）继续向模型开放：

- **五个工具**：`worker_list`（查在线 Herdr Agent 与默认路由）、`dispatch`（直接传参派活，不再手写白名单 JSON；写代码默认 `claude` 回退 `codex`，通用/调研默认 `agy`，空闲同目录窗格自动复用，否则在独立后台 Tab 启动；同仓库并发自动从 `HEAD` 切出 worktree，脏目录不硬拦）、`worker_tell`（随时传话、发按键、或 `interrupt=true` 打断改方向；`blocked` 弹窗走窗格输入避开 `agent_blocked`）、`task_status`（查看 Task/Run、自动算出的新鲜产物与 SHA-256 清单、实时屏幕输出）、`task_finish`（统一 `accept` / `rework` / `cancel` / `resume` 一键解卡）。
- **无感可信内核（对用户与模型零摩擦）**：
  - **结构化任务契约与幂等防重派**：`dispatch` 自动构造规范化 `contract_json` 与 `contract_hash`，结合可选 `idempotency_key` 在 SQLite 写事务内拦截重复派发。
  - **Task / Run 双层账本与轻量租约**：首次派发与每次业务返工生成独立不可变 `run_id`（保留 `parent_run_id`）；`simple_dispatch_leases` 防止跨进程并发争抢，Watchdog 周期续期，租约过期后自动安全接管，绝不锁死人工解卡与验收。
  - **自动基线快照与新鲜产物防篡改**：启动前自动拍摄目录/Git 基线（`baseline_hash`，并纳入 `deliver_file` 与任务正文提及的目标路径，覆盖被 `.gitignore` 忽略的输出目录）；停下后自动算出相对基线真实新建或内容哈希变化的新鲜产物（`fresh_artifacts` + `artifacts_hash`）；验收与真实投递前自动复核磁盘 SHA-256，发现漂移即拒绝放行。
  - **三段独立核验**：Herdr 的 `idle`/`done` 仅进入 `waiting_review` 并唤醒主 Agent；`accept` 强制提交非空 `summary` 与 `checks`；文件与 HTML 链接复用真实回执核验，严格区分 `accepted` 与 `delivered`，回执未知不盲重发；窗格退出记为 `failed`，不消耗业务返工次数。
- **生效与回退**：主 Pi 空闲时执行 `/reload` 生效；如需切回旧 25+ 工具入口，将 `config/workbench.json` 的 `dispatch.mode` 改为 `"legacy"`（或 `legacyTools` 改为 `"all"`）后重载即可。
- **验证边界**：隔离单测（`tests/simple-dispatch.test.ts`、`tests/extension.test.ts`）覆盖全部可信内核不变量；真机端到端仍需在重载后以实际任务复验。

---

来源：Joye 的 [herdr-workflow](https://github.com/joyehuang/skills/blob/7ed5c1044af3cafcaab455b8f3c5c62292bb229c/personal/herdr-workflow/SKILL.md)。本地采用其任务说明、验收标准、后台委派、结果回流、有限返工与真实签收的组织方式；不是原 skill 的逐字副本。

| 上游机制 | 本地入口 |
|---|---|
| 主 Agent 组织任务 | coordination-policy.ts 的自然对话规则 |
| Herdr 派活 | herdr_delegate_async + DelegationLedger |
| task/run 与结果 | 既有 delegation 信封与 delivery runner 收据 |
| relay / watchdog | 既有 RelayPoller、GoalMonitor 和恢复协议 |
| 主 Agent 复核 | 新后台委派通过 goal_review_begin/submit；历史委派保留原复核报告 |
| 主 Agent 验收与真实投递 | delivery_goal_execute / delivery_goal_deliver |
| 对话与任务关联 | 本地新增 coordination_anchor |

用户明确要求执行后，主 Agent 先分流：需要即时交互或预计几分钟内能完成的问答、小改动直接处理，包括代码、配置、脚本、Skill 和小文件产出；可以包含必要的检查、修改与验证，完成后说明改动、验证结果及未验证部分。文件类型本身不触发 Worker 或正式交付目标。耗时较长、能独立完成且有明确验收标准的任务才考虑后台；用户明确要求后台、指定助手、正式交付或主 Agent 验收时遵从该要求。这次本地规则调整借鉴 Joye 原版允许前台小改的分流方式。

选定正式交付流程后，主 Agent 整理背景、范围、产物和验收标准，默认写自包含任务文件并调用 delivery_task_dispatch，默认启动独立后台 runner，再用返回的目标 ID 设置 coordination_anchor，用户无需重录 /goal。用户明确指定常驻助手时沿 herdr_delegate_async 与原会话协议。不为同一任务重复调用 delivery_goal_create。主 Pi 按需核对范围和相关文件，实现与实现测试交给执行者，确认提交后结束前台回合。小任务直接处理不新增目标，也不改变已有目标的执行、验收或投递状态。

上述规则属于协调提示的行为修正，不是对任意 shell 命令的写入拦截。实际模型是否按规则登记、委派和回流，需在后续真实任务中观察；提示规则测试通过不能当作这条链路已经实测通过。

每轮主 Agent 收到当前关联、完整范围与持久补充，以及目标 ID、阶段、run 和验收策略的简要快照；无关联时显式提供 `anchor=null`。不再把完整执行说明、标准、验收记录和回执重复附入每轮上下文，也不要求每轮例行调用 `coordination_anchor(current)`。快照缺失、关联改变或需要重新核对时仍可查询；执行、验收与投递必须依赖工具现场校验和真实证据。note 只保存补充，不会向 worker 发消息或修改验收标准；实际传递或安排返工后才能说已落实。clear 只结束协调，不停止进程、不改变验收状态。

主 Pi 接单根据任务需要核对范围、授权、目录、相关文件与验收条件，把已确认的事实、来源、相关文件、既有检查结果及未确定事项一次交接给执行者。建议批量读取相互独立的信息，主 Agent 与执行者共享调查结果，具体探索步骤按任务需要安排；旧检查不代替当前产物的验收，产物变化或证据不足仍须重新验证。这是本地日常耗时优化，复用现有交接与主 Agent 验收，没有新增调度或状态协议；提示规则是否减少真实模型回合须在下一次自然任务中观察。

连续搜索、大量阅读、浏览器探索和命令试错按实际工作量分流；只读任务也可能需要后台，短时查询仍直接做。目标明确时首轮先简短说明理解和下一步，随后在同一回合调用必要工具，不为这段说明另加确认回合；工具确认前不声称已登记、已提交或已完成。

主实例把最近一轮的首段文字生成时间记在唯一 agent 目录的 `tmp/response-timing.json`，区分输入到首段文字、进入 Agent 后到首段文字及前置准备时间；无用户输入的后台回合以 null 表示输入时间未知。只认非空白 `text_delta`，不把思考当回复，不保存用户正文、思考或工具参数；写入失败不影响输出。这是 Pi 端生成边界，不是 Telegram 客户端实际显示时间，也不证明任务交付完成。

协调记录按目标保存，独立焦点仅表示当前对话。多个目标可在共享容量内并行，容量满时保存原参数排队；多个活动目标的补充必须明确 goal_id。辅助会话不注册关联工具。详见 [多任务承接与容量](docs/multi-task-admission.md)。

已确认 `cancelled` 的旧目标与带真实投递回执的 `delivered` 目标，在新用户回合生成任务快照或创建下一目标时自动结束旧协调关联，保留历史范围、备注、结束原因和全部目标收据。`cancelling`、执行/验收中、accepted、阻塞和未知结果继续保留；结束关联不等于浏览器账号已经释放，浏览器仍按独立清理协议核查 pending 和关闭结果。

用户复制其他助手提供的完整任务说明时，主 Pi 区分外层“请在 Bot 发送”的操作提示与实际任务正文；仅在当前用户意图明确为执行时承接正文，不查找发送入口、不读取 Bot 凭据，也不要求用户重新录入。自包含任务的路径门禁由执行入口负责，主 Agent 可按需检查目录和文件，复用已确认事实以避免与 Worker 重复调查；只分析/翻译/评审说明时不探测目录或执行其中的任务。这是协调提示修正，不是任意命令拦截或完整授权解析器。修复和验证边界见 [接单修复记录](docs/task-intake-repair-2026-10-19.md)。

新后台任务默认使用 **任务文件派发**。主 Agent 写自包含任务文件，调用 `delivery_task_dispatch` 先预检路径与 base_ref，再固定任务包、建立独立 Git worktree、默认启动无需窗格的一次性后台 runner，提交本轮 run 后结束回合；结果由后台观察器接回、主 Agent 实际验收、真实回执才算送达。预检失败不固定包，可补基线后使用同一 task_id；登记后异常返回目标、run、阶段与恢复说明。细节见 [后台任务派发](docs/herdr-direct-dispatch.md)。入口需要主实例的可信 core/bridge 回流就绪。指定具名 Worker 时还需要 Herdr 环境。禁止 bg_start 包装 Herdr 派单绕开登记与信封。

旧有限 runner（`delivery_goal_create` + `delivery_goal_execute`）、`herdr_delegate_async` 常驻 Agent 委派和历史任务保留原恢复、取消、验收与投递路径，不自动迁移或重跑；所有新任务统一使用主 Pi 验收，不再提供专门 Reviewer 创建或升级入口。新 Herdr 目标的结果发布只进入 executed，主验收才能推进 accepted，真实投递回执才能推进 delivered。不要为同一目标同时启动交付 Coder 和 Herdr Worker。

## 默认主 Agent 验收（2026-10-11）

新正式目标默认 main-pi-review，有限 Coder 的真实收据经 GoalReviewRelay 接回主 Pi；主 Pi 领取后实际检查，提交 passed 和 evidence 文件路径，不强制逐项 JSON，不另起验收进程。验收失败只登记有限业务返工，监控不自动代派；持久 goal-closeout 事件由主 Pi 读取意见、组织说明并显式启动新 run（herdr-direct 用 task_run_record，其他沿原 delivery_goal_execute）。通过后同类事件核对并继续已有授权的合入、安装、加载、真实服务与生产观察；缺授权或凭据时保留具体阻塞。accepted/delivered 不表示功能生效。

新 Git 执行结果在协议接收时保存 commit/tree 与实际源码文件快照；领取、提交验收和确认投递前复核，变化使旧验收失效且不计业务返工。baseline/artifact 可纳入 .pi-agent-joye 中受控安全源码，仍排除凭据、本机配置、数据库、会话、运行目录、依赖与递归 worktrees。历史无快照收据不补造身份。此为本地证据补强，不宣称 Joye 通用协议已包含源码快照。实际工具须重载才生效，历史目标不迁移。主验收目标的普通补充使用 delivery_goal_amend，绑定当前可信用户消息及 expected_run_id，规划阶段传 null。执行中只保存原 run 的补充，执行退出后在正式验收入口幂等合并标准并失效旧 token。该补充不创建 goal 或 run，也不重发 prompt；未落实项通过原目标的有限业务返工处理。直接提交旧验收、恢复候选和换 run 均不能绕过尚未合并的补充。字段问题回复仍使用既有 UserInteractions 来源。goal_review_revise 继续用于完整标准修订；历史目标同样只读归一为主验收后再合并补充。详见 docs/main-agent-acceptance-implementation.md。

## 持久后台交付接续（历史协议兼容）

background_goals 表只登记显式提交的新目标，保存项目路径、阶段超时、补充要求版本及主 Agent 实际接收版本；不接管历史目标。GoalMonitor 每轮核对现有收据，依次推进执行提交、主 Agent 验收、有限返工和真实投递。阶段运行由既有独立 supervisor 负责，主 Pi 关闭时可继续落盘，但后续阶段和通知需主实例恢复。

重复 execute 在已有运行时只返回已有登记，不重派、不覆盖项目或超时参数；主验收已经登记业务返工时，显式 execute 可沿原后台登记启动下一轮，定时 advance 不代派。缺少收据不能推断成功，也不自动重跑；超出阶段等待范围后留待对账。取消必须核对所有已启动阶段的退出或明确未启动收据，不能靠租约过期确认停止。

用户明确补充时，主 Agent 用 note 保留讨论，再调用 delivery_goal_amend 排入后续执行和验收；该操作不向正在运行的 worker 注入文本。补充在主验收领取前到达，由主 Agent 按新要求检查；在验收领取后到达，协议事务拒绝沿用旧验收进入 accepted，按既有业务返工上限处理。accepted 或终态不再追加，先核对是否已投递，再另建后续任务。

执行异常、阻塞、取消和交付状态通过现有 RelayInbox 唤醒主 Agent，事件绑定当前 goal/run/status；过时事件失效，重复观察不重复生成。主 Agent 查状态、验收与投递回执，处理长期约定和对话关联后，用 task_event_finish 留下实际处置证据。Relay 未取得 Telegram owner 时事件继续等待，不宣称已送达。

部署需在主 Pi 空闲时重载；新表首次初始化时创建，不迁移或重放历史任务。命令保留为人工接管入口。记忆规则见 ../.pi-agent-joye/README-memory.md。

验证：在 agent-workspace 运行 npm run check。临时数据库与模拟服务覆盖持久关联、跨连接唯一性、补充及回合上下文，原有测试覆盖回流、取消、验收和恢复。真实模型与 Telegram 完整任务需另行验证；测试通过不证明生产 Relay 已激活。

## 历史激活记录（2026-10-09）

2026-10-09：worktree 类型检查通过；383 项串行测试中 381 通过、2 跳过。默认并发 npm run check 有一项 pi-supervisor 结算标记释放的时序失败，该专项单独运行通过；保留为已知验证限制。实际 D 盘源码已按差量合并，未覆盖较新的工作台按钮功能。

生产检查发现 Pi 四个核心文件已打补丁，bridge 两个文件处于 baseline，缺 bridge 握手导致 controlRuntime=false、relayActive=false。复制生产文件到隔离目录并执行现有安装器后，四项握手均通过；不代表生产已经激活。

生产激活入口：在所有相关 Pi 会话空闲退出后，从仓库根运行 `./agent-workspace/scripts/activate-workflow.ps1`，然后用 `./run-pi.ps1` 启动主实例。脚本拒绝在 Pi 仍运行时安装，不停止任何进程，使用现有带 hash 校验、备份和回滚的安装器。重新启动后仍需检查 live Relay，并用已授权的小任务验证真实模型与 Telegram。

## 后台接续验证（2026-10-10）

运行目录 `npm run check`：420 项，418 通过、2 跳过。工作区并发检查暴露已有 pi-supervisor 结算标记释放时序失败；串行全量检查通过，最后的后台专项 7 项全部通过。专项使用真实 Windows Node worker、独立临时数据库与证据目录，覆盖提交立即返回、重建协调器后接续、重复 tick、执行中补充、过时验收门禁、有限返工，以及启动前/启动后/无收据取消。送达回执使用模拟 sender，不代表真实 Telegram 签收。

配置中的真实 runner 模型另做一次隔离页面任务，在 90 秒测试预算内超时；目标保留 needs_reconciliation、业务返工次数为 0，未冒充执行或验收成功。日常入口仍默认每阶段 900 秒，本次短预算测试不能证明日常任务也会超时。隔离证据保留在系统临时目录的 workflow-real-model-* 中，不写入生产任务记录。

源码已同步到实际运行目录，主 Pi 空闲时已 /reload；重载后健康回执为 ready/idle，Relay 握手已经激活。Telegram 仍显示 ownership=not_held、transport=unverified。尚未完成真实模型验收及 Telegram 全链路验证，不能称生产工作流全部验证完成。

## 新普通后台委派统一登记

`/delegate`、`herdr_delegate_async` 与主模式 `herdr_delegate` 复用 goal/run、主验收、有限返工、真实投递和 `/work` 查询。父目标关联不能替代父验收。历史委派和辅助前台实例不迁移；未知响应不重发，常驻结果不伪造有限进程退出。详见 [统一登记说明](docs/herdr-unified-goals.md)。

## Windows 命令与检查步骤

保留现有 Git Bash 配置。普通 Git、Node、Python 和跨平台命令默认使用 Bash；Windows 原生操作可通过 Bash 调用 `powershell.exe -NoProfile -NonInteractive -Command`，注意两层 shell 的变量展开与路径引用。主 Agent 按任务需要选择读取、命令和检查步骤，独立检查建议批量执行，不强制合并为一个脚本。正式验收仍须先领取当前 run、实际检查并保存证据，不得改写被验收产物。本次只调整提示，不改变工具权限、状态协议或运行配置；需在主 Pi 空闲时重载才能使用更新。

## 自然语言取消

主 Agent 根据当前用户消息、原消息绑定和任务上下文判断明确取消意图并选择 goal_id，可接受“停止刚才那个任务”等自然语言，不要求逐字输入固定命令。目标有歧义时先澄清；否定、引用、标题和执行故障不等于要求取消。工具不再用文本匹配代替模型判断，仍核对已就绪主 Pi 的前台用户回合和非空用户消息；取消后沿原协议核对退出，cancelling 不表示已停止。原 /cancelgoal 命令继续可用。这是本地交互调整，未更改进程停止和恢复协议。隔离测试证明工具接入与状态表述，不证明真实模型的意图判断；生效须在空闲时加载更新后的扩展。

## 当前 Worker 选择

默认新后台任务按 config/workbench.json 的 defaultDispatchMode 选择路径；herdr-direct 使用自包含任务文件和一次性 runner，详见上方默认路径及 docs/herdr-direct-dispatch.md。worker_launch 显式选择执行命令，原生模型配置不在本次改动中替换。用户指定常驻助手或已有 herdr_goal_bindings 时沿原 Herdr 会话协议；历史有限目标保留原来源，不自动迁移。代码测试不等于真实模型一定遵循默认路线；空闲时加载更新后的扩展才生效。

## 简化主 Agent 验收

参考 Joye 公开 verify 的职责：主 Agent 按任务要求实际检查，向 goal_review_submit 提交 event_id、token、passed 和 evidence（实际检查证据文件的绝对路径）。文件记录检查事实、结论及未通过的问题；程序确认文件可读且非空并保存摘要，不解释业务结论，不生成虚构的逐项记录。版本、run 和产物快照由领取记录补齐，不要求模型重复抄写。原 review/items 格式保留兼容已有调用和已发布候选，历史记录不迁移。

当前 run、会话、取消、产物及需求版本核对、候选恢复、有限返工和真实投递保持原协议。检查条件不足时先核对，不应为结束事件而提交业务失败；已有 unknown 记录仍走原重检入口。新任务统一由主 Pi 验收，不再登记或升级到专门 Reviewer；历史专审记录只读归一，按原收据核对，不改写历史。工具、类型检查与模拟服务不等于真实模型自动检查质量，生效须在空闲时加载更新后的扩展。

## 历史常驻派发入口（仅适用于常驻绑定与显式常驻委派）

复用 Joye 公开 Skill 的具名 Herdr 助手、独立工作区、文件化任务和主 Agent 接续思路。HerdrGoals.execute 将未运行的既有目标绑定到选择的常驻助手，不另建子目标；自动创建目标的 herdr_delegate_async 保留原用法。代码任务需先按 Herdr Skill 在专属 worktree 启动助手，调研可使用普通 workspace；没有新增自动选择模型或自动批准的框架。

完整任务在委派结果目录保存为 prompt-<delegationId>.txt，再由 Node 读取并以 argv 直接交给 Herdr，不通过 shell 拼接。助手按原结果信封发布，后台核对当前 run 后回流主 Pi；返工复用原 pane/session，既不要求常驻进程退出，也不将 idle/done 当作验收。pane 停在审批或提问界面时目标转为 `blocked` 并保留进程，处理完该轮后按观察恢复为 `running`；观察持续无法分类超过 30 分钟提醒一次，状态不变，也不重派。原启动授权和定时条件检查继续执行，历史有限任务不改绑。纯定时任务的历史路径保留；新的一次性授权接续在主验收目标下走同一常驻入口。源码与隔离模拟验证不等于真实 Agent/Telegram 已验收，生效需在任务空闲时加载更新后的扩展。
