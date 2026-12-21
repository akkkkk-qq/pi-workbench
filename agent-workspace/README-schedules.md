# 一次性任务安排

Pi 加载本扩展后，通过自然语言调用 `task_schedule_create`、`task_schedule_list`、`task_schedule_cancel`。
例如：“两分钟后在指定项目目录运行检查，生成检查报告作为产物，由主 Agent 验收；成功静默，失败通知。”
Agent 将相对时间转换为带 UTC 偏移的绝对 ISO 时间并回显，保留 IANA 时区用于说明。
执行时刻以 due_at 中的 UTC 偏移为准。用户须提供项目目录及可检查的验收条件。

安排与唯一交付目标在同一 SQLite 事务创建，目标在到期前不能直接执行。
每 10 秒扫描，到期事务标记 dispatched 后调用既有 Runner。
dispatched 不是完成态，执行结果看关联目标、Run、主 Agent 验收与回执。
重复扫描和多个 Pi 通过既有执行租约与 startRun 状态检查协调。
启动前崩溃留下 planning，可再次领取；启动后缺少收据则交给现有 GoalMonitor 核查，不盲目重跑。
一次性安排默认不自动返工，验收不通过时等待用户决定。

过期策略必须明确：run_once 恢复后补跑一次；skip 超过宽限后跳过（默认宽限 5 分钟）。
取消只对 pending 生效；已触发使用 delivery_goal_cancel 停止当前运行。
failure_only 在 accepted 时静默留存证据，状态不会伪造为 delivered；always 沿用自动 Telegram 交付。
需要时可显式调用 delivery_goal_deliver 发送静默任务的结果。
启动前失败单独持久化 attention；通知 ACK 不明保留 unknown，查询安排可见，不盲目重发。
启动后的阻塞和恢复通知沿用 GoalMonitor，其中部分异常需持续 30 分钟才提醒。

运行条件：这是 Pi 内的后台计时器，不是 Windows 系统服务。
主 Agent 正在执行异步工作或 Telegram 未打开时仍可扫描；Pi 退出、电脑休眠或关机时无法触发。
Pi 重新启动后检查持久化安排。正常关闭扩展会停止领取并等待本调度器已启动的工作结束；强制关闭后的恢复依靠 runner 收据。
本次不安装系统计划任务，不创建真实用户安排，不发送测试 Telegram 消息。

验证：`npm --prefix agent-workspace run check`。
测试覆盖取消、过期、时区偏移解析、到期前拒绝执行、dispatch 后重启、重复扫描、两个数据库连接竞争，
以及真实有限测试进程生成 Coder 退出证据（不调用外部模型）。
