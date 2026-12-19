# Herdr 执行接入

这是本地 Windows 新增接入，沿用 Joye 以 Herdr 组织后台工作、主 Agent 验收的职责方向；不是复制其完整未公开产品，也不是完整移植 `herdr-workflow`。

正式目标按有限 runner 契约执行；新 herdr-direct 后台任务也使用本宿主，只把 Herdr 当作工作区/pane 与展示层。`EvidenceRunner` 默认创建独立 workspace（保持当前焦点）并在唯一所属 pane 启动可见宿主。宿主启动原 `run-supervisor.mjs`，显示执行输出；监督器继续记录真实有限 worker 的退出码、PID/创建时间、结果契约及产物哈希，并把本轮 `startRun` 的认领时间原样写进收据。监督器进程已退出却没有收据时，对账按 `supervisor.json` / `host-started.json` 的进程身份登记待核对，不静默等待。原目标登记、当前 run 绑定、主 Agent 逐项验收、有限返工、恢复、哈希核对及 Telegram 投递不变。

`PI_AGENT_RUNNER_HOST` 仅接受 `herdr` 或 `detached`，未设置时默认 detached，空字符串和其他非法值在请求落盘前拒绝。`HERDR_ENV` 不参与宿主选择。自定义 command/args 与宿主正交，原样保存在请求中，不解析 Pi CLI。有限 runner 继续使用现有 Pi 结果契约。具名 Worker 通过独立的 Herdr 会话路径启动。维护可显式选择 herdr。默认策略测试拦截 Herdr 传输，并用真实后台进程核对收据及窗格身份隔离。模型、Pi CLI 和 agent 目录继续复用现有解析器，不新增运行时或凭据副本。

默认 detached 直接派生监督器并剥离继承的 `HERDR_*` 环境变量。`config/workbench.json` 的 `herdr.mode` 管理启动器是否自动管理 Herdr 服务。显式 Herdr 宿主不可用时保留原派发的失败或未知结果，不重复启动。

执行目录保存 `herdr-intent.json`、`herdr-workspace.json`、`herdr-host.json`；实际监督器 spawn 后写 `host-started.json`。工具只在身份匹配的 spawn 回执出现后确认提交。CLI 接受不代表监督器启动，更不代表执行完成。响应丢失、工作区身份缺失或启动超时保留未知，不自动回退另一启动方式或清理 pane。重复启动被现有 request 和专属 intent 的排他写入拒绝；继续使用 `/recovergoal` 核对当前 run 的进程/收据。已创建的任务 pane 保留供人工查看，不擅自关闭现有 Agent 或停止 Herdr 服务。

可见宿主进程不是常驻 Herdr 交互 Agent，当前不会因此出现在 `herdr agent list`；应在工作区 pane 查看执行。终端“Execution receipt saved”只表示收据文件已写，目标结果以 `/goalstatus` 为准。新 herdr-direct 目标已经走本宿主与不可变 `result.json`；已有 `herdr_goal_bindings` 的历史目标仍保留常驻 Agent 的结果信封，不迁移、不重跑。

验证使用隔离临时项目、模拟有限 worker，不调用真实模型、不投递 Telegram、不读取真实历史数据库：

- `npm run check`：类型与现有协议回归。
- 在 `agent-workspace/` 运行 `npx tsx --import ./tests/helpers/isolated-environment.mjs --test tests/evidence-runner.test.ts tests/herdr-run-host.test.ts tests/runner-host-policy.test.ts`。覆盖 Pi 与自定义命令的模拟 Herdr 全路径、启动响应丢失、重复启动拒绝、admission 身份拒绝、pane 所有权、Windows 路径转义、真实监督器退出和修改产物拒绝。模拟 pane run 实际执行编码后的 PowerShell，再启动 host、原监督器和临时 fixture worker，不调用 Herdr 可执行文件。
- 在根目录运行 `powershell.exe -NoProfile -ExecutionPolicy Bypass -File launcher/test-runner-host.ps1`。实际执行临时工作台中的真实主脚本及 fake runtime，验证宿主透传和临时主实例环境恢复。
- Windows 实机 Herdr 冒烟：PowerShell 设置 `$env:WORK_PI_HERDR_SMOKE='1'` 后运行上述测试。测试实际创建独立 Herdr workspace、用正常 `EvidenceRunner` 路径启动模拟有限 worker、核对收据并只在最终执行收据存在后关闭它自己的 workspace。普通全量测试不自动操作 Herdr。

Herdr pane 通过 agent 目录所属工作台的 `launcher/common.ps1` 调用已有 `Initialize-WorkbenchEnvironment`，重新加载本地配置；不把凭据放进启动参数或收据。独立临时 agent 目录保留独立设置。真实 Herdr 冒烟还使用隔离工作台配置与测试环境变量，确认 worker 能读到配置，而 `request.json` 不包含其值。

历史版本曾通过真实 Herdr 冒烟；本轮默认宿主收敛仅完成模拟 Herdr 与真实 Windows 临时 worker 验证，未启用上述真实 Herdr 冒烟，也未验证真实模型、后台主验收和 Telegram 经新宿主的整条链路。源码合并不等于运行实例已经加载；重载与重启须避开正在执行的任务。
有限 worker 的 Herdr 可见性使用官方自定义集成接口：宿主仅在 HERDR_ENV、当前 pane/workspace 与本轮绑定一致时报告工作中。展示名称包含任务标题、执行/审查阶段；source 绑定 task/run/phase/pane，元数据按来源守卫，seq 单调。正常结束或可捕获启动错误后 release-agent 结束本来源生命周期，工作区保留“执行已结束·验收另查”或“执行异常·需核对”标签，不能把 idle/done 或标签当作验收/投递凭据。Agent 列表用于查看实际报告中的执行者，已结束工作区数量不等于活 worker 数，排队任务还没有执行者。

展示通信每次限时，失败只记本轮 presentation-errors.jsonl 和简短诊断，不改变执行收据或自动重试任务。宿主被强制杀死或 Herdr 通信故障时，可能无法撤销工作中来源；遇到残留须结合进程和收据核对，不能宣称图标或数量在所有崩溃场景都实时准确。不会修改用户 Herdr 全局布局或侧栏模板，也不为展示登记会话自动恢复命令。官方接口参考：https://herdr.dev/tui/docs/integrations/ 与 https://herdr.dev/tui/docs/cli-reference/。
