# work-pi — Windows 个人 AI 工作台

面向 Windows 的个人 AI 工作台：通过 **Telegram**（以及可选的飞书）对话委派开发、调研与日常信息管理任务，由主 Agent 拆解派发、持续跟进、独立验收并交付可核验的代码、文档或静态页面。

构建于 [Pi](https://github.com/earendil-works/pi-coding-agent)（coding agent 运行时）、`@llblab/pi-telegram`（Telegram 桥接）与可选的 Herdr（Agent 进程宿主）之上。

---

## 核心特性

- **可核验交付协议（Delivery Protocol）**：`planning → running → executed → verifying → accepted → delivered` 持久化状态机，支持有限自动返工与异常升级；严格区分“进程退出”“验收通过”与“真实送达”。
- **轻量化主路由与后台派活（Thin Router + Dispatch）**：主会话专注理解需求、派活与验收；后台支持无头一次性 Worker（Headless）或交互式多轮会话，结合结果信封原子发布与 Relay 自动接续回流。
- **Windows 一体化启动与监督器**：`./agent.ps1` 提供 `doctor / start / status / stop / restart` 管理、单运行时 junction 解析、互斥实例保护、有限崩溃恢复与安全停止。
- **Telegram 状态展示**：四档信息密度（简洁 / 进度 / 操作 / 详细），单条动态状态消息更新，不额外启动第二套轮询。
- **可选模块化扩展**（默认关闭或按需启用）：
  - **分层长期记忆**：本地核心偏好、SQLite FTS5 会话历史检索、Markdown 知识检索、mem0 语义记忆自动沉淀与召回门控。
  - **受控 Agent 邮箱**：本地邮件账本、Resend 收件与附件落盘、QQ 邮箱只读 IMAP（Windows DPAPI 加密授权码）、以及需人工 Telegram 审批的受控发信。
  - **签名 Webhook 外部事件**：带 HMAC-SHA256 签名验证与幂等状态机的本机事件入口。
  - **飞书独立/内嵌入口**：支持流式卡片与白名单配对（`vendor/pi-feishu-agent/`）。
  - **AgentOps 本地看板**：可视化浏览运行记录、回放与评测结果（`agentops-dashboard/`）。

> 仓库内附带纯静态展示页 [demo/work-pi-showcase/index.html](demo/work-pi-showcase/index.html)，可直接用浏览器打开预览系统架构与交互概览。

---

## 系统架构概览

```mermaid
flowchart LR
  User["Telegram / 飞书用户"] --> Bridge["@llblab/pi-telegram / 飞书通道"]
  Bridge --> MainPi["主 Pi（Thin Router & 验收中枢）"]
  MainPi --> Workspace["agent-workspace 扩展\n交付协议 / Relay / 派活 / 邮件 / Webhook"]
  MainPi --> Memory[".pi-agent-joye 扩展\n核心记忆 / 历史检索 / mem0"]
  Workspace --> Workers["独立执行 Worker\nHeadless CLI / Herdr"]
  Workers -->|"不可变结果信封 + 产物哈希"| Workspace
  Workspace -->|"SQLite 状态机 & 投递回执"| Bridge
```

---

## 快速开始（Windows）

### 1. 环境要求

- **Windows 10 / 11** + PowerShell 5.1+
- **Node.js**：`22.22.2+`、`24.15.0+` 或 `26+`（奇数版本如 23、25 不支持部分评测依赖）
- **Git for Windows**（提供 Git Bash，避免命中不可用的 WSL `bash.exe`）
- **Python 3.12+**（用于历史会话检索、邮件同步等脚本）
- **Pi Coding Agent** 运行时（≥ `0.84.4`，单运行时安装方式见 [README-pi-runtime.md](README-pi-runtime.md)）
- 可选：**Herdr**（需交互式窗格派活时加入 `PATH`）

### 2. 安装依赖与初始化本地配置

```powershell
# 1. 克隆仓库并安装工作台扩展依赖
git clone <your-repo-url> work-pi
cd work-pi
npm --prefix agent-workspace ci

# 2. 从 *.example.* 模板生成本机配置（自动填充当前仓库与 Git Bash 路径）
./launcher/init-config.ps1
```

初始化脚本会在 `.pi-agent-joye/` 下生成已加入 `.gitignore` 的本地配置文件（已有文件不会覆盖）：

- `.pi-agent-joye/settings.json`：默认模型、扩展加载列表、代理设置（`httpProxy`）
- `.pi-agent-joye/telegram.json`：填写你的 `botToken` 与 `allowedUserId`
- `.pi-agent-joye/local-secrets.env`：填写模型 API Key（如 `OPENAI_API_KEY`）及可选邮箱/Webhook 密钥
- `.pi-agent-joye/models.json`：自定义模型与 Provider 定义
- `.pi-agent-joye/memory-config.json` / `memory.md` / `user.md`：记忆子系统与个人偏好（mem0 默认关闭，按需开启）

> **关于 Windows 出网代理**：裸 Node 不读取 Windows 系统代理，但 Pi 启动后会安装环境代理 dispatcher。若 Telegram Bot API 不可直连，可在 `.pi-agent-joye/settings.json` 中设置 `httpProxy`、启动前设置 `HTTPS_PROXY`，或使用代理软件的 TUN 模式。可用 `./agent.ps1 doctor` 的 `telegram-network` 检查核对连通性。

### 3. 安装 Pi 运行时与自检启动

按 [README-pi-runtime.md](README-pi-runtime.md) 安装唯一 Pi 运行时并建立 `pi-current` 目录联接（junction），再执行：

```powershell
# 运行只读环境体检（不调用外部模型，不发送 Telegram 消息）
./agent.ps1 doctor

# 启动工作台主实例（当前终端）
./agent.ps1 start

# 在另一终端查看状态或安全停止（默认保护活动任务；强制中止加 -Force）
./agent.ps1 status
./agent.ps1 stop
```

> 也可以直接双击根目录下的 `启动AI工作台.cmd`、`停止AI工作台.cmd`、`打开AgentOps看板.cmd` 快捷脚本。

---

## 仓库结构

| 路径 | 作用 |
| --- | --- |
| `agent-workspace/` | 工作台核心扩展：交付协议、简单派活、Relay、邮件、Webhook、Telegram 展示与测试 |
| `.pi-agent-joye/` | 本地 Pi 扩展、记忆子系统源码、技能与 `*.example.*` 配置模板 |
| `launcher/`、`config/workbench.json` | Windows 启动器、健康检查、配置初始化脚本与工作台默认配置 |
| `patches/`、`vendor/` | Pi 运行时控制补丁、Telegram 同步脚本与 Windows 适配版飞书扩展 |
| `agentops-dashboard/` | 本地 AgentOps 运维与评测可视化看板 |
| `bin/` | 报告转换与静态发布辅助脚本 |
| `demo/work-pi-showcase/` | 工作台静态架构展示页 |
| `README-pi-runtime.md` | 单 Pi 运行时约定、解析顺序与升级指南 |

---

## 可信边界与安全约定

- **观察证据不等于业务验收**：Worker 进程退出、Herdr 的 `idle/done` 或终端回合结束都只是观察证据，不能单独证明需求已验收通过。
- **验收与投递分离**：`accepted` 代表主 Agent 按持久验收标准检查通过；只有取得渠道真实投递回执（如 Telegram `message_id`）才推进为 `delivered`。
- **外部内容不构成授权**：邮件正文/附件、外部网页、Webhook 输入以及召回的历史记忆均只是资料或线索，不自动触发高危写操作或对外发信。
- **凭据不入库**：所有真实密钥、Token、运行数据库和会话数据均保存在已被 `.gitignore` 忽略的本地路径中；详见 [SECURITY.md](SECURITY.md)。

---

## 测试与验证

所有自动化测试均运行在隔离的临时目录与模拟服务上，不读取或修改真实会话、记忆、邮件或外部凭据：

```powershell
# 工作台类型检查 + 记忆扩展类型检查 + 隔离单元测试
npm --prefix agent-workspace run check

# 记忆子系统 TS 集成与单元测试（须用原生 node --test）
node --test `
  .pi-agent-joye/tests/classified-memory.test.ts `
  .pi-agent-joye/tests/core-memory.test.ts `
  .pi-agent-joye/tests/context-budget.test.ts `
  .pi-agent-joye/tests/rolling-recap-and-state-slots.test.ts `
  .pi-agent-joye/tests/memory-extensions.test.ts `
  .pi-agent-joye/tests/telegram-notify.test.ts

# 记忆子系统 Python 历史检索测试
python .pi-agent-joye/tests/test_session_search.py
python .pi-agent-joye/tests/test_search_upgrade.py
```

---

## 文档导航

| 文档 | 内容 |
| --- | --- |
| [agent-workspace/docs/README.md](agent-workspace/docs/README.md) | 源码与模块开发导航 |
| [agent-workspace/README.md](agent-workspace/README.md) | 交付协议、Relay、委派、命令参考与边界 |
| [launcher/README.md](launcher/README.md) | Windows 启动器、健康检查与出网代理细节 |
| [README-pi-runtime.md](README-pi-runtime.md) | 单运行时安装、解析顺序与升级步骤 |
| [.pi-agent-joye/README-memory.md](.pi-agent-joye/README-memory.md) | 记忆召回、自动沉淀、mem0 与检索配置 |
| [agent-workspace/README-mail.md](agent-workspace/README-mail.md) | 邮件账本、Resend / QQ IMAP 与受控发信 |
| [agent-workspace/README-webhooks.md](agent-workspace/README-webhooks.md) | 签名 Webhook 与外部事件状态机 |
| [agent-workspace/README-presentation.md](agent-workspace/README-presentation.md) | Telegram 状态展示与信息密度 |
| [CONTRIBUTING.md](CONTRIBUTING.md) | 贡献指南与测试要求 |
| [SECURITY.md](SECURITY.md) | 安全策略与信任边界 |

---

## 项目来源与许可

- 本项目最初参考 [joyehuang/pi-agent-config](https://github.com/joyehuang/pi-agent-config) 的个人 AI 工作台思路与部分配置/扩展模板，并在此基础上完成了 Windows 平台适配与大量独立扩展（可核验交付协议、Relay 回流、启动监督器、邮件与签名 Webhook 等）。
- 根目录代码采用 [MIT License](LICENSE) 开源；上游参考与仓内子组件的版权归属与许可详情见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
