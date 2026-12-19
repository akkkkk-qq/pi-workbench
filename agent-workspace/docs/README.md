# 工作台开发导航

从[仓库首页](../../README.md)了解启动方式。要定位一次 Telegram 请求，先看命令把请求交给了谁，再跟到对应的派发与验收逻辑。

## 从命令找到代码

| 想查什么 | 先看这里 | 再看这里 |
| --- | --- | --- |
| 扩展加载、会话切换、关闭清理 | [扩展入口](../src/index.ts) | [加载和注销测试](../tests/extension.test.ts) |
| `/goal`、`/goalstatus`、`/recovergoal`、`/delivergoal` | [目标命令](../src/channels/telegram/goal-commands.ts) | [目标按钮](../src/telegram-goal-actions.ts) |
| `/work`、`/task`、`/reply`、`/delegate` | [任务与 Agent 命令](../src/channels/telegram/task-commands.ts) | [任务协调](../src/tasks.ts) |
| `/workbench`、执行进度、消息密度 | [总览](../src/status.ts) · [状态展示](../README-presentation.md) | [展示测试](../tests/telegram-presentation.test.ts) |
| 飞书事件与消息路由 | [飞书入口](../src/feishu/index.ts) | [渠道路由](../src/channel-router.ts) |

## 派发后查哪份记录

先检查 [workbench.json](../../config/workbench.json) 的 `dispatch.mode`、`dispatch.legacyTools` 和进程中的 `PI_AGENT_DISPATCH_MODE`。实际选择逻辑在[派发策略](../src/simple-dispatch-policy.ts)。`/goal` 把需求交给主 Pi，接到提示本身不能证明任务已派出。

| 路径 | 执行与记录 | 验证入口 |
| --- | --- | --- |
| 简单派发，按任务 ID 查 | [dispatch、task_status、task_finish](../src/simple-dispatch.ts) · [任务和运行记录](../src/simple-dispatch-store.ts) | [简单派发测试](../tests/simple-dispatch.test.ts) |
| 任务文件派发，按任务和目标关联查 | [任务文件协议](herdr-direct-dispatch.md) · [任务解析](../src/task-file.ts) · [Herdr 目标](../src/herdr-goals.ts) | [工作区隔离](task-workspace-isolation.md) |
| 有限执行目标，按目标与本轮 run 查 | [流程示例](learning-task-flow.md) · [执行编排](../src/goal-orchestrator.ts) · [交付协议](../src/delivery-protocol.ts) | [状态转换测试](../tests/delivery-protocol.test.ts) |

已有任务按创建时的来源核对。进程退出、任务执行结束、主 Agent 验收通过和渠道实际送达分别查证。

- **收据缺失或结果未知**　从[恢复入口](../src/goal-recovery.ts)查本轮执行来源和[恢复评估](../src/recovery-assessment.ts)，保留不确定性，避免重复派发。
- **执行完成后没有接回主会话**　查[回流收件箱](../src/relay-inbox.ts)与[会话接续](../src/relay.ts)。
- **目标已验收但未送达**　查[投递逻辑](../src/goal-delivery.ts)、[事件记录](../src/goal-events.ts)和[页面交付](page-delivery.md)。

## 按子系统查说明

| 子系统 | 入口 |
| --- | --- |
| Windows 启动、运行时、会话控制 | [启动器](../../launcher/README.md) · [运行时解析](../../README-pi-runtime.md) · [Pi 控制](../README-pi-control.md) |
| 邮件与外部事件 | [邮件](../README-mail.md) · [Webhook](../README-webhooks.md) |
| 浏览器与定时执行 | [浏览器](../README-browser.md) · [定时安排](../README-schedules.md) |
| 记忆与历史检索 | [记忆扩展](../../.pi-agent-joye/README-memory.md) · [知识检索](../../.pi-agent-joye/README-knowledge.md) |
| 评测与运行分析 | [首个练习](learning-first-eval.md) · [评测说明](../eval/README.md) · [AgentOps](../eval/README-agentops.md) |

修改工作台代码后，在 `agent-workspace/` 运行 `npm run check`。该命令包含工作台类型检查、记忆扩展类型检查和隔离测试。真实 Pi、Herdr 和外部渠道的验证范围以各项测试实际执行结果为准。
