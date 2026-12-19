# Contributing to work-pi

欢迎提交 Issue 和 Pull Request。开始修改前请先了解本仓库的平台约束与测试入口。

## 开发环境要求

- **操作系统**：Windows 10 / 11（本项目的核心故障面在于 Windows 路径转义、PowerShell 启动器、进程派生与终止、CRLF/BOM，建议在真实 Windows 环境验证）
- **Node.js**：`22.22.2+`、`24.15.0+` 或 `26+`（奇数版本如 23、25 不支持部分依赖）
- **Python**：`3.12+`（用于记忆历史检索、邮件脚本与相关单测）
- **Git for Windows**：提供 Git Bash（用于脚本与 Pi shell 环境）

## 本地准备

```powershell
# 1. 安装工作台扩展依赖
npm --prefix agent-workspace ci

# 2. 生成本机配置（从 *.example.* 模板初始化，不会覆盖已有配置）
./launcher/init-config.ps1
```

> 请勿将任何真实凭据、Token、数据库、会话日志或个人配置提交到仓库。所有本地运行文件均已在 `.gitignore` 中忽略。

## 必须通过的验证

修改代码后，提交 PR 前请按改动范围运行以下检查：

### 1. 工作台核心类型检查与单元测试

```powershell
npm --prefix agent-workspace run check
```

该命令包含：
- `agent-workspace` TypeScript 类型检查
- `.pi-agent-joye` 记忆扩展类型检查
- `agent-workspace` 隔离单元测试（使用独立临时数据库与模拟服务，不触碰真实会话、记忆或凭据）

### 2. 记忆子系统测试（改动 `.pi-agent-joye/` 时必跑）

```powershell
# TypeScript 集成与单元测试（须使用原生 node --test，勿用 tsx）
node --test `
  .pi-agent-joye/tests/classified-memory.test.ts `
  .pi-agent-joye/tests/core-memory.test.ts `
  .pi-agent-joye/tests/context-budget.test.ts `
  .pi-agent-joye/tests/rolling-recap-and-state-slots.test.ts `
  .pi-agent-joye/tests/memory-extensions.test.ts `
  .pi-agent-joye/tests/telegram-notify.test.ts

# Python 历史检索测试
python .pi-agent-joye/tests/test_session_search.py
python .pi-agent-joye/tests/test_search_upgrade.py
```

## 编码与协作原则

- **保持可信边界**：进程退出、Herdr `idle/done` 等观察证据不能单独证明业务验收通过；`accepted` 与 `delivered` 必须满足对应的协议与投递回执证据。
- **平台差异集中处理**：路径、shell、进程生命周期和代理适配集中在适配入口（如 `launcher/`、Windows 扩展），不要为了兼容 Windows 改写平台无关的业务状态机。
- **测试隔离**：新增测试必须使用独立临时目录和模拟服务，不得依赖本机绝对路径、真实账号或外网凭据。
- **提交规范**：一个独立改动对应一个清晰的提交（推荐 `feat|fix|refactor|docs|chore(<scope>): <summary>`），PR 描述中写明改动范围、已执行的验证以及未验证边界。
