# 有限崩溃恢复与停止

## Sub-features

- 自有 Pi 异常退出后只恢复准确原会话，不猜测最近会话。
- 恢复预算和退避跨 manager 重建保留，预算耗尽进入 `needs_attention`。
- 正常退出、主动停止标记或 SIGINT 优先于已提交 restart，不再次拉起。
- 自动恢复尚未就绪时显式 `/new` 接管，旧会话等待不污染新会话状态。

## How to get to it (user POV)

真实配置入口是根目录 `config/workbench.json` 的 `crashRecovery`。修改只影响下一次受管启动，启动入口为 `run-pi-main.ps1` 或 `run-pi.ps1`。`agent.ps1 status` 查看状态，`agent.ps1 stop`、主 Pi 正常退出或 Ctrl+C 停止；Telegram `/new` 可在满足准入时切换会话。本技能不改配置、不崩溃真实主 Pi，也不运行真实停止入口。

## Driving it with verify-pi-supervisor

完成 doctor 后执行：

```powershell
node .agents/skills/verify-pi-supervisor/helpers/verify.mjs run --feature recovery --dry-run
node .agents/skills/verify-pi-supervisor/helpers/verify.mjs run --feature recovery
```

夹具启动恢复预算为 2 的监督器，等待子实例出生身份绑定，让自有假 Pi 非零退出。预期替代实例 session ID 与精确文件保持原值，注入合成健康回执后到 `ready`。继续耗尽预算，预期只有原实例加两个替代实例，最终退出 `1`，状态为 `needs_attention`、attempts 为 2；这个子场景预期退出由测试断言验证，整个正常 CLI 仍须退出 `0`。

核对正常退出和停止标记场景只有一个实例、状态为 `stopped`。核对已提交 restart 期间的停止标记与 SIGINT 同样不产生替代实例。manager 重建后预算保留，显式 reset 仅在已确认安全条件下重置。自动恢复期间 `/new` 产生新会话，后续旧等待不把状态改成 `needs_attention`。

保存 TAP、命令、退出码、合成 `crash-recovery-status.json`、`crash-recovery.db`、`instances/` 和操作收据快照，再按 [主技能](../SKILL.md) 清理。

## Gotchas

- 合成健康回执中的 Telegram 为 `configured:false`，不能证明真实 bridge 所有权或恢复后的连接。
- 进程恢复不等于业务任务恢复、验收通过或消息送达；原 task/run 收据仍是各自协议依据。
- 停止和预算事实来自数据库，JSON 是派生展示。关闭配置不能代替停止已运行的监督器。
- spawn 结果未知时 reset 也不能重放，见 [身份功能](identity.md)。
