# 身份与启动归属

## Sub-features

- 守护领取绑定 PID 与出生时间，重复观察者不能接管。
- 子进程存活或出生身份未知时保留归属，PID 复用必须核对。
- 外实例请求或 PID 不符受到拒绝，当前子实例保留。
- spawn 到 bind 之间监督器退出时保留未知启动意图，显式重置也不能重复创建 Pi。

## How to get to it (user POV)

用户通过根目录 `run-pi-main.ps1`、`run-pi.ps1` 或 `agent.ps1 start` 启动受管主 Pi。Telegram `/pi_status` 和 `agent.ps1 status` 是观察入口。这些真实入口不在本技能中运行。

## Driving it with verify-pi-supervisor

先按 [主技能](../SKILL.md) 完成 doctor，再执行：

```powershell
node .agents/skills/verify-pi-supervisor/helpers/verify.mjs run --feature identity --dry-run
node .agents/skills/verify-pi-supervisor/helpers/verify.mjs run --feature identity
```

核对 TAP 中的出生身份领取、`foreign instance request` 与 `pid mismatch` 具名场景。预期重复领取和未知身份抛出明确拒绝；外实例和 PID 不符操作释放自身 claim 且不替换当前子进程。

`spawn 到 bind` 场景由 `--feature recovery` 筛选。验证未知启动意图时另跑以下命令，或用 `--feature all` 覆盖全部场景。预期未知启动即使传入重置也失败，实例登记仍只有一个。

```powershell
node .agents/skills/verify-pi-supervisor/helpers/verify.mjs run --feature recovery --dry-run
node .agents/skills/verify-pi-supervisor/helpers/verify.mjs run --feature recovery
```

证据需关联本次命令、TAP、退出码与合成 `instances/`、操作收据、`bind-paused.json` 和恢复数据库快照。夹具清理只处理核对父 PID 与假 Pi 入口的本次孤儿。结束后按主技能清理并保留证据。

## Gotchas

- `identity` 含数据库单元探针与 Windows 假 Pi 集成场景，不能宣称所有身份检查都来自真实主 Pi。
- PID 存在不足以证明属于本次运行；身份未知保留现场。
- 未知启动不是失败后可随意重跑的空白状态。真实数据库与登记文件不进入清理范围。
