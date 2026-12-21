# Pi Workbench

[![pr-fast-check](https://github.com/akkkkk-qq/pi-workbench/actions/workflows/pr-fast-check.yml/badge.svg)](https://github.com/akkkkk-qq/pi-workbench/actions/workflows/pr-fast-check.yml)
[![windows-check](https://github.com/akkkkk-qq/pi-workbench/actions/workflows/windows-check.yml/badge.svg)](https://github.com/akkkkk-qq/pi-workbench/actions/workflows/windows-check.yml)
[![MIT License](https://img.shields.io/badge/License-MIT-blue.svg)](https://github.com/akkkkk-qq/pi-workbench/blob/main/LICENSE)
[![Live Showcase](https://img.shields.io/badge/Live%20Showcase-GitHub%20Pages-0ea5e9.svg)](https://akkkkk-qq.github.io/pi-workbench/)

**Windows 个人 AI 工作台实战配置与扩展蓝图**

> **先说定位**：这不是一个“下载即用”的商业一键安装包，而是一份在 Windows 上长期实战打磨出来的 **Pi 配置、扩展源码与工程蓝图**（附带 1200+ 项隔离自动化测试）。
>
> 你可以**按需拆走任意单个模块**——例如 Windows Git Bash / 代理避坑、可核验交付状态机、分层长期记忆、飞书 Windows 通道、受控 Agent 邮箱与签名 Webhook——也可以直接套用仓库内的配置模板完整复刻整套工作台。

- **在线架构与交互展示**：[https://akkkkk-qq.github.io/pi-workbench/](https://akkkkk-qq.github.io/pi-workbench/)（仓库内纯静态副本：[demo/work-pi-showcase/index.html](demo/work-pi-showcase/index.html)）
- **核心底座**：构建于 [Pi](https://github.com/earendil-works/pi)（coding agent 运行时）、`@llblab/pi-telegram`（Telegram 桥接）与可选的 Herdr（Agent 进程宿主）之上，通过 Telegram / 飞书对话委派开发、调研与信息管理任务。

---

## 系统架构概览

```mermaid
flowchart LR
  User["Telegram / 飞书用户"] --> Bridge["@llblab/pi-telegram / 飞书通道"]
  Bridge --> MainPi["主 Pi（Thin Router & 验收中枢）"]
  MainPi --> Workspace["agent-workspace 扩展\n交付协议 / Relay / 派活 / 邮件 / Webhook"]
  MainPi --> Memory[".pi-agent 扩展\n核心记忆 / 历史检索 / mem0"]
  Workspace --> Workers["独立执行 Worker\nHeadless CLI / Herdr"]
  Workers -->|"不可变结果信封 + 产物哈希"| Workspace
  Workspace -->|"SQLite 状态机 & 投递回执"| Bridge
```

---

## 按需自取菜单

不想整套照搬？直接从下表挑你需要的模块参考或复用：

| 模块 | 解决什么问题 | 目录 | 能否单独复用 | 深入文档 |
| --- | --- | --- | --- | --- |
| **核心工作台与交付协议** | `planning → running → executed → verifying → accepted → delivered` 持久化状态机、后台派活（Headless / Herdr）、结果信封原子发布、Relay 自动接续与 Telegram 四档状态展示 | [agent-workspace/](agent-workspace/) | 可作为独立 Pi 包加载，或拆出交付协议/展示子模块 | [agent-workspace/README.md](agent-workspace/README.md)、[开发导航](agent-workspace/docs/README.md)、[Telegram 展示](agent-workspace/README-presentation.md) |
| **Windows 启动监督与避坑** | `./agent.ps1` 体检/启停/有限崩溃恢复、单实例互斥、Git Bash 自动定位（避开不可用 WSL `bash.exe`）与出网代理探测 | [launcher/](launcher/)、[.pi-agent/extensions/windows-bash-path.ts](.pi-agent/extensions/windows-bash-path.ts) | `windows-bash-path.ts` 单文件即插即用；启动脚本可按需裁剪 | [launcher/README.md](launcher/README.md)、[README-pi-runtime.md](README-pi-runtime.md) |
| **分层长期记忆** | 核心偏好注入、SQLite FTS5 会话历史检索、Markdown 知识检索、上下文预算控制、mem0 语义召回门控与自动沉淀 | [.pi-agent/](.pi-agent/) | 各 extension（`memory-inject`、`pi-session-search.ts`、`context-budget.ts` 等）可单独摘取 | [.pi-agent/README-memory.md](.pi-agent/README-memory.md)、[知识检索](.pi-agent/README-knowledge.md)、[上下文预算](.pi-agent/README-context-budget.md) |
| **受控 Agent 邮箱与签名 Webhook** | 本地邮件账本、Resend 收件与附件落盘、QQ 邮箱只读 IMAP（Windows DPAPI 加密）、Telegram 人工审批发信；以及 HMAC-SHA256 验签与幂等事件状态机 | [mail.ts](agent-workspace/src/mail.ts)、[qq-mail.ts](agent-workspace/src/qq-mail.ts)、[webhook-ingress.ts](agent-workspace/src/webhook-ingress.ts)、[external-events.ts](agent-workspace/src/external-events.ts) | 独立模块与脚本，按配置开启，默认关闭 | [agent-workspace/README-mail.md](agent-workspace/README-mail.md)、[agent-workspace/README-webhooks.md](agent-workspace/README-webhooks.md) |
| **飞书 Windows 通道** | 独立于 Telegram 的飞书入口：CardKit 原生流式卡片 / Card 2.0 降级、图片/文件双向收发、白名单配对与 Windows 后台守护 | [vendor/pi-feishu-agent/](vendor/pi-feishu-agent/)、[launcher/feishu.ps1](launcher/feishu.ps1) | 可完全独立于主工作台运行 | [vendor/pi-feishu-agent/WINDOWS.md](vendor/pi-feishu-agent/WINDOWS.md)、[原 README](vendor/pi-feishu-agent/README.md) |
| **Pi 运行时补丁** | 面向固定版本 Pi 与 `pi-telegram` 的对象能力级内部输出静默与 worker 隔离补丁，带哈希校验、备份与回滚 | [patches/](patches/) | 仅在对齐精确基线哈希时应用 | [pi-runtime-control](patches/pi-runtime-control/README.md)、[pi-runtime-control-1.4](patches/pi-runtime-control-1.4/README.md) |
| **AgentOps 本地看板** | 本地可视化查看未完结交付卡点、评测成绩单、对照实验回放以及 Token / 缓存 / 记忆用量大盘 | [agentops-dashboard/](agentops-dashboard/) | 独立 Vite + 本地只读服务，可单独启动 | [agentops-dashboard/README.md](agentops-dashboard/README.md) |

---

## 核心配置模板速查

仓库只提交不含凭据的模板文件；运行 `./launcher/init-config.ps1` 会自动把 `__WORKSPACE_ROOT__` 与 `__GIT_BASH_PATH__` 替换为当前机器路径，并在 `.pi-agent/` 生成已被 `.gitignore` 忽略的本地文件（已有文件默认跳过不覆盖）：

| 模板 / 配置文件 | 作用与关键字段 |
| --- | --- |
| [config/workbench.json](config/workbench.json) | 工作台编排配置：崩溃恢复预算（`crashRecovery`）、派活模式（`dispatch.mode` / `defaultMode` / `workers` / `fallback`）、Herdr 与飞书开关 |
| [.pi-agent/settings.example.json](.pi-agent/settings.example.json) | Pi 主配置：默认 Provider / 模型、Git Bash `shellPath`、`packages` 与扩展加载清单、压缩阈值及可选 `httpProxy` |
| [.pi-agent/models.example.json](.pi-agent/models.example.json) | 自定义 OpenAI 兼容 Provider 与模型参数定义（`apiKey` 通过 `$OPENAI_API_KEY` 等环境变量引用，不写明文） |
| [.pi-agent/memory-config.example.json](.pi-agent/memory-config.example.json) | 记忆子系统配置：FTS5 会话检索、召回预算与阈值、`mem0`（默认 `enabled: false`）、自动沉淀与召回门控 |
| [.pi-agent/telegram.example.json](.pi-agent/telegram.example.json) | Telegram 桥接配置：填写个人 `botToken` 与白名单 `allowedUserId` |
| [.pi-agent/local-secrets.example.env](.pi-agent/local-secrets.example.env) | 本机密钥环境变量模板：模型 API Key、可选出网代理、Resend/SMTP 邮箱凭据及 Webhook HMAC 密钥 |
| [.pi-agent/memory.example.md](.pi-agent/memory.example.md) / [user.example.md](.pi-agent/user.example.md) | 稳定长期记忆与个人沟通偏好模板（复制为 `memory.md` / `user.md` 后本地维护，切勿写入密钥） |

### Windows 实战三个高频避坑点

1. **出网代理（Telegram Bot API 不可直连时）**：裸 Node 进程**不读取** Windows 系统代理，也不自动读 `HTTPS_PROXY`；但 Pi 启动后会安装环境代理 dispatcher，优先读取 `settings.json` 中的 `httpProxy` 或环境中的 `HTTPS_PROXY`（代理软件的 TUN 模式同样有效）。检查连通性请直接运行 `./agent.ps1 doctor` 看 `telegram-network`（同时探测直连与代理两条链路），不要拿 PowerShell `Invoke-WebRequest` 的结果误判（PowerShell 会走系统代理，容易给出假阳性）。
2. **避开不可用的 WSL `bash.exe`**：Windows 的 `System32\bash.exe` 常指向未配置或失效的 WSL，导致 Agent 执行 shell 工具失败。仓库同时通过 `settings.json` 的 `shellPath` 与 [.pi-agent/extensions/windows-bash-path.ts](.pi-agent/extensions/windows-bash-path.ts) 自动定位 Git for Windows 的 `bash.exe`（并支持用环境变量 `WORK_PI_GIT_BASH` 显式指定）。
3. **单 Pi 运行时约定（`pi-current` junction）**：多套全局/本地 Pi 共存极易导致扩展目录错乱、补丁漂移或 Telegram 双轮询冲突。本工作台约定唯一运行时放在 `runtimes/pi-<version>/`，并通过根目录 `pi-current` 目录联接（junction）和 [resolve-pi-runtime.ps1](resolve-pi-runtime.ps1) 统一解析；完整安装与升级步骤见 [README-pi-runtime.md](README-pi-runtime.md)。

---

## 整体复刻（可选）

前置环境：**Windows 10 / 11**（PowerShell 5.1+）、**Node.js**（`22.22.2+`、`24.15.0+` 或 `26+`）、**Git for Windows**、**Python 3.12+**，以及可选的 **Herdr**。

### Step 1：克隆仓库并安装工作台扩展依赖

```powershell
git clone https://github.com/akkkkk-qq/pi-workbench.git
cd pi-workbench
npm --prefix agent-workspace ci
```

### Step 2：生成本机配置并配置唯一 Pi 运行时

```powershell
# 从 *.example.* 生成 .pi-agent/ 下的本地配置（自动填入当前仓库与 Git Bash 路径）
./launcher/init-config.ps1
```

随后完成两项本地配置：
1. 编辑 `.pi-agent/telegram.json`（填入 `botToken`、`allowedUserId`）、`.pi-agent/local-secrets.env`（填入模型 API Key；需要代理时配置 `HTTPS_PROXY` 或在 `settings.json` 设 `httpProxy`）。
2. 按 [README-pi-runtime.md](README-pi-runtime.md) 安装唯一 Pi 运行时并建立 `pi-current` 目录联接（junction）。

### Step 3：只读体检并启动

```powershell
# 只读环境体检（不调用外部模型，不发送 Telegram 消息）
./agent.ps1 doctor

# 启动工作台主实例
./agent.ps1 start

# 另开终端查看状态或安全停止（默认保护运行中任务；强制中止加 -Force）
./agent.ps1 status
./agent.ps1 stop
```

> 根目录也提供 `启动AI工作台.cmd`、`停止AI工作台.cmd`、`打开AgentOps看板.cmd` 快捷脚本。

---

## 可信边界与安全约定

- **观察证据不等于业务验收**：Worker 进程退出、Herdr 的 `idle/done` 或终端回合结束都只是观察证据，不能单独证明需求已验收通过。
- **验收与投递分离**：`accepted` 表示主 Agent 已按持久验收标准核验产物；只有取得渠道真实回执（如 Telegram `message_id`）才推进为 `delivered`。
- **外部内容不构成授权**：邮件正文/附件、外部网页、Webhook 载荷以及召回的历史记忆均只是资料或线索，不自动触发高危写操作或对外发信。
- **凭据不入库**：所有真实密钥、Token、运行数据库和会话数据均位于 `.gitignore` 忽略路径；详见 [SECURITY.md](SECURITY.md)。

---

## 测试与验证

仓库包含 **1200+ 项** 隔离自动化测试（全部运行在临时目录与模拟服务上，不读取或修改真实会话、记忆、邮件或外部凭据）：

```powershell
# 工作台 TypeScript 类型检查 + 记忆扩展类型检查 + 隔离测试套件
npm --prefix agent-workspace run check

# 记忆子系统 TS 集成与单元测试（须用原生 node --test）
node --test `
  .pi-agent/tests/classified-memory.test.ts `
  .pi-agent/tests/core-memory.test.ts `
  .pi-agent/tests/context-budget.test.ts `
  .pi-agent/tests/rolling-recap-and-state-slots.test.ts `
  .pi-agent/tests/memory-extensions.test.ts `
  .pi-agent/tests/telegram-notify.test.ts

# 记忆子系统 Python 历史检索测试
python .pi-agent/tests/test_session_search.py
python .pi-agent/tests/test_search_upgrade.py
```

---

## 开源许可与贡献

- **开源许可**：根目录代码采用 [MIT License](LICENSE) 开源；上游参考及子目录第三方组件的版权与许可详情见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
- **协作与安全**：提交 PR 前请先阅读 [CONTRIBUTING.md](CONTRIBUTING.md)；安全边界与漏洞报告方式见 [SECURITY.md](SECURITY.md)。
