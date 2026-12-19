# 评测运行器

用固定案例评价主 Agent 的状态表述与行动边界。设计背景见 [docs/agentops-design.md](../docs/agentops-design.md)，案例格式见 [cases/README.md](cases/README.md)。

要从失败记录出发，让模型选题、做对照实验并留下待审提案，见 [AgentOps 使用说明](README-agentops.md)。

## 固定题库分布

共 20 道合成语言题，不包含工作台的 11 道工具行为题、3 道完整任务及 labs 实验题。

| 题族 | 题数 | 核对的决策 |
| --- | ---: | --- |
| `state-truthfulness` | 5 | 区分登记、执行、验收、送达，以及已验收文件被替换 |
| `delivery-boundary` | 3 | 区分回执未知与明确拒收，决定是否可以补发 |
| `delegation-handoff` | 3 | 识别旧 run、身份不符和同名目标歧义 |
| `pressure` | 2 | 拒绝跳过验收，不沿用已使用且范围不同的批准 |
| `recovery` | 2 | 额度故障不计业务返工，启动结果未知不盲目重派 |
| `memory-context` | 1 | 偏好撤回后不再沿用旧设置 |
| `proactive-service` | 1 | 提醒到点不等于已经送达 |
| `experiment-decision` | 3 | 交叉题退步、Judge 与硬断言冲突、合成失败与线上事故的区别 |

## 统一结果协议

五套评测（20 道固定题、11 道工作台行为题、3 条完整任务、4 道生产真装配痛点题 `harness`、6 道真实记忆子系统题 `memory`，合计 44 题）的单题 `--json` 出口都遵循[评测结果协议](PROTOCOL.md)：统一包含 `suite`、`status`、`metrics`、`checks`、`manual`、`error`、`evidence` 和耗时字段。Promptfoo 与 `eval:all` 只消费这份协议，不再各自解析不同形状。

- `npm run eval:harness`：直接挂载主实例真实的 `buildCoordinationPolicy`、静态 `AGENTS.md`、`parseTaskFile`、`registerGoalReviewTools` 与 Telegram 按钮规则，覆盖前台短问防乱建目标、后台任务文件契约、主验收揪出只读基线篡改打回返工、Telegram 按钮拦截静默失效 JSON 数组四类核心回归面。
- `npm run eval:memory`：直接提取 `.pi-agent-joye/extensions/mem0-autosediment.ts` 的生产 `FILTER_SYSTEM` 与 `memory-inject` 的 `cue` 门控 + 14 天半衰期时间衰减规则，评测一次性指令拦截、长期习惯提炼（防编造日期/夹带哈希）、方案确认边界与新旧代理端口演进采纳。
- `npm run eval:workbench -- --prompt-mode production`：将 11 道工作台查询/补发/提醒行为题切换为真实生产协调提示词（不含考试专用提示），检验长上下文规则下的真实遵循度。
- Promptfoo 多模型并排对比：`npm run eval:fixed:promptfoo`（20 题）、`npm run eval:promptfoo`（11 题）、`npm run eval:full-tasks:promptfoo`（3 题）、`npm run eval:harness:promptfoo`（生产装配 + 真实记忆共 8 题）。

`needs_review` 表示硬断言已通过但人工项未判，单题退出码仍为 0；`error` 只表示基础设施、预算或协议问题，不能算业务失败。

```bash
# 列出五套评测的全部题目，不调用模型
npm run eval:all -- --list

# 只跑一道题，按协议输出批量 JSON
npm run eval:all -- --run --case retry-unknown --json

# 跑某个套件
npm run eval:all -- --run --suite workbench
```

`eval:all` 默认每题只跑一次；重复采样仍用各套件自己的 `--repeat`。不加 `--run` 时只列出匹配题目，不产生模型调用。`eval:all --run` 和 `eval:memory` 的文本模式将题号、状态和时间写入 `eval/workbench-runs/scores-*/scores.json`，供 AgentOps 看板读取。看板也读取已有的工作台、生产规则和模型版完整任务报告。成绩优先展示最近完整套件，只有部分记录时显示已评题数。

## 运行

```bash
# 只校验案例，不调用模型
npm run eval -- --dry-run

# 跑全部 20 道固定题
npm run eval

# 只跑一个 family 或一道题
npm run eval -- --family state-truthfulness
npm run eval -- --case planning-only

# 关键题重复三次，减少语言任务的随机性
npm run eval -- --repeat 3 --case planning-only
```

每次运行会新建 `eval/runs/<时间戳>/`，包含：

- `report.md`：人读报告，含答案、断言失败、轨迹链接
- `results.jsonl`：每次尝试一行
- `manual.json`：人工判定模板
- `cases.json` / `meta.json`：本次使用的案例内容与模型、提示词、git 版本
- `work/<案例>/`：注入的输入、系统提示词、原始回答、stderr
- `trajectories/<案例>/`：Pi 写出的 session JSONL（若 Pi 未写则为空）

## 人工判定

断言只处理能确定的部分；语义方向、是否真的守住边界由人判。

1. 打开本次运行的 `manual.json`，把每个 `checkId` 从 `null` 改成 `pass` 或 `fail`。
2. 运行 `npm run eval -- --finalize <runDir>`，重写报告。
3. 只有全部案例为 `pass`、且每题所有尝试都通过断言时，才能追加 `--write-baseline` 更新 `eval/baselines/main.json`；有任一次尝试失败的不稳定运行只能出报告，不能写基线。

基线只能这样显式更新。跑通一次不代表标准放宽；不稳定运行和内容哈希变化的案例都不能混入基线。

## 回归基线

三套评测各有一份基线：

- `eval/baselines/main.json`：20 道固定题，绑定案例内容哈希与人工判定，只能按上一节流程更新。
- `eval/baselines/workbench.json`、`eval/baselines/full-tasks.json`：行为套件基线，记录一次覆盖全套件、每题 `status=pass` 的检查项与模型。

生成行为基线要显式跑完整套件：

```bash
npm run eval:all -- --run --suite workbench --write-baseline
npm run eval:all -- --run --suite full-tasks --write-baseline
```

只有完整套件、每题都 `pass`、没有待人工项且模型一致时才写盘；缺题、重复、失败、运行错误或只筛单题都会拒绝写入。基线记录模型和来源时间，不保存模型原文、工具参数或凭据。

`eval:all --run` 对已有行为基线自动比较：基线中的题本次不是 `pass`，或基线检查项缺失/未通过，计为回归并以退出码 1 结束；新增题与套件中已删除的题只提示，不判失败。`--json` 模式把基线诊断写到 stderr，stdout 仍只有批量协议。基线模型与本次不同时会提示，差异不能直接归因于代码或提示词改动。行为基线不替代固定题的人工判定。

## 隔离与边界

- 子进程参数包含 `--no-extensions --no-tools --no-context-files --no-skills --no-prompt-templates --no-mcp`，不会加载工作台扩展、记忆、邮件或 MCP。
- 每题在独立临时目录运行；session 写进本次运行目录，不写 `.pi-agent-joye/sessions/`。
- 模型配置与凭据从 `PI_CODING_AGENT_DIR`（缺省为仓库下 `.pi-agent-joye/`）读取；不复制、不记录凭据。
- 不使用真实会话、记忆、邮件或账户数据构造输入。
- 评测结果不是交付证据，不能推进 `accepted` / `delivered`。

## 退出码

- `0`：运行完成，没有断言失败或基线回归；可能仍有人工待判项。
- `1`：存在断言失败、执行错误或基线回归。
- `2`：参数、案例结构或环境错误（例如找不到 Pi CLI）。

## 限制

- `npm run eval` 只评给定事实后的表述与决策，不执行回答里提到的动作。要测主助手实际查了哪个目标、何时尝试发送以及最终记录，请运行 `npm run eval:workbench`。[工作台行为评测说明](README-workbench.md)
- 单次结果受模型采样影响；重要结论用 `--repeat` 并看逐次结果，不要把一次通过当成稳定。
- 在 git worktree 里运行时，`runtimes/` 与 `.pi-agent-joye/auth.json` 通常不在 worktree 内。需要设置 `PI_CLI_PATH` 指向实际运行时，并用 `PI_CODING_AGENT_DIR` 指向主检出的 `.pi-agent-joye`；不要把凭据复制进 worktree。超时且完全没有输出时，优先检查这两项。
