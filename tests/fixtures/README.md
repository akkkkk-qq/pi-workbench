# 历史交付测试夹具

2026-10-02 根目录清理时，从仓库根目录**原样移入**（未改动内容）。这些目录在 2026-09-12 至 2026-09-19 期间被用作交付协议的真实冒烟/自检测试工作目录。

| 目录 | 用途 | 使用它的历史目标 |
|---|---|---|
| `runner-smoke-test/` | 最小 Hello CLI 自检（`node app.mjs Joye`、`smoke-check.mjs`、`smoke-report.md`） | 收敛语义自检（验证后关闭）；runner-smoke-test：自检脚本与报告（三次）；创建最小 Node.js 问候 CLI |
| `runner-auto-test-01/` | Runner 自动交付自检（`node app.mjs`） | 验证后台验收与自动交付 |
| `runner-auto-test-02/` | Runner 自动交付自检（含取消测试遗留的 `started.txt`） | 重启恢复测试：延迟后创建并验收 Node.js 项目 |

共 7 条历史 run 使用过这些目录（5 / 1 / 1），对应目标均已处于终态（delivered 或 cancelled），没有待恢复的执行。

**审计注意**：交付收据（`.pi-agent-joye/delivery-goals/**/`）与 `delivery_runs.workspace` 记录的是**移动前**的绝对路径（`<WORK_PI_ROOT>/runner-*`）。目标均为终态，移动不影响运行；如需复核旧收据中的产物路径或哈希，请按上表把旧路径映射到本目录。

这里是测试夹具，不是新任务的推荐工作目录。新任务请使用自己的项目目录（例如 `tmp/<项目名>`），不要使用主 Pi 的启动目录。
