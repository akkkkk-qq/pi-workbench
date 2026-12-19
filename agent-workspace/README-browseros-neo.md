# BrowserOS neo 可回退试用

2026-10-21：neo 已弃用冻结，不再是默认、备选或自动恢复后端。下文仅保留历史实现记录，主 Pi 不注册旧工具、不启动旧接管或生命周期；旧任务需要时人工核查。现行浏览器使用 ego。

这是 work-pi 本地新增适配，复用 neo 官方 Windows 安装版本的 MCP；不是 Joye 上游实现，也不使用原版 BrowserOS 的内置 Agent 功能。

## 状态与边界

本地新增 [Browser Lifecycle Manager P0/P1](docs/browser-lifecycle-2026-10-18.md)：取消与恢复共用持久清理状态，pending 未对账或原生关闭未确认时继续占用账号；关闭响应丢失后只观察，不重发。代码已部署并重载主 Pi；2026-10-19 已验证真实模型和 Telegram 请求、故障取消与告警，以及共用取消协议触发的无故障自动关闭和后续任务领取。正常轮未发送 Telegram 取消命令，截图超时仍存在；见 [实机证据与边界](docs/browser-lifecycle-live-2026-10-19.md)。旧关联阻塞与复制说明承接另有 [接单修复](docs/task-intake-repair-2026-10-19.md)。双账号排队与安全策略仍是后续工作。

未配置 neo 时沿用原有 agent-browser。2026-10-13 经用户明确授权，实际 work scope 已启用可回退试用；neo 只有配置对应 scope 才会用于新任务。活动任务把 provider 与实际 neo 配置路径固定到 task-space.json；修改配置不会把活动任务偷偷切换到另一浏览器。

主 Pi 使用 `agent_browser`，Worker 使用同一个 `scripts/browser.mjs`。有限 Worker 保持 `--no-extensions`。`fill_many` 接受 `fields:[{ref,text}]`，映射到 neo 实际 `act.fields`。原接口继续保留。

## 隔离试用配置

先安装官方 neo，并启动专用、空白的 `--user-data-dir`。不要导入日常浏览器密码或 Cookie。只为待接入账号配置该 profile；个人和工作必须使用不同的 user-data-dir、配置文件与端口，不能用标签分组代替隔离。

在现有 `<agentDir>/browser/browseros-neo.json` 中配置（实际路径替换示例）：

```json
{
  "version": 1,
  "profiles": {
    "work": {"configPath": "D:/AgentBrowser/neo-work/.browseros/config.json"}
  }
}
```

MCP 地址从该文件的 `ports.proxy`（或明确存在的 `ports.server`）读取，不能复制示例端口。该文件必须来自已初始化的专用 neo profile；无需一直保持窗口打开。2026-10-14 新任务 acquire 默认自动打开该 profile 的 Default 窗口，已有窗口直接复用。只执行当前安装版本已实测的启动参数，不导入其他浏览器数据。设置该 scope 的 `autoStart:false` 可关闭自动启动。

启动意图与结果保存在该 profile 的 `.browseros/work-pi-startup/receipt.json`。启动超时、意图未知或收据不完整时保留现场，不能反复启动。Windows 更新弹窗仅在本次新启动进程身份、专用 profile、窗口标题和按钮文字全部吻合时按“Remind me later”；不安装更新。首次初始化仍需安装并产生真实 profile 配置，此步骤不在每次任务重复。

活动任务断线、端口变化、会话丢失或页面消失时仍保留不确定性，不调用自动启动、不创建替代页面、不重放动作。恢复时先核对原 task/run/page 与回执；不能把“能启动浏览器”当成“已恢复业务任务”。

独立测试进程可设置 `PI_AGENT_BROWSER_STATE_DIR` 指向临时浏览器证据目录；它只替换浏览器状态根目录，不改变 Pi 运行时、模型凭据或 agent 目录。不要把测试覆盖写入用户级环境变量，也不要给在线主实例设置它。

主 Pi 扩展代码更新后只在空闲时重载；新 Worker 继承新说明。2026-10-13 已按相关入口部署并在主实例空闲时原生重载；后续已按用户授权启用 work 试用配置，使用独立专用 profile。入口同时检查专用后台进程身份和 MCP 端口归属，拒绝端口复用造成的跨 profile 连接。桌面专用快捷方式打开该 profile，不使用默认 neo 快捷方式代替。

## 原生人工交还

- 普通填写和点击沿用已有任务授权，不逐步询问。缺少必要信息或需要验证码/MFA 时才 `handoff`，可传 `reason`、`kind`。
- 先持久化 `user` 状态，再调用 neo 的 `request_human_help`。等待期间所有页面操作都被拒绝；状态查询不检查页面内容。Telegram 只发送一次简短提示，用户直接在 neo 交还。
- `await_human_help` 只接受原生 `resolved`，旋转 generation 并读取同一页面的新快照。Telegram 文字和模型的 `user_confirmed` 均不能代替原生交还，也不批准发布、删除或付款。
- 主 Pi 的后台仅在原 Pi session 空闲时消费交还、唤醒原 task/run；不会在新会话里恢复旧任务。发送意图先落盘，发送结果未知时不重复唤醒。此窗口需要人工对账，不能宣称恰好一次执行已解决。
- Worker 在 `handoff` 的 CLI 调用加 `--wait-human`，通过 MCP 等待，不读 stdin、不加载扩展。交还后 CLI 返回新 generation 和页面快照，原 Worker 继续。Worker 已退出时不得自动启动一个新 Worker 重跑。

neo 当前请求单次等待可持续约 75 秒。等待过期、请求取消或服务断线保留页面和任务；取消期间的迟到交还不能恢复。任务取消时若页面仍由人控制，适配只停止自动动作并保留现场，不关闭窗口。此类空间继续占用，须人工核查后再清理，不按超时抢占。

本地状态记录不保存填写文本、页面脚本或人工留言。neo 自身有本地审计/回放：本次没有实测真实密码的遮蔽行为，因此真实凭据只由用户直接在浏览器输入，不经工具参数、请求文件或聊天。

## 验证入口

```powershell
# 两个终端：先启动无凭据模拟站点，再读取其实际动态地址测试。
node scripts/browseros-fixture.mjs "$env:TEMP/neo-fixture.json"
node scripts/browseros-verify.mjs 'D:/AgentBrowser/neo-work/.browseros/config.json' "$env:TEMP/neo-fixture.json"
npm run check
```

脚本创建独立证据目录，检查批量填写、单次提交、结果、截图、跨 CLI 进程任务会话与测试 Cookie；不声明真实账号登录成功。测试会关闭自己创建的已完成测试标签，不清理 profile。

`node scripts/browseros-startup-verify.mjs <停止运行的独立测试 profile/.browseros/config.json>` 另验冷启动、实际工具调用、中文空格路径与新 Worker 复用。只能指向无凭据测试目录；脚本拒绝已经运行的 profile，不关闭用户窗口。相关证据见 [自动启动实测](docs/browseros-neo-startup-verification-2026-10-14.md)。

`browseros-model-verify.ps1` 通过实际工作台解析器和环境初始化启动短期 Pi，选择当前配置的模型。用 Windows PowerShell 5.1 执行，与现有 launcher 保持一致；`main-tool` 加载工作台扩展并仅启用 agent_browser，`worker` 不加载任何扩展。两个模式使用临时数据库、浏览器状态和输出文件。模型失败单独记录，不能归因于浏览器。

## 回退

未启用 neo 配置时无需回退，现有浏览器保持默认。启用后，先确认当前浏览器任务已结束，或明确保留其未知/人工现场；将 browseros-neo.json 中对应 scope 移除，新任务恢复 agent-browser。活动 neo 任务仍固定到原 provider，不会静默重放到旧浏览器。不要删除 task-space.json 强行解除占用，不移动或删除现有 profile。若撤销代码，在空闲时恢复本次相关文件并重载主 Pi；不要覆盖实际运行目录的其他未提交改动。

实测结果与未验证项见 [2026-10-13 验证记录](docs/browseros-neo-verification-2026-10-13.md)。

主 Pi 的原生交还还绑定实际控制实例及 Windows 进程创建时间；同会话的活跃副本不得抢先消费。控制进程退出后的接回必须证明原实例已消失，不按超时抢占。[最新验收与限制](docs/browseros-neo-acceptance-2026-10-14.md)。

原生续作收尾通过现有工作 Bot 发一条简短网页结束通知，单独记录发送意图和真实 Telegram 消息回执；后台关闭回执不代替通知回执。投递结果未知时不自动重发，详情见最新验收记录。

新后台原生续作会把该轮实际最终答案关联到原 task/run/nativeResume，通过工作 Bot 发件记录投递；最终答案产生前不使用固定“已结束”提示代替结果。恢复先核对投递 intent/回执，不能因用户未看到消息就重跑网页。

Telegram 读取网页标题、摘要或文字时不默认追加截图；只有用户要求图片或确需视觉验收时才截图，并通过已有 telegram_attach 交付。只得到本地 path 不算用户已收到。登录、验证码和含个人信息页面仅在明确授权范围内截图。该行为是模型指导，实际调用与附件投递仍须分别核对。Windows neo 截图仍存在超时，未验证的 CDP 替代方案不进入发布路径，见[可靠性修复与已知限制](docs/browser-reliability-2026-10-19.md)。
