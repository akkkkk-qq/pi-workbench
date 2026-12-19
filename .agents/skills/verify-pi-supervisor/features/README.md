# Pi 监督器功能索引

本索引描述当前帮手可驱动的协议夹具，以及尚未覆盖的真实用户入口。命令从仓库根目录运行，完整环境、证据与清理步骤见 [验证技能](../SKILL.md)。

| 功能 | 验证命令参数 | 可观察结果 |
| --- | --- | --- |
| [身份与启动归属](identity.md) | `--feature identity` | 重复观察者、外实例、PID 不符及未知启动受到拒绝 |
| [新建与重启会话](control.md) | `--feature control` | 精确恢复旧会话或新建不同会话，批准、退出、ready 与结算各有证据 |
| [有限崩溃恢复与停止](recovery.md) | `--feature recovery` | 精确会话恢复、预算持久化、停止优先和恢复期间新建会话 |
| [状态 JSON 发布隔离](publication.md) | `--feature publication` | 发布受阻不改变权威恢复事实，短暂 Windows 故障仅立即重试一次 |

真实入口为根目录 `run-pi-joye.ps1`、兼容入口 `run-pi.ps1`，以及委托同一受管启动链的 `launcher/bin/pi.ps1`、`agent.ps1 start`。用户在 Telegram 通过 `/new`、`/restart`、`/pi_status` 操作和观察。`config/workbench.json` 的 `crashRecovery` 控制下次启动；`agent.ps1 status` 观察，`agent.ps1 stop` 或主 Pi 的正常退出用于停止。

这些真实入口在本技能中仅列作覆盖缺口。帮手通过合成协议请求、真实 Windows 子进程与假 Pi 驱动源码，不启动真实入口，不加载真实模型或 bridge，不发送 Telegram 消息。协议测试通过不能覆盖手机到 bridge 的身份、网络、会话体验或通知送达。

核对入口与用户语义时读仓库根目录 `README-pi-runtime.md`、`agent-workspace/README-pi-control.md` 和 `launcher/README.md`。历史验证记录不等于本次技能执行的证据。
