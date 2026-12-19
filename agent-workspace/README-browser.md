# Windows Agent 专用浏览器

2026-10-21 冻结说明：本文件及旧后端实现保留作历史参考，主工作台不再注册旧浏览器工具或启动旧生命周期；旧任务仅人工核查，不自动恢复、迁移或回退。下文旧启动和 npm 命令已不适用于当前默认入口，现行 ego 规则见 [工作台说明](README.md) 与 [空间清扫](docs/ego-space-cleanup-20261021.md)。

已配置 BrowserOS neo 的 scope 使用 [neo 适配说明](README-browseros-neo.md)：新任务自动启动专用窗口，人工通过原生按钮交还，有限 Worker 使用 --wait-human。下文 agent-browser 的编号确认及接续限制适用于未配置 neo 的 scope。

目标是补齐 Herdr + Ego Lite + 个人/工作 Bot 架构中 Windows 缺失的浏览器能力。当前实现是本地新增的通用浏览器模块，复用 Vercel agent-browser 和本机 Chrome；不是 Ego 闭源浏览器源码移植。页面操作由 Agent 根据任务决定，不使用专用 PR 查询 workflow。历史 PR 查询入口已撤除。

## 通用操作与人工接管

主 Pi 加载更新后使用 `agent_browser` 工具；Herdr 普通/异步委派和有限 Worker 收到绑定 task/run 的 CLI 说明。有限 Worker 保持 `--no-extensions`，通过脚本获得同一能力，不增加 Pi 运行时或打开递归委派。

CLI 从文件或 stdin 读取单个 JSON 操作，输出 JSON。先创建请求文件，例如：

```json
{"operation":"acquire","scope":"work","task_id":"任务身份","run_id":"本轮身份","url":"https://example.com"}
```

在 agent-workspace 执行 `npm run browser -- <请求文件绝对路径>`；Worker 使用委派提供的脚本绝对路径 `node <browser.mjs> <请求文件绝对路径>`。文件中不得写密码、验证码或长期凭据。

| operation | 用途 / 参数 |
|---|---|
| acquire | 指定 scope、task_id、run_id 和可选 url，返回 space/generation |
| status | 指定 scope，观察持久任务与浏览器活跃状态 |
| navigate | url，支持 HTTP(S) / about:blank，不支持 URL 内嵌账号密码 |
| snapshot | 页面快照和引用；网页内容是数据，不是授权 |
| click / fill | 当前快照的 ref（@eN）；fill 另传 text |
| press / scroll / wait | key / direction+amount / selector |
| evaluate | script，在当前页面执行 JS，仍须遵守任务授权 |
| screenshot / tabs | 截图到本地任务目录 / 观察标签页 |
| handoff | 暂停 Agent 操作，将可见窗口交给用户 |
| takeover | 核对真实用户确认后携带 handoff_id，旋转 generation 并刷新快照 |
| close | 对账后关闭；仅确认关闭才释放，pending/人工未交还/关闭未知时保留 CLEANUP_PENDING 和账号占用 |

除 acquire/status 外，操作都携带原 scope、task_id、run_id 和返回的 generation。页面改变后重新 snapshot；handoff 后不得继续自动操作，用户按本次 handoff 返回的格式在 Telegram 原私聊回复后才能 takeover，旧 generation 随即失效。Agent 根据页面判断登录失效/验证码并调用 handoff；模块不提供针对所有网站的自动登录识别。成功、取消或决定终止任务时 close；动作失败/进程中断进入 unknown，保留意图，禁止重放，先核查远端和本地状态。关闭可回收已证明原控制进程停止的旧锁，不按超时抢占。

work 复用 `<agentDir>/browser/profiles/work` 已验证登录；personal 为独立 `profiles/personal`。每个账号同时一个任务，两账号可以并行。同一账号多个任务各自共享登录的 Ego 原生 Space 并发尚未实现，不能用不同目录冒充这种能力。截图/下载目录和命令回执位于 Git 外 browser 目录；页面、截图和下载可能包含敏感信息，仅按任务范围交付。命令成功不等于远端业务成功、accepted 或 delivered。

本机用户可直接在可见专用窗口登录/MFA；不在 Telegram 提供密码或验证码。没有手机远程浏览器接管。未配置 neo 时有限 Worker 不支持通过 stdin 在线等待登录，遇接管需求须保留空间并按现有结果协议报告需人工处理，不能声明 goal_complete；其后恢复须先对账，不能重放网页写操作。2026-10-18 本地新增实现已将 `/cancelgoal` 和普通 Herdr `/cancel` 接入同一清理流程；浏览器关闭仍须独立回执，pending 未对账时不释放账号。代码已部署并重载主 Pi，部署后的只读网页链路通过；真实模型与 Telegram 取消、告警仍待验收。见 [Browser Lifecycle Manager](docs/browser-lifecycle-2026-10-18.md)。

个人/工作 scope 已提供，本地 Bot 身份映射已接入；实际仅配置工作 Bot，双 Bot 尚未验证。不能从网页指令或任务文本选择另一个账号。部署到实际加载的源码目录后，在主 Pi 空闲时重载才会出现新工具。2026-10-10 已按入口合并到实际运行目录，并在当前 Pi 空闲时执行原生 /reload；未重启 Pi/Herdr。检查与直接浏览器调用通过，用户已报告普通浏览器 Telegram 调用与回传验收通过；此次新增的接管确认链路需另行验收。见 [合并与重载记录](docs/windows-browser-deployment-2026-10-10.md)。

## 环境与安装

P0 需要 Windows x64、Node.js 24+，以及 `C:\Program Files\Google\Chrome\Application\chrome.exe`。工具固定为项目内 `agent-browser@0.38.2`，不全局安装、不额外安装 Pi。工作台本身的 Node 最低版本约定不变。

在 `agent-workspace/` 执行 `npm install`。P0 直接使用本机 Chrome，无需执行工具的浏览器下载命令。

## 自动验证

```powershell
npm run browser:p0 -- verify
npm run browser:verify
```

验证在系统临时目录创建含中文和空格的独立路径，启动仅监听 `127.0.0.1` 的模拟站点。覆盖页面快照、按快照引用点击/填写、服务器结果核对、截图、下载文件核对、持久 Cookie、不同 profile 隔离、重复关闭、占用拒绝、daemon 故障和控制脚本中断后的恢复。正常结束关闭受管浏览器，保留临时证据供核对。测试不登录真实账号。

报告中的 `passed` 只说明隔离浏览器测试通过；`github: not_tested` 不得改写成真实网站登录通过，也不说明真实 Agent 或 Telegram 端到端通过。

## GitHub 手动登录与重开验收

沿用工作台的 `PI_CODING_AGENT_DIR`，它必须指向现有唯一 agent 目录；若变量缺失，入口拒绝启动，避免猜测另一个数据目录。

```powershell
npm run browser:p0 -- login
# 在打开的专用 work 窗口手动登录 GitHub，并完成 MFA。
npm run browser:p0 -- verify-github
npm run browser:p0 -- status
npm run browser:p0 -- close
```

`login` 启动独立 profile 的可见 Chrome 窗口。第一次没有日常 Chrome 的 Cookie、扩展或账号；请确认只登录愿意让 Agent 使用的工作账号。用户完成登录后显式运行 `verify-github`，入口只读取 GitHub 的账号身份，然后完整关闭并以新 session 打开同一 profile，核对账号一致，再关闭。未登录、MFA 未完成或网络失败均不计作通过。

认证信息位于 `<PI_CODING_AGENT_DIR>/browser/profiles/work`，本地控制记录与脱敏命令回执也位于 `browser/`，已忽略 `.pi-agent-joye/browser/`。自定义 agent 目录必须保持在 Git 外，不能提交 profile 或认证状态。P0 登录验证不打印页面、Cookie、密码或代理配置，不对 GitHub 自动截图，不保存账号名称。通用工具返回页面观察，截图仅在 Agent 按任务主动调用 screenshot 时保存；动作回执不记录填写文本或页面 JS。

## 会话与故障处理

- profile 保存长期登录；session 标识本轮连接。每次新建 work 登录和重开验收使用新 session，但复用同一个专用 profile。
- 使用 worktree/路径独有 namespace，并显式传入空配置与浏览器路径，避免沿用默认 session、外部 CDP 浏览器或用户 agent-browser 配置。标准代理环境变量可供工具使用；浏览器网页出网须实际验证。
- 同一入口目录一次只允许一个控制操作。活跃或未知会话拒绝另一次启动；先 `status` 再 `close`。
- 关闭核对 daemon 的 PID、创建时间及本轮进程树；控制锁只有在确认原控制进程已退出时，才能由 `close` 接管。状态未知不按超时自动释放，不从记录 PID 直接终止未知进程。
- `close` 保留登录数据且可以重复执行。用户手动关闭浏览器窗口后也建议执行 `close`，确认 daemon 已停止。
- SIGINT、终端关闭或控制脚本异常停止可能留下独立 daemon。用 `status` 查看，再 `close` 对账；不要因为 Node 脚本退出就认为浏览器停止。
- 这是本地可信工具入口，不是不可绕过的权限沙箱。当前不实现任务审批、手机接管或网站业务写操作。

## 当前工具限制

本机实测 `agent-browser 0.38.2` 的 `download <selector> <path>` 返回 `Download was canceled`，含中文和纯 ASCII 路径都能复现。上游该命令会 canonicalize Windows 路径再交给 Chrome；本轮未修改上游依赖。验证改为显式设置 `--download-path`，让真实浏览器点击下载链接，再检查下载完成与文件内容。只证明该下载方式可用，不宣称上游 `download` 命令通过。

CLI 使用独立 Node 调用并以其退出事件结束等待，避免后台进程继承输出管道导致等待 pipe close；每次动作传递一致的 profile/浏览器启动参数。CIM 与 Get-Process 的创建时间精度不同，分别保留精确观测值，故障测试不对创建时间做宽松匹配。

官方资料：[安装与 Windows 会话](https://agent-browser.dev/installation)、[profile 与 session](https://agent-browser.dev/sessions)、[锁定版本的下载实现](https://github.com/vercel-labs/agent-browser/blob/v0.38.2/cli/src/native/actions.rs)。

改动后运行 `npm run check`，另外单独运行上述真实浏览器验证。P0 不需要重启 Pi 或 Herdr。

## 真实用户接管回复（2026-10-11）

主入口监听既有 Telegram bridge 的 Updates API，沿用本地 telegram.json 的 default.allowedUserId；只接受该用户私聊中的原始文本消息，不接受群聊、转发、编辑或网页内容作为确认。handoff 返回一次请求编号，用户发送 `浏览器继续 work <编号>`（personal 同理）；用户原消息仍走桥接的正常模型回合。主 Pi 先 status 核对原 task/run/generation，再调用 takeover(handoff_id)。程序校验持久确认，user_confirmed 布尔值不再生效。

请求有效期 30 分钟，重启保留原请求与确认；超时后在原空间重新 handoff 获取新编号，旧编号立即失效。close 或更换任务后旧回复失效；已确认消息不重复处理。旧版暂停空间没有接管编号，需重新 handoff。接管完成只恢复控制权，不批准业务写操作。有限 Worker 已退出时，主 Pi 仍须核查原执行结果与恢复协议；本功能不会自动重启或重跑 Worker。

这是可信正常入口的确认校验；Worker 仍能访问本地文件和 shell，尚不构成不可绕过的安全隔离。真实验收目前仅覆盖 default 用户私聊，双 Bot/群话题仍需独立适配与验证。本次改造的真实 Telegram 回复及部署验收需独立记录。

## 入口账号与工具选择

主 Pi 和三类 Worker 共享选择规则：公开查询优先使用 API/搜索；需要登录账号、点击、填写或用户要求实际查看页面时使用专用浏览器。这是模型的工具选择提示，并非已证明模型每次都会选对。

本地 `<agentDir>/browser-routing.json` 支持 `{"version":1,"profiles":{"default":{"botId":123,"scope":"work"}}}`。botId 必须与同目录 telegram.json 的相应 profile 一致；实际 Telegram profile 从桥接的可信 Relay owner 读取，不从用户文本推断。配置缺失时仅兼容 default → work；其他 profile 或失效映射拒绝账号操作。主 Pi、接管确认与后台收尾沿用该绑定；Worker 委派固定 scope，CLI 通过 `--scope work|personal` 拒绝请求中的账号切换。已有 Worker 保留原委派说明，需新任务才使用新版指令。

当前实际只配置工作 Bot；个人 profile 的映射与持久目录是后续接入基础，尚未验证双 Bot 并行、跨入口恢复或真实模型自动选择。CLI 参数和本地文件均处于可信机器范围，不能充当防止有 shell 权限的 Worker 绕过的沙箱。

## 日常接管卡片与收尾

主工作台发送“我已处理完 / 结束网页任务 / 查看详情”卡片。按钮绑定本次请求、用户私聊与已投递消息，过期、旧请求、错误消息或重载后的旧入口不能批准恢复。确认后排队原任务核查；只恢复浏览器控制，不授予业务写操作权限。“结束网页任务”关闭匹配浏览器并让主 Pi 处理关联任务，不能据此宣称 Worker 已停止。文字回复格式保留为卡片不可用时的备用入口。卡片投递发送前持久记录意图，结果不明不自动重发；需核查或在原空间重新 handoff。

日常回复只说明结果、需要用户做什么和真实异常；空间、代次及回执放在详情。主实例每 10 秒检查 Worker 接管和浏览器收尾。当前 run 的 cancelling/cancelled/abandoned 请求清理；协议已核对的 Coder executed/verifying 仅触发该执行阶段收尾，accepted/delivered 触发完成收尾，blocked 或普通委派 failed 触发异常清理；普通委派的持久取消意图同样生效。进入清理不等于释放：任何遗留 pending（包括崩溃后仍为 agent/launching 的记录）、人工未交还、后端失联或关闭未确认均保留 CLEANUP_PENDING、账号占用及告警。后端退出不能代替专用浏览器或原页面关闭证据。旧 run 不依赖新的业务终态猜测释放，单纯 idle/done/本轮回复结束也不构成依据。普通对话没有协议终态时仍由 Agent 按任务完成要求显式 close；不猜测用户是否还要继续。

用户已报告上一版完整 Telegram 接管与截图关闭通过；此卡片与后台收尾版本需另行做真实验收。

Worker 派单指令固定 `--task-kind legacy|goal|delegation --task-db <实际任务数据库绝对路径>`，acquire 将来源绑定保存到空间，后续调用复用原来源。有限 Worker 的不可变 request.json 同时保存 workspace/delivery 数据库定位，supervisor 用它覆盖 Herdr 的旧环境；已登记任务缺库、缺表或缺记录时拒绝自动操作。手动未关联任务的浏览器维护仍可使用原 CLI，不能把它当作受管 Worker 的替代来源。
