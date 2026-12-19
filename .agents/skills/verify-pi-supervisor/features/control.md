# 新建与重启会话

## Sub-features

- `/restart` 经批准、提交和确认退出后，按精确会话文件恢复相同会话身份。
- `/new` 去掉续接参数，新建不同身份的会话并保留旧会话文件。
- 退出未确认时暂缓替换，迟到退出后执行原提交；替代实例提前退出则记录失败。
- 未提交超时、缺失会话与启动前旧请求不会变成成功或未来重放。

## How to get to it (user POV)

通过根目录 `run-pi-joye.ps1` 或 `run-pi.ps1` 受管启动，用户在 Telegram 空闲时发送 `/new` 或 `/restart`，用 `/pi_status` 查看当前会话和最近操作。真实准入还包括消息身份、主角色、bridge 所有权、队列空闲和话题防护，见 `agent-workspace/README-pi-control.md`。本技能不发送这些命令。

## Driving it with verify-pi-supervisor

完成 doctor 后执行：

```powershell
node .agents/skills/verify-pi-supervisor/helpers/verify.mjs run --feature control --dry-run
node .agents/skills/verify-pi-supervisor/helpers/verify.mjs run --feature control
```

夹具领取单个操作，写合成 `request`，等待 `approval`，写 `commit`，让自有假 Pi 退出，观察 `relaunch` 与替代实例，最后发送假 `ready`。预期 `/restart` 的 session ID、精确文件与 `sessionArg` 相同；`/new` 的 ID 和文件不同、`sessionArg` 缺失、旧文件仍存在。

核对 `result.outcome=restarted`、`sessionExpectationViolated=false`、ready 时间及 claim 已释放。迟到退出场景先有 `exit_unconfirmed`；替代实例未 ready 就退出时有 `relaunch_failed` 并传播退出码；未提交和旧请求场景分别中止与废弃。保存 TAP、命令、退出码、合成操作与实例快照，再按 [主技能](../SKILL.md) 清理。

缺失会话文件的拒绝场景由 `--feature identity` 筛选。修改会话文件准入时另跑以下命令，或用 `--feature all` 覆盖全部场景。预期缺少准确会话文件时拒绝 restart，当前子实例保留。

```powershell
node .agents/skills/verify-pi-supervisor/helpers/verify.mjs run --feature identity --dry-run
node .agents/skills/verify-pi-supervisor/helpers/verify.mjs run --feature identity
```

## Gotchas

- 夹具直接驱动公开文件协议，不覆盖 Telegram update handler 的用户身份与准入检查。
- `result.json` 是监督器结算，`notice.json` 是通知投递；本技能没有真实 `notice` 送达证据。
- 只看 PID、审批或替代实例出现不能证明成功，需核对 ready、会话身份和 claim 释放。
- 真实 TUI、Herdr pane、活动分支内容和手机体验不由假 Pi 证明。
