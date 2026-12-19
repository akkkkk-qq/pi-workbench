# Pi 单运行时约定（single-runtime policy）

2026-10-25：发现指定运行时整目录为空，在用户明确授权后，从同锁文件的既有离线 stage 恢复原 0.85.1，共 13680 文件，逐文件校验、4 项 core 补丁匹配、2 项 bridge 补丁保留，规范 Windows 启动入口；四方握手和 3 项真实 Pi 隔离测试通过。原会话经原生 compact 保留完整历史，压缩后另以只读交付状态记录纠正过期 TODO，未重派业务。原主会话已启动，监督器与子进程身份、Telegram owner 均确认；没有升级版本。文件再次消失的原因仍未知。证据位于 `.runtime/pi-runtime-repair-20261025/`，提速范围与限制见 [耗时分析](agent-workspace/docs/title-retest-latency-analysis-20261024.md)。

2026-10-18：唯一 Pi 0.85.1 已从锁文件一致、逐文件哈希校验通过的既有离线 stage 恢复 5,894 个缺失文件，保留 7,784 个原有文件；六份可信控制补丁哈希及四方握手通过。解析器、Windows 命令入口和 13 项隔离真实 Pi 测试通过，主实例未重启。证据保存在 `.runtime/pi-runtime-repair-20261018T085448Z/receipt.json`；文件再次缺失的原因仍未确定，不将恢复误报为已消除删除来源。

这个工作区只允许存在 **一个** Pi 运行时，路径固定为 `runtimes/pi-<version>/`。
所有启动入口和所有终端都通过解析器/软链接指向它，不允许出现第二个安装或第二个 agent 目录。

## 组成

| 路径 | 作用 |
|---|---|
| `runtimes/pi-1.4.0/` | 当前启用的 Pi 运行时；0.85.1 暂留作升级回退 |
| `pi-current`（junction → `runtimes/pi-1.4.0`） | 稳定的启动路径，PATH 只认它，升级时重新指向即可 |
| `resolve-pi-runtime.ps1` | 唯一解析入口：自动取 `runtimes/pi-*` 中版本最高的可用运行时 |
| `run-herdr.ps1`、`run-pi-joye.ps1`、`run-pi.ps1` | 启动脚本，全部经 `resolve-pi-runtime.ps1` 解析（`run-pi.ps1` 是兼容入口，直接委托 `run-pi-joye.ps1`） |
| `agent-workspace/src/pi-supervisor.mjs` | 主实例的受管启动监督器：持有 Pi 子进程，支撑 Telegram `/new`、`/restart`（入口与运行时仍来自上面的解析器） |
| `agent-workspace/scripts/normalize-pi-launchers.ps1` | 启动前把 npm 生成的 shim 规范到解析出的真实入口 |

持久环境变量（HKCU\Environment，Herdr 面板取的就是这一份）：

- `PI_CODING_AGENT_DIR = D:\Game\work-pi\.pi-agent-joye` —— 唯一 agent 目录
- `Path` 中的 Pi 条目 = `D:\Game\work-pi\pi-current\node_modules\.bin`

## 主工作台与辅助会话

日常直接输入 `pi` 打开固定主工作台，也可在 Herdr 面板中输入。命令来自 `launcher/bin/`，通过 `launcher/install-commands.ps1` 注册到用户 PATH；为兼容旧 Herdr 继承的 PATH，运行时的 Windows pi.ps1/pi.cmd shim 也委托同一配置入口，原始 shim 保存在 .runtime/pi-launcher-backup/；Pi 包源码与实际 CLI 不改写。`launcher/main-pane.ps1` 与日常 `herdr` 共用 `default` 会话，主 Pi 放在左侧可见的 `Main Pi` 工作区：首次创建固定主窗格并通过原受管入口启动；以后核对主进程、父子关系及窗格身份，聚焦该工作区，不创建辅助 Pi、不向运行中的 Pi 注入输入。启动参数只在新启动时应用，不能修改已有进程。

这参照 Joye 已公开的主 wrapper 与已知主 pane 组织方式；`run-pi.sh`、`restart-pi.sh` 未公开，因此固定入口管理器与 Windows 监督器是本地适配实现。窗格绑定在 `.runtime/main-pane.json` 与进程身份记录的 `mainPane` 中。主实例若仍在外部终端，入口保留它并报告需要明确交接，不自动杀掉旧主或猜测最近会话；本次迁移用完整 session 文件路径恢复。

退出 Herdr 客户端（默认 Ctrl+B 后 Q）不退出固定主 Pi；下次输入 `pi` 再进入。在日常默认 Herdr 窗口内运行 `pi`，只核对并聚焦同一窗口中的主工作区，不再启动嵌套客户端或另开终端标签页；也可直接在左侧选择 `Main Pi`。其他显式命名会话仍是独立的 Herdr，不将服务端聚焦声称为跨会话切换。已有主 Pi 时启动参数不应用；恢复独立历史会话使用 `pi -Interactive --session <会话ID或文件路径>`，不会替换已有主 Pi。主 Pi 自身退出后，下次按所传 Pi 参数启动；这不代表自动恢复或重跑业务任务。新启动等扩展空闲就绪后，若已配置 Telegram 且尚未持有桥接，仅发送一次原生 `/telegram-connect`，不强制接管另一实例。只有显式 `pi -Interactive` 才打开独立交互辅助会话，其 Telegram 连接不增加主监督器权限。版本、帮助和 RPC/print 调用仍走直接 CLI，不启动主工作台。

原先独立 `work-pi-main` 会话中的主 Pi 需在确认空闲后用精确会话文件迁移一次。旧 layout、启动记录和会话历史保留为证据；不直接修改旧记录的 session 冒充已经迁移，也不停止旧 Herdr 服务或其其他窗格。新的默认 server 创建意图写入 `.runtime/main-pane-default-server.json`，与旧记录区分。

在工作区根目录也可运行 `./run-pi.ps1` 启动主工作台；已有主工作台时，使用
`./run-pi.ps1 -Interactive` 打开辅助会话。两者都委托 `run-pi-joye.ps1`，
加载相同的 agent 目录、模型凭据和运行时。主实例（非 `-Interactive`）由 `pi-supervisor.mjs`
持有 Pi 子进程，Telegram `/new`、`/restart` 依赖它；监督器不改变运行时来源，也不引入第二套安装。
`-Interactive` 显式设置本次调用的
`PI_AGENT_WORKSPACE_ROLE=interactive`，即使父进程角色为 `main` 也不启动主工作台后台服务；
退出时恢复原角色。其他 Pi 参数继续透传，例如 `./run-pi.ps1 -Interactive --model commandcode/gpt-5.5`。

命令 `pi` 现在会初始化配置和凭据。若旧终端仍解析到 `pi-current/node_modules/.bin/pi.ps1`，请重开终端；`Get-Command pi,herdr` 应显示 `launcher/bin/` 中的入口。旧 PATH 解析到的 Windows npm shim 也已接入相同初始化入口；自动化参数仍委托解析器确定的实际 CLI。

## 代码侧如何解析运行时

`agent-workspace/src/evidence-runner.ts`（delivery goal 的 Coder 启动器）不能在代码里
写死运行时目录：单运行时统一时它就变成了失效路径。它按以下顺序解析，挑第一个可读文件：

1. `PI_CLI_PATH` 环境变量（设置但不可读时直接报错，不静默回退）
2. 当前正在运行本扩展的那个进程的 CLI（`process.argv[1]`，同属 `@earendil-works/pi-coding-agent` 时才采用）
3. `pi-current/node_modules/@earendil-works/pi-coding-agent/{dist/bundle/cli.js,dist/cli.js}`
4. `runtimes/pi-*` 中版本最高的一个（数值比较，`pi-0.10.0` 高于 `pi-0.9.1`）

包内优先取 `bin` 声明的 `dist/bundle/cli.js`，退回 `dist/cli.js`。升级运行时后无需改代码；
回归测试见 `agent-workspace/tests/evidence-runner.test.ts`。

## 主、子 Agent 使用 Pi 原生选模

模型接入继续由 Pi 的 `models.json` 或 provider 扩展提供，主模型由 `.pi-agent-joye/settings.json` 的 `defaultProvider`、`defaultModel` 和 `defaultThinkingLevel` 管理。现有 Magpie provider 保留，不另建角色模型管理层。

有限 Coder 默认不传 `--model`，由每次启动的 Pi 按原生设置选择模型和思考强度；任务目录的可信项目设置也遵循 Pi 自身规则。主会话临时状态不等于磁盘默认值，不复制主会话的模型对象或历史。调用方显式指定模型时才生成 `--model provider/model`；自定义完整命令原样执行。`request.json` 保存实际命令与 argv，不能将其中未出现的默认模型推断为已观测的真实请求模型。

`config/workbench.json.workerModel` 已移除；`PI_AGENT_RUNNER_MODEL` 和旧 `runner-model.json` 不再参与选模，旧文件保留为历史数据。正常有限目标目前没有按角色选模界面或单目标选模工具参数；若需统一修改默认模型，修改 Pi 默认设置，若需一次性覆盖则通过显式 Pi 启动命令。模型的上下文与输出能力仍来自相应 provider 模型定义，不因共用设置入口自动改成 256K。

实现参考 Joye 公开的 provider 与命令调用边界，保留本地 Windows 监督器、收据和验收协议；不是用上游脚本替换本地交付链。操作及验证见 [原生选模说明](agent-workspace/docs/native-model-selection.md)。新启动代码需在任务空闲时重载扩展；Launcher 配置变更在下一次启动生效，已有任务和收据不改写。

工作台统一入口与停止保护见 [Bootstrap](launcher/README.md)。`agent.ps1 start` 与旧 Pi 脚本共用主实例互斥，按配置启动或复用 Herdr headless server；只有自建且身份匹配的服务允许显式强制停止。状态观察不构成业务验收或投递证据。

## 升级 Pi

1. 在 `.runtime/` 暂存新版本，避免最高版本解析器提前选中。核对 Telegram 配套补丁并在隔离 agent 目录验证。
2. 确认使用旧运行时的任务和会话已停止，备份待改文件；将验证过的安装移入 `runtimes/pi-<新版本>/`。
3. 验证 `pi-current` 确实是指向旧运行时的 junction，只非递归移除链接本身，再创建指向新运行时的 junction。
4. 将实际目录的 Pi devDependency 同步到精确版本并更新依赖；保留该目录其他依赖与本地改动。跨 checkout 部署须比较内容，只应用本次改动。
5. 运行 `normalize-pi-launchers.ps1 -WorkbenchCommands`、`npm run check`、真实运行时隔离测试及 `pi --version`。服务原本停止则保持停止，下一次正常启动加载新版本。
6. 旧版本保留到确认无需回退。回退时必须先把新版本移出 `runtimes/pi-*`，再恢复应用文件和链接；仅切 junction 不能改变最高版本解析器。

启动脚本无需改动（版本由 `resolve-pi-runtime.ps1` 和 junction 决定）。

## 已清理（2026-09-18）

- `pi-runtime/`（0.84.4 第二套运行时，129M）—— 可从 npm 重装：`npm i @earendil-works/pi-coding-agent@0.84.4`
- `.pi-agent/`（旧 agent 目录，旧运行时专用）
- `backups/before-joye-20260910-01/agent-workspace/node_modules/@earendil-works/pi-coding-agent`（备份里的 0.84.4 副本）
- 用户 PATH 中的 `D:\Game\work-pi\pi-runtime\node_modules\.bin` 条目（原值备份在 `.runtime/user-path-before-pi-unify.txt`）

## 现状（保留的同版本副本说明）

`agent-workspace/node_modules/@earendil-works/pi-coding-agent` 是 `agent-workspace` 包声明的 devDependency（类型检查/测试用），版本与当前运行时一致（1.4.0），不参与启动，因此不算第二套运行时。

## Windows 有限异常恢复

config/workbench.json 的 crashRecovery 控制下一次受管启动的异常守护。当前配置 enabled=true、budget=3、backoffMs=2000；尚在运行的旧监督器不会因修改配置自动启用。显式主入口继续使用单运行时、单 agent 目录和单主互斥锁。

守护复用独立的 pi-supervisor，不增加第二个定时启动器。它只在自己持有的 Pi 确认非零退出、且没有主动停止/信号/关闭证据时有限恢复。恢复依据刚退出实例的精确会话文件、文件头和实例登记，不扫描最近会话，不重派原业务任务。

spawn 前先在 pi-control/crash-recovery.db 保存启动意图。出生身份绑定前监督器退出时，未知启动保留，连显式预算重置也不能重放；旧监督器、子 Pi 仍活着或 PID 身份不明时拒绝重复启动。主动停止标记优先于已提交的会话替换；正常退出、Ctrl+C 或 agent.ps1 stop 均不会立即被自动拉起。

agent.ps1 status 显示与监督器出生身份绑定的恢复状态。达到预算或就绪/Telegram 所有权未证实会保留 needs_attention；不会为此循环重启。Herdr 固定主 pane 的恢复实例空闲时最多发一次原生连接命令，不强制接管另一 Telegram owner。恢复后的任务、交互和投递继续按原收据核对。

停止守护使用现有受管停止入口；关闭配置仅影响下一次启动。显式重新启动可重置已结束实例的预算和停止意图，但不能清除未知启动或存活子进程的归属证据。激活前先核对主实例及任务空闲；真实模型/Telegram 全链路状态见实施记录。

## GOAT 模型更新（2026-10-02）

models.json 与 settings.json 已增加 MiMo V2.6 Pro、GLM-5.3、GLM-5.3 Flash、GPT-6 Luna、Claude Sonnet 5.5，以及 DeepSeek V4.1 Flash。默认为 commandcode/xiaomi/mimo-v2.6-pro。官方 endpoint 为 https://api.commandcode.ai/provider/v1；Sonnet 使用 anthropic-messages。Pi ModelConfig 校验通过。新增输出上限暂设 8192，未验证服务最大值。

未重启工作台，未更改固定 worker 模型。新会话加载后通过 /model 选择；之前 Key 实测返回 401，需有效 Key 后验证真实调用。本节取代此前的默认 DeepSeek 与未同步说明。

## 面向响应速度的提前压缩（context-budget，2026-10-25）

上游 Pi 的自动压缩按"防爆仓"校准：`contextTokens > contextWindow - reserveTokens`（100 万 - 16384 ≈ 98.4 万 token）才触发；而主 Pi 协调单轮延迟在几十万 token 时已明显恶化（2026-10-24 实测约 32.5 万 token 时单轮中位 ~74s）。`extensions/context-budget.ts` 在 `agent_settled`（整轮结算、回复已发出）后经 `setImmediate` 让同批结束钩子先完成，再按预算线触发 Pi 原生 `ctx.compact()`。**仅主实例生效**（`PI_AGENT_WORKSPACE_ROLE=main`），worker 与隔离测试 Pi 不参与。

要点与边界：

- 不改上游 `reserveTokens`——它同时决定摘要生成预算（0.8×reserveTokens），调大会破坏摘要质量；上游 ~98.4 万自动线仍作为最后防线保留。
- 预算来自 `context-budget.json`（当前 262 144，须为 ≥32 000 的安全整数）。**配置缺失、损坏或不达标一律停用**，只保留原生容量保护，不做额外语义外调用；`enabled:false` 显式停用。25.6 万是当前运行预算（压缩后基底约 2 万 keepRecentTokens + 系统提示与记忆快照数千，在 1M 窗口下仍留约 70 万缓冲）；2026-11-14 由 9.6 万调高以减少频繁压缩，代价是更大上下文下的单轮延迟，需按实测再调。
- 安全闸：`isIdle()` 且无排队消息才触发；`getContextUsage().tokens` 为 null/非有限数跳过，天然防连环；在途压缩未落地不重复触发；压缩失败进入五分钟冷却。摘要带定制指令（保留当前目标与 run、用户授权、待回复问题与原消息关联、证据路径；区分历史失败和当前状态）。
- 会话生命周期：`session_start` 重置并记录加载状态，`session_switch`/`session_shutdown` 复位；旧会话的迟到回调不能覆盖新会话状态或解除其压缩锁。
- 决策与结果写 `tmp/context-budget-status.json`（原子替换）；诊断只记计数与状态字段，不保存摘要或服务错误原文。
- 生效需扩展重载（`/reload` 或下次受管重启），避开正在执行的任务。
- 快照交互已核实：记忆扩展从完整 session entries 恢复快照，压缩不删除原历史（文件保留原记录，仅重建上下文）；摘要语义质量仍需真实使用观察。
- 单测：`node --test .pi-agent-joye/tests/context-budget.test.ts`（15 项：触发/忙碌/null/在途互斥/失败冷却/配置校验/会话切换竞态/状态原子写）。

## Pi 1.4.0 与原生 MCP（2026-10-26）

当前入口已升级到 1.4.0，配套补丁为 `patches/pi-runtime-control-1.4/`。`pi mcp list` 可直接查询配置。已配置首个外部 MCP 服务：Exa（远程 `https://mcp.exa.ai/mcp`，写入 `.pi-agent-joye/mcp.json`，当前为无 key 限速档），`web_search_exa`/`web_fetch_exa` 两工具经代理实测返回真实搜索结果；连接复用 `settings.json` 的 `httpProxy`。无 key 档按 IP 限速且共享出口不稳，稳定使用应在 mcp.json 补 API key（`${EXA_API_KEY}` 环境变量展开，不写明文）。交付 Worker 的 MCP 与扩展加载规则见下节。验证与回退见 [升级记录](agent-workspace/docs/pi-1.4-upgrade-2026-10-26.md)。

上述 context-budget 小节对摘要预算的解释仅适用于旧基线：Pi 1.4.0 的摘要生成使用模型输出上限，`reserveTokens` 仅控制自动压缩触发时机。现有提前压缩扩展未因此改写。

## 任务级 Worker 启动

本地 Windows 派发入口 `delivery_goal_execute` 支持可选 `worker_launch`：`command` 为可执行程序，`args` 为完整参数数组。省略 command 时使用当前 Node。`{prompt_path}` 替换为本轮任务文件路径，也可从 `TASK_PROMPT_PATH` 读取；任务文件包含验收标准和结果提交契约。程序从 `TASK_ID`、`TASK_RUN_ID`、`TASK_RESULT_PATH` 取得当前运行信息，须生成既有协议要求的结果。命令和参数直接交给 spawn，不拼接 shell；需要 Bash 或 PowerShell 时由调用方明确指定其程序和参数。

主 Agent 按任务选择命令、模型、扩展与 MCP；不再读取 `worker-capabilities.json`。例如使用 Pi 时可传 `{"args":["D:/实际运行时/cli.js","--print","--no-session","--no-extensions","-e","builtin:mcp","-e","D:/工具扩展.ts","@{prompt_path}"]}`，CLI 路径须来自既有运行时解析入口，不能复制示例硬编码版本。普通新主验收目标默认走常驻 Herdr；常驻助手在自己的 pane 中执行同一条 supervisor，退出码、进程身份和 result.json 仍由 supervisor 写，助手自己声明完成不构成执行证据。以下参数仅用于显式一次性执行或历史有限任务。有限入口未指定完整 argv 时采用便利默认：原生 Pi、关闭扩展自动发现、显式加载原生 MCP；调用方给出的完整 argv 替代该默认，不额外追加能力限制。MCP 读取同一 agent 目录的现有配置，不复制凭据或创建新 agent 目录。

任务启动选择在首次执行前保存到现有 delivery_goals，排队、重启和返工沿用；具体命令、替换后的 argv 与 promptPath 记录在各阶段 request.json。已有运行不能更换执行命令。选择只影响 Coder，专门 Reviewer 使用既有独立启动方式。恢复读取原请求，不重新生成或覆盖它。

监督器明确设置子进程角色为 worker；工作台调度服务已有 main 角色检查。Telegram 0.45.0 的角色判断由 `patches/pi-runtime-control-1.4/` 入口补丁提供：worker 在桥接工厂之前返回，main、interactive 及未设置角色保持上游行为。补丁未安装到运行目录时不具备此判断；完整自定义命令的其他扩展仍由主 Agent 选择。

这是参考 Joye 协议接受调用方完整命令的本地适配，Windows 监督器、执行证据、验收和真实投递协议保持原有职责。未修改运行目录或重启 Pi；空闲时加载更新后的扩展，新 run 才使用新入口。隔离测试不证明真实模型与远程 MCP/Telegram 全链路可用。
