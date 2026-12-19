# 主会话上下文预算

这是本地新增的性能维护扩展，不是 Joye 公开仓库已有的提前压缩功能。通过 `extensions/context-budget.ts` 调用 Pi 原生 `ctx.compact`，不修改运行时安装、模型窗口、reserveTokens 或业务数据库。

`context-budget.json` 显式启用，当前阈值 262144 token（256k）。该值仍需真实使用校准，不能据此承诺固定响应秒数。设置 `enabled=false` 即停用；配置缺失、损坏、非整数或小于 32000 时也停用，原生容量保护不变。2026-11-14 由 96000 调高：减少长会话中反复压缩带来的摘要损失和提示缓存失效；代价是单轮上下文更大、首 token 延迟更高，原生约 98.4 万触发线仍作为最后防线。

仅主实例在 `agent_settled` 后下一事件循环评估，再检查空闲与排队消息；`agent_end` 时宿主仍可能处于运行中。压缩在途不重复启动，失败冷却五分钟，会话切换和关闭取消未开始的维护。状态写入 `tmp/context-budget-status.json`，只记录计数和状态，不复制摘要、对话或服务错误原文。原始会话历史仍保留；摘要提示保留任务、授权、待回复问题与证据，但不能保证模型摘要语义完全无损。

验证命令（仓库根目录）：

```powershell
node --test .pi-agent-joye/tests/context-budget.test.ts .pi-agent-joye/tests/context-budget-real.test.mjs
```

2026-10-25：16 项测试通过，含使用唯一运行时、临时 agent 目录和本地模拟模型服务的真实 Pi 压缩及下一轮接续。另覆盖排队、会话切换、关闭、旧回调、失败冷却及配置失效。未调用真实模型或 Telegram，不代表端到端耗时达标。独立源码复审完成。

2026-10-25 23:46（本地时间）生产主实例已实际触发一次压缩：状态文件记录 `compact-done`、tokensBefore 128222。真实隔离测试使用临时 agent 目录，不会写入这份状态文件，可排除测试来源。2026-10-26 Pi 升级 1.4.0 后主实例停止；`settings.json` 已注册本扩展，下次受管启动自动加载，无需单独 `/reload`。1.4.0 中 `reserveTokens` 仅控制自动压缩触发线（见 `README-pi-runtime.md`），本扩展未因此改写；摘要语义质量仍需真实使用观察。
