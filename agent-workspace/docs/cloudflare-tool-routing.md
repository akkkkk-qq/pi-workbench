# Cloudflare 工具分工与操作

2026-11-06 初验：实际工作台通过 Pi 1.4 原生 MCP 添加 `cloudflare-api`，原 Exa 配置保持不变。用户完成 OAuth 后，原生 CLI 确认四个工具 `docs`、`search`、`execute`、`whoami` 已连接。使用同一运行时的 MCP 连接与凭据机制调用 `whoami` 成功，并执行 `GET /accounts`，返回成功且账户数量为 1。查询输出仅保留数量和身份响应哈希，没有资源写入。该验证没有调用模型，不证明活动主 Pi 已重载策略、模型会正确选择工具或 Telegram 端到端通过。

本轮工作树 `npm run check` 通过，662 项通过、5 项跳过。四个文件核对实际目录基线并备份后同步到 `<WORK_PI_ROOT>`，实际目录 `npm run check` 也通过，800 项通过、5 项跳过。两份测试数量不同，分别报告，没有将工作树结果替代实际目录结果。未重启或重载运行中的主 Pi，当前会话需在空闲时执行 `/reload` 后核对 MCP 工具可见性。

按任务选择当前会话可用的入口，操作范围沿用用户已有授权。本文记录本地新增的工具分工策略，不代表 Cloudflare 写操作或部署已验证。

## 选择入口

| 任务类型 | 首选入口 | 失败与证据规则 |
| --- | --- | --- |
| 公开文档、产品资料与公开状态查询 | 当前可用的搜索或 API | 记录来源、查询范围与未知项。 |
| Cloudflare 账户资源查询、已授权资源管理 | 主 Pi 当前可用的原生 MCP 或 API | 操作前核对账户、资源、环境与权限，结果保留脱敏回执。 |
| 项目构建 | 项目既有构建脚本 | 核对脚本与项目目录，记录真实退出码与构建产物。 |
| 已有 Wrangler 配置的 Cloudflare 项目本地开发、dry-run、部署与回滚 | 目标项目的 Wrangler | 核对配置与发布目标，记录真实退出码及版本或部署回执。 |
| 登录、验证码、仅界面可做的操作、视觉验收 | ego lite | 读取官方技能，沿用空间登记、人工接管与当前模型验图规则。 |

工具缺失、认证不足或权限不匹配时，先报告具体缺口及已完成的只读核查。不要自动转浏览器执行写操作。任何入口提交结果未知时，核查原操作、资源状态与回执，保留不确定性，不换入口重放。

## 接入主 Pi 原生 MCP

在固定工作台入口使用原生 Pi 命令。运行时通过现有解析器选择，遵守 [单运行时约定](../../README-pi-runtime.md)，不另装一套 Pi 或 agent 目录。

```powershell
pi mcp add cloudflare-api --url https://mcp.cloudflare.com/mcp
pi mcp login cloudflare-api
```

登录由用户在 OAuth 页面完成，不读取、复制或记录凭据。配置使用当前 Pi 原生 MCP 格式，不复制旧 adapter 的 auth 或 lifecycle 字段。需要 `/reload` 时先确认主 Pi 空闲，避开正在执行的任务。

本次初验仅执行只读权限验证。授权页面若不能提供所需范围，报告实际范围与缺口，保留未验证项。提示词中的“只读”不是权限强制，必须核对 OAuth 授权范围与实际工具请求。连接成功只证明连接，不能据此宣称资源写入、Wrangler 发布或 Telegram 投递已验证。

原生 Pi 接入命令参考 [Cloudflare 的 Pi 配置说明](https://developers.cloudflare.com/agent-setup/pi/)，服务入口参考 [Cloudflare 官方 MCP 仓库](https://github.com/cloudflare/mcp)。本机 Pi 1.4 CLI 已核对支持原生 MCP 命令。后续更换账户或权限时，需重新验证 OAuth 与账户查询，不能沿用本轮证据。

## 给正式交付 Worker 提供证据

Pi 1.4 提供内建 MCP。正式交付 Worker 由 `src/evidence-runner.ts` 使用 `--no-mcp` 启动，主 Pi 可用的 MCP 不会因此成为 Worker 能力。

需要账户资料时，由主 Pi 在授权范围内查询，再把脱敏结果、资源标识、查询时间和未确定项写入任务交接。Worker 使用这些证据完成项目工作。资料不足时保留缺口，由主 Pi 补查，不删除隔离参数，不把凭据放进提示词、收据或产物。

## 核对项目与交付证据

项目构建使用既有脚本。已有 Wrangler 配置的 Cloudflare 项目在本地开发、dry-run、部署或回滚前，确认目标项目目录、Wrangler 配置、账户、环境和本次授权。使用项目已有版本，先完成构建或 dry-run，再依据授权执行发布或回滚。

Wrangler 成功回执证明对应命令的结果。页面加载、视觉验收与真实投递仍需各自证据。截图前读取 [原生验图边界](ego-native-image-boundary.md)。登录接管、结果未知、截图重试和空间结束沿用 [ego 接入说明](ego-upstream-integration-20261020.md) 及当前运行时注入策略。

本策略通过 `src/ego-browser-policy.ts` 注入主 Pi 提示词，`.pi-agent-joye/AGENTS.md` 同步入口选择。它不新增运行时路由器，也不改变原有验收、投递和恢复协议。
