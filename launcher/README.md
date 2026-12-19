# Agent Workbench Bootstrap

ego lite：启动时保留已有 `ego-browser` 命令；缺失时补充用户目录 `.local/share/ego/active_version_dir` 的稳定路径。无需更改全局 PATH，已启动的主 Pi 下次启动才继承该路径；此前可使用稳定绝对路径。Windows 检查：`powershell.exe -NoProfile -File launcher/test-ego-browser.ps1`。

浏览器就绪自检：在工作区运行 `powershell.exe -NoProfile -File launcher/check-ego.ps1`。该命令通过实际 Pi 资源加载器与 Git Bash 工具检查官方技能、命令和完整指南，再核对默认模型声明及本机模型端口；不打开网页、不发送模型请求、不启动 Telegram。技能检查覆盖全局和显式技能配置，禁用包与扩展加载。`browserReady` 不代表模型已经验图，端口可达也不证明认证或推理成功；实际验图证据见 [2026-10-21 进展](../agent-workspace/docs/ego-plan-progress-20261021.md)。

本地新增的 Windows 启动管理层；复用 Pi 运行时解析和已有工作台扩展，不替换交付协议，也不新增任务数据库。

在仓库根目录运行：

```powershell
./agent.ps1 doctor
./agent.ps1 start
# 在另一个终端查看进程观察
./agent.ps1 status
./agent.ps1 status -Json
./agent.ps1 doctor -Json
./agent.ps1 stop
./agent.ps1 restart
```

`start` 在当前终端运行主 Pi，退出码透传。`run-pi.ps1` 和 `run-pi-joye.ps1` 仍可使用，遵守同一个主实例互斥锁；辅助会话使用 `./run-pi.ps1 -Interactive`，Pi 参数继续透传。互斥按工作区路径隔离，不提供跨 checkout、跨 Windows 会话或不同 agent 目录的全局 Telegram 独占保证。绕过脚本启动的旧主 Pi 不可检测，首次使用前须在其空闲时退出。

命令 `pi` 进入固定主工作台：`main-pane.ps1` 与日常 `herdr` 共用 `default` 会话，复用或创建左侧可见的 `Main Pi` 工作区，通过 `main-pane-host.ps1` 在真实 Herdr 环境内调用既有 `run-pi-joye.ps1`。重复进入只核对进程与窗格绑定、聚焦 workspace/tab；在当前默认 Herdr 内直接切换，不新建 Pi、不向活跃会话发送输入、不另开终端标签页。外部终端调用才附着默认客户端。Herdr 客户端退出不停止 server 或主 Pi。确实需要独立辅助会话时使用 `pi -Interactive`；连接辅助不会增加主监督器或 `/restart` 权限。

`.runtime/main-pane.json` 保存 `session=default`、root、workspace/tab/pane ID 与创建/启动状态；进程身份记录额外绑定主窗格。创建前持久化意图，未知响应保留不确定性，不自动重复创建/提交。固定窗格必须存在于登记 tab/workspace，前台进程须为已核实主进程或其当前后代（监督器与 Pi 的真实父子关系、可执行文件与创建时间均需匹配）；不按标题、旧 PID 或当前 UI 焦点猜测。复用日常默认 server，不收编外部服务或停止其他窗格。旧独立 `work-pi-main` 会话和外部终端中的主实例不会自动搬运，须先在确认空闲后用准确会话文件交接；旧 layout 和历史记录保存为证据，不能只改 session 字段冒充迁移。损坏、错 root 或未完成的创建记录须现场核对，不删记录凑通过。

启动监督器登记身份与 Herdr 前台切换之间存在短暂窗口：新启动最多只读等待 10 秒确认绑定；仍未确认时保留意图，下一次 `pi` 重新核对同一实例，不再提交启动。每次请求绑定独立 `launchId`，`main-pane-host.ps1` 原子写入 `.runtime/main-pane-launches/<launchId>.json` 的运行和结束回执。遗留 `launching` 只在主实例明确停止、窗格只剩 shell、没有待消费请求，且有匹配的已结束 host（当前已退出）或“启动和旧实例均早于本次开机、当前 shell 生于本次开机”的证据时恢复。先在 `.runtime/main-pane-recoveries/` 保存旧意图，再用本次参数新启动；不重放旧参数，不改业务任务状态。日期兼容 PowerShell 5.1 字符串和 PowerShell 7 的 DateTime；host 身份使用与回执一致的 Get-Process 时间精度。见 [启动故障记录](../agent-workspace/docs/pi-startup-recovery-2026-10-27.md)。

默认 Herdr 内调用 `pi` 时保留上述核对与聚焦步骤，客户端能看到同一服务中的 `Main Pi`；不附着第二个 Herdr 客户端。其他命名会话仍与默认会话隔离，不声称客户端已经跨会话切换。已有主实例时 `--session` 等启动参数保持不应用；要独立恢复历史会话，使用 `pi -Interactive --session <会话ID或文件路径>`，该入口不接管主 Pi 或 Telegram。

需要创建默认 server 时，启动前在 `.runtime/main-pane-default-server.json` 保存意图，已有未明确退出的启动意图时不重复启动；已有默认 server 直接复用。该记录用于阻止重复创建，不提供停止授权，不覆盖旧命名 server 的历史意图。`agent.ps1` 继续遵守既有默认服务归属检查和停止保护，客户端关闭只断开界面连接。

启动参数经 `.runtime/main-pane-start.json` 传入一次性 host，host 核对真实 `HERDR_ENV` 与三个窗格 ID 后消费；参数不插入 shell 命令，读取后删除请求文件。新启动在扩展空闲就绪后可发送一次原生 Telegram 连接命令，不伪造 owner、不批准强制接管；重新进入不发送连接命令。仅持有 owner 不等于消息送达，仍需手机实测。

配置在 `config/workbench.json`：工作台名称、代理地址与可选 CommandCode 认证文件位置。Pi 模型定义、默认模型、思考强度、扩展及 shell 继续由 `.pi-agent-joye/settings.json` 和 `models.json` 管理。Launcher 不再设置角色模型：`workerModel` 字段已移除，有限 Worker 不读取 `PI_AGENT_RUNNER_MODEL` 或旧 `runner-model.json`，默认由 Pi 原生选模，调用方可用启动命令的 `--model` 覆盖。详见 [原生选模说明](../agent-workspace/docs/native-model-selection.md)。普通变量优先级：已有进程环境 > `local-secrets.env` > 工作台默认配置。CommandCode API Key 有专门规则：若配置的 CommandCode 登录文件存在，每次启动都从该文件刷新，覆盖旧环境变量或本地密钥文件中的陈旧值。代理 API key 必须通过已有环境或本地密钥文件提供，不再由脚本内置。配置修改在下一次启动时生效。

有限 Coder/Reviewer 的宿主独立于服务生命周期策略。`run-pi-joye.ps1` 不再覆盖 `PI_AGENT_RUNNER_HOST`；未设置时 `EvidenceRunner` 默认 `herdr`，显式 `detached` 用于维护与隔离测试。当前配置保留 `herdr.mode=disabled`，因此派活需要外部 Herdr 已就绪。服务不可用时不回退为 detached，也不由 worker 启动或停止共享 server。命令与宿主解耦不代表其他 CLI 的结果契约已经接入。

`herdr.mode` 支持 `auto`（默认，尝试启动，不可用时明确报告 degraded 并继续主 Pi）、`required`（Herdr 未就绪则不启动主 Pi）、`disabled`（不启动 Herdr）。`readyTimeoutMs` 默认 15000，允许 1000～60000。启动器通过本地 `herdr/herdr.exe server` 运行 headless server；只有明确查询为未运行、且不存在活跃/未知归属记录时才创建新进程，现有服务只复用、不收编。多个 checkout 的 Bootstrap 启动在同一 Windows 会话中串行化；独立手动入口及跨会话竞争不受该锁保证。交互辅助 Pi、`--version/--help/-h` 不触发 Herdr 启动。

**出网传输（Windows 平台差异）**：Telegram 传输由 Node 持有。裸 Node 不读取 Windows 系统代理（WinINET），也不读取 `HTTPS_PROXY`；但 **Pi 进程在启动时安装环境代理 dispatcher**（`configureHttpDispatcher` + `EnvHttpProxyAgent`），会读取 `HTTP_PROXY`/`HTTPS_PROXY`。因此 Pi 桥接内的 `fetch` 与裸 Node 行为不同：**Bot API 不可直连时，在 `.pi-agent-joye/settings.json` 设置 `httpProxy`（或启动前导出 `HTTPS_PROXY`）即可，不必开启 TUN**，也无需 `NODE_USE_ENV_PROXY=1`（那是裸 Node 的要求）。TUN 仍然有效，且能覆盖不查询环境变量的其他工具。

`doctor` 的 `telegram-network` 检查按这个差异探测两条传输：先用裸 Node 直连探测（PowerShell 会走系统代理并给出假阳性，所以不用），直连失败再在 Pi 的 dispatcher 里带代理端点探测一次（端点优先取 `settings.json` 的 `httpProxy`，其次已启用的本机系统代理，再其次本地默认），任一成功才算可达——只探测直连会把配好代理的环境误报为不可达。探测目标为带不存在 token 的 `getMe`：只有真实 Bot API 返回 401 信封，站点根路径返回 HTML、非法 bot id 返回 404，因此"能连到某个主机"不等于"能连到 Bot API"。两条都不通时报 warn 并区分三种情形（系统代理开着、非本地系统代理、未观察到代理）。该检查只证明 Node 能到 Bot API，不代表桥接已建立轮询；未运行时属于启动前能力评估。探测只在 `doctor` 运行；`status` 不跑网络探测，保持轻量、不挤占回执新鲜度窗口。

主 Pi 的身份记录保存在 `.runtime/workbench-instance.json`，包含本次启动的随机 `instanceId`、PID、创建时间、可执行文件与命令行 SHA-256，不保存原始参数；进程查询失败或身份不符报告 `unknown`，拒绝停止。旧版或损坏的身份记录也保留为 `unknown`，不按 PID 猜测归属。进程存活与扩展就绪分别报告，不输出整体 `READY`。`doctor` 是不启动服务的环境检查；模型认证、Telegram 连接、业务状态仍需会话内 `/doctor`、`/workbench`、`/goalstatus` 与真实回执核验。

Launcher 向主 Pi 注入 `PI_AGENT_WORKBENCH_INSTANCE_ID` 与 `PI_AGENT_WORKBENCH_HEALTH_PATH`。新工作台扩展每 2 秒原子更新 `.runtime/workbench-health.json`：初始化、session_start、失败、关闭分别保存，绑定启动 ID、真实 Pi PID 和扩展 generation。辅助会话不会写入；重载替换旧 publisher，旧 generation 的迟到写入与销毁不能覆盖新实例。

读取回执前必须核对存活进程身份，再匹配 instanceId/PID、检查字段和时间；10 秒以上的回执为 stale，超过 2 秒的未来时间、错误身份或损坏内容为 unknown。只有新鲜的 ready 回执且 sessionReady=true 才报告 `extension_ready`；factory 完成但 session 未就绪为 initialized。强制退出、事件循环阻塞、旧源码未加载或写入失败都不能保留绿色状态。该机制是可信本地进程的诊断约定，不提供同用户恶意文件写入防护。

Telegram 仅通过同进程、同 session 的已有 `work-pi.telegram.relay-owner.v1` 能力报告 held/not_held/unknown；不安装或改写运行时补丁。没有能力、另一 PID/session 或过期回执保持 unknown。held 只证明 Relay 的锁/路由归属，网络与物理投递仍为 `transport=unverified`；不会用旧磁盘 pollingActive 或配置存在代替连接证据。健康文件不含 token、chat ID、邮件、prompt 或任务结果。

`status/doctor -Json` 输出带 `schemaVersion` 和 UTC `observedAt` 的观察报告，`health.workbench` 包含上述扩展观察；进程的 `readiness` 同步它的分类，不表示任务验收。健康检查覆盖配置类型、Node/Pi 版本、Pi settings/shell、Herdr server 状态与实例绑定回执；本地绝对扩展路径不在本 checkout 内时给出警告。Node/Pi、配置或有效回执中的扩展初始化失败导致 doctor 退出码 1；Herdr 缺失、未运行或查询未知在 auto 模式下为警告，在 required 模式下为失败。disabled 模式保留只读观察，不要求 Herdr 就绪。报告区分 Herdr 的服务观察、进程观察和 `managed/external/unknown/none` 归属，不推断 worker 或任务成功。status 的未知主 Pi 身份返回 2，正常观察返回 0；查看 health 判断依赖状态，不能仅以 status 退出码判断工作台可用。探测各有 5 秒超时，只终止探测子进程，不启动或停止服务。

普通 `stop/restart` 在受管理 Pi 或 Herdr 存活时拒绝中断，因为当前没有可靠的外部空闲证明。优先在 Pi 终端退出；确认可以中断时可显式运行 `./agent.ps1 stop -Force` 或 `restart -Force`。强制停止先核对两个组件归属，再中断管理的进程树，可能影响工具或 Herdr panes；不调用全局 `herdr server stop`，也不停止外部服务。独立 supervisor/worker 可能继续，停止不修改任务状态、不取消目标、不补造收据；重新启动后应核对当前 run 的回执，未知结果不自动重跑。

健康回执中的 activity=idle 只表示主 Pi 的会话观察，不能证明独立 worker、Herdr pane 或投递已停止，因此不会解除上述停止保护。新扩展需在任务空闲时重载/重启才会发布健康回执；仅修改 Launcher 无法让旧扩展提供握手。

`start-workspace.ps1` 兼容入口只启动/复用 Herdr headless server，未就绪返回失败，不再创建隐藏交互窗口或信任旧窗口 PID。需要 Herdr 交互界面时用 `run-herdr.ps1`，它属于外部入口，Bootstrap 不收编该进程。启动快捷方式调用统一主入口，停止快捷方式和 `stop-workspace.ps1` 使用同一停止保护。

Herdr 身份保存在 `.runtime/herdr-instance.json`。主 Pi 正常退出后 Herdr 可继续服务，归属记录保留；显式停止后记录作为 stopped 观察保留。Herdr 启动超时后也保留身份，不自动杀死或重复启动可能正在恢复会话的服务；required 模式阻止主 Pi，auto 模式报告降级。修复服务后再次启动会复用已就绪实例。主 Pi 启动失败不会自动停止已就绪 Herdr，避免破坏其可能已接手的工作。完整协调器/Telegram 就绪握手、跨入口全局独占和 Web UI 均未实现。

创建 Herdr 进程前先持久化 `starting` 意图，再发布完整身份。启动器在两者之间崩溃或身份查询/写入失败时，该记录保留为 `unknown`，不自动清理、不重启、不按 PID 停止。需人工核对真实进程与当前任务证据后处理记录；服务查询为 running 不能补造本入口的归属证据。

Windows 隔离验证：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File launcher/test-config.ps1
pwsh.exe -NoProfile -File launcher/test-config.ps1
powershell.exe -NoProfile -ExecutionPolicy Bypass -File launcher/test-bootstrap.ps1
powershell.exe -NoProfile -ExecutionPolicy Bypass -File launcher/test-command-pi.ps1
powershell.exe -NoProfile -ExecutionPolicy Bypass -File launcher/test-main-pane.ps1
powershell.exe -NoProfile -ExecutionPolicy Bypass -File launcher/test-main-pane-recovery.ps1
powershell.exe -NoProfile -ExecutionPolicy Bypass -File launcher/test-main-pane-host.ps1
powershell.exe -NoProfile -ExecutionPolicy Bypass -File launcher/test-herdr-manager.ps1
```

测试在 GUID 临时目录启动模拟 Node worker，覆盖主实例互斥、参数转义、环境优先级、进程身份、默认停止保护与显式强制停止；不读取真实凭据、不调用模型或 Telegram，不证明真实产品端到端可用。

扩展测试还覆盖快速失败退出码、停止后重启、活动实例强制重启、JSON 健康报告、配置类型拒绝、探测超时及身份文件不保存原始参数。Windows PowerShell 启动后立即持有进程句柄，使短生命周期退出码不会变成空值；进程在 CIM 查询前正常退出时直接保留真实退出码。

回执测试覆盖错误 instanceId/PID、损坏字段、过期/未来时间、缺失回执、factory/session 就绪区别与退出清理。`agent-workspace` 的 `npm run check` 覆盖真实扩展工厂的初始化/会话/关闭、初始化失败落盘、辅助会话静默、重载 generation 隔离、诊断写入失败隔离和同进程同 session 的所有权观察。回执不会改动交付状态机。

Herdr 测试在临时目录编译本地模拟 server，使用真实 Windows 进程验证受管理启动/复用、外部服务保护、身份不符拒绝停止、auto/required/disabled 模式、就绪超时后不重复启动、角色隔离及统一 Pi+Herdr 停止；还注入创建进程后的身份查询故障，确认持久启动意图保留未知状态并阻止重复启动。不启动真实 Herdr、不接触真实会话或模型。

可选真实运行时冒烟测试只动态引用既有安装，不复制或安装第二套运行时；使用独立临时 agent 目录执行 `--version`，不加载工作台或 Telegram：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File launcher/test-bootstrap.ps1 `
  -RealPiEntry <WORK_PI_ROOT>/runtimes/pi-0.85.1/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js
```

将示例入口替换为现有 `resolve-pi-runtime.ps1` 解析出的实际路径。验证记录（2026-10-01）：两套 Windows 隔离测试及 Pi 0.85.1 的上述冒烟通过；健康回执接入后，`agent-workspace` 的 `npm run check` 类型检查和 235/235 项测试通过。全量测试先暴露 worktree 缺少运行时的环境依赖；测试通过 `pi-current` junction 引用现有单运行时，未复制或安装 Pi。自动审批拒绝移除该测试链接，仅返回 blocked by policy，因此链接保留，指向 `<WORK_PI_ROOT>/runtimes/pi-0.85.1`。测试 agent/邮件路径隔离；记录保留在忽略的 `tmp/bootstrap-health-check/` 中，不读取真实会话、不同步真实邮件、不发送 Telegram 消息。

真实 Herdr 的 help 确认 headless server 入口，只读查询为未运行。仅指定独立 socket 不足以证明其历史会话/配置已完全隔离，因此未启动真实 Herdr。当前 Codex worktree 未安装运行时（仅有测试用链接），配置含指向主 checkout 的绝对扩展引用，PowerShell 解析器要求本地 `runtimes/`，doctor 仍如实报告失败/警告。

2026-10-01 已合并到实际运行目录 `<WORK_PI_ROOT>`，原文件备份位于 `.runtime/bootstrap-backup-20261001-103320/`。保留该目录已有的 Pi 会话监督器、Telegram 文件投递、模型解析和测试隔离入口；未覆盖邮件及博客的未提交改动。主实例存在 `pi-supervisor.mjs` 且未显式关闭时继续经监督器启动；版本/帮助与辅助实例直接启动。管理记录绑定监督器身份，健康回执另核对实际 Pi 是该监督器的存活直接子进程、同一 Node 可执行文件且创建时间晚于监督器。停止时终止已核对归属的进程树，避免仅结束监督器而遗留 Pi。

实际目录 `npm run check` 类型检查通过：311 项中 309 通过、2 项真实运行时测试默认跳过。修正已有监督器测试的观察时序：先等待启动实例证据，再检查启动清理完成，避免把结果发布与标记清理之间的窗口误判为失败。Windows 启动测试另覆盖监督器子进程就绪、无关进程回执拒绝、强制停止后子进程消失；两套启动测试及真实 Pi 版本冒烟通过。日志在 `.runtime/bootstrap-check.log`。真实生产主 Pi/Herdr 未启动，外部模型与 Telegram 端到端尚未验证。

上述 2 项真实 Pi 测试已另外显式运行并全部通过：使用现有单运行时、独立 agent/会话目录、RPC 和本地模拟 provider，验证 `/new` 创建不同会话且保留旧历史、`/restart` 恢复准确的原会话文件。日志在 `.runtime/bootstrap-real-pi-check.log`；这仍不是手机与外部模型的端到端验证。

日常命令入口：运行 launcher/install-commands.ps1 注册 launcher/bin 到用户 PATH 后，使用 pi 进入固定主工作台；主实例已存在时返回已绑定的工作台，辅助会话须显式 -Interactive。不确定身份时拒绝启动。命令入口的 --version、--help、--mode、--print 调用保持直接 CLI。旧终端需重新打开；已有 Herdr 服务继承的旧环境也可能需要在任务空闲时重启才能使用新 PATH。用户 PATH 备份在 .runtime/command-path-backup-*.json。

退出恢复修正：主 Pi 明确触发 session_shutdown 后，监督器只信任匹配本次启动 instanceId、当前子进程 PID 与创建时间的 stopped 回执；最多等待 60 秒，仍不退出则仅终止它自己派生的 Pi，返回退出码 1，不递归杀死独立交付 Worker，也不把退出视为任务完成。缺失、过期代次、其他进程的回执以及正常 idle 都不触发此行为。正在受理的会话控制操作继续按原协议处理。清理超过 5 秒会输出等待的步骤名。Telegram 首次连接仍由桥接的 /telegram-connect 发起，新命令入口已明确提示；配置加载并不等于建立连接。修改需在当前会话空闲时重新启动 Pi 后生效。

旧 Herdr 面板入口兼容修正：已经运行的 server 会保留旧 PATH，因此仅新增 launcher/bin 不足以覆盖旧面板。normalize-pi-launchers.ps1 -WorkbenchCommands 将现有单运行时的 Windows pi.ps1/pi.cmd shim 委托到同一个 command-pi.ps1，保留原始 shim 备份；实际 Pi CLI 不变，--version/--mode 等参数仍走直接 CLI。现存直接启动的 Pi 不能在运行中补上监督器，需要空闲退出后再次输入 pi。/restart 的无身份回退会明确指出未受管情况；不把重新连接 Telegram 当成修复监督器的方法。

2026-10-25：修复 PowerShell 5/7 的 JSON 日期和整数差异导致的身份/健康误判。出生时间按 UTC ticks 精确比较；PID 必须为 Int32 范围内的 int/long；父子进程、可执行路径、命令哈希及心跳时效继续核对。`launcher/test-instance-identity.ps1` 使用独立临时数据验证正常身份、一个 tick 差异、命令变化、非法子 PID、错误父进程及未来/过期心跳，已在 Windows PowerShell 5.1 与 PowerShell 7.6 实跑通过。相关脚本使用 UTF-8 BOM，避免 Windows PowerShell 5 将中文按系统代码页误读。

有限宿主入口回归使用 `powershell.exe -NoProfile -ExecutionPolicy Bypass -File launcher/test-runner-host.ps1`。测试复制真实主入口到临时工作台，运行 fake Pi runtime，核对未设置、herdr、detached 三种环境透传，以及角色、健康、实例和恢复路径的调用后恢复；不运行真实 Herdr 或模型。主实例互斥和停止保护沿用 `launcher/test-bootstrap.ps1` 的独立沙箱验证。
