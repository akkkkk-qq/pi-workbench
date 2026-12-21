# 状态 JSON 发布隔离

## Sub-features

- 状态文件发布受阻时，数据库中已提交的启动、预算、ready 和停止事实保留。
- Windows `EPERM`、`EACCES`、`EBUSY` 立即重试一次原快照，故障解除后可补齐展示。
- 数据库读取、持久 JSON 解析与出生身份错误继续拒绝，不能被展示容错吞掉。
- stderr 诊断失败不阻断已提交事实，旧实现演练能触发失败断言。

## How to get to it (user POV)

用户通过 `agent.ps1 status` 观察受管启动的恢复状态。真实状态文件位于 agent 目录的 `pi-control/crash-recovery-status.json`，权威事实在同目录 `crash-recovery.db`。本技能只在一次性临时目录制造发布故障，不访问或阻塞真实状态文件。

## Driving it with verify-pi-supervisor

完成 doctor 后执行：

```powershell
node .agents/skills/verify-pi-supervisor/helpers/verify.mjs run --feature publication --dry-run
node .agents/skills/verify-pi-supervisor/helpers/verify.mjs run --feature publication
```

夹具用目录阻塞临时 `status.json` 发布目标。预期 `beginLaunch` 返回 token，重复 launch 和错误 token 仍拒绝；出生身份绑定、两次预算消耗、ready、attention 与 stop 的数据库事实可核对，耗尽预算或停止后不再启动。诊断包含 status、path 与文件系统错误码。移除障碍后，发布的 stopped 快照与数据库事实一致。

Windows 短暂故障场景在第一次诊断时解除障碍，预期立即补上同一 launching token、attempts=0、stopped=false。持续受阻时最多两次写入尝试，不能新增恢复次数或再次 spawn。数据库关闭、持久 `child_json` 或 `launch_json` 损坏继续抛错；缺少子 Pi 出生身份时 bind 拒绝且数据库不变。stderr 抛错场景仍保留预算和停止事实。

验证这组断言能识别回归时执行：

```powershell
node .agents/skills/verify-pi-supervisor/helpers/verify.mjs run --feature publication --fault legacy-report --dry-run
node .agents/skills/verify-pi-supervisor/helpers/verify.mjs run --feature publication --fault legacy-report
```

故障演练预期 CLI 退出 `1`，TAP 明确出现发布受阻相关断言失败。退出 `0` 表示演练未识别旧行为，退出 `2` 表示演练未运行。两种情况都需调查。随后正常 `publication` 必须退出 `0`。保存两次运行的 TAP、命令、退出码、合成快照与 summary，再按 [主技能](../SKILL.md) 各自清理。

## Gotchas

- 容错边界只包含状态快照的文件发布。`record()`、`JSON.parse` 和身份核查不在发布容错内。
- 即使 JSON 仍显示旧值，已提交数据库事实也不能回滚、重置或重复执行。
- 故障演练使用隔离预载，不回写源码，也不是产品通过证据。
- 这里没有验证真实杀毒软件、真实文件占用、主 Pi UI 或 Telegram 对状态的实际呈现。
