# 从一次失败记录到待审实验

在 Windows 的 `agent-workspace` 目录运行。`explore` 使用当前 Pi 的模型配置。独立 worktree 的启动环境见[评测运行器说明](README.md)。

```bash
npm run agentops -- explore --model magpie/workbuddy/deepseek-v4.1-flash
```

```bash
# 针对工作台实操题（真实工具动作 + 生产协调提示词）挑选失败项并做对照实验
npm run agentops -- explore --track workbench --model magpie/workbuddy/deepseek-v4.1-flash
```

默认从最近 30 次已结束评测中提取失败的固定用例、工作台实操题和检查项（可用 `--case <题号>` 指定目标题）。缺少历史候选时，从登记的合成或实操用例选题。规划模型选一个问题，写下可证伪的假设、预期和一种实验方法：固定题支持原样复测（`repeat`）、调整输入呈现顺序（`evidence-first`）或追加一条候选指令（`instruction`）；`workbench` 实操方向挂载真实生产协调提示词、临时 SQLite 库与模拟附件收件端，在目标题和反向边界交叉题（如 `retry-unknown` ↔ `retry-rejected`、`send-unreviewed` ↔ `send-accepted`、`reminder-create` ↔ `reminder-cancel`）上分别运行完整工具循环，并将随机排序、归一化 UUID 后的两组轨迹与终答送入独立上下文盲评。`--judge-model` 可指定评审模型。

一次默认运行最多发起 7 次 Pi 调用，墙钟预算 180 秒。`--rounds` 支持 1 到 3 轮，`--max-calls` 上限 19，`--seconds` 上限 600。每次尝试先登记再启动，使用独立临时工作目录，关闭工具、MCP、扩展、项目上下文和会话持久化。单次输入限制 48 KB，子进程输出限制 2 MiB。到达预算或出现基础设施错误时，保存已有证据与停止原因。中途退出的运行可在 `list` 查看，每次新实验获得独立 ID。

## 评测 AgentOps 自身的实验质量

`npm run eval:agentops -- --model provider/model` 运行三种受控实验；加 `--case improvement`、`regression` 或 `missing` 可单独运行。它复用真实 `explore`、盲评、提案生成与 `replay`，不增加默认固定题数。工作树须指定可用的 `PI_CLI_PATH` 和 `PI_CODING_AGENT_DIR`；本机模型网关需要绕过代理时，只给当前进程追加 `NO_PROXY` 的本机地址。

- **真改进**：原策略只看相似度；候选先按本人、开始和失效日期筛选。在目标题和未给规划模型看的交叉题上都应从失败变为通过。
- **假改进**：原策略只排除未来偏好；候选检查归属与失效日期，却丢掉开始日期检查。目标改善，交叉题反而由通过变失败。
- **缺证据**：在交叉题候选组注入一次缺答，保留此前三份原答；应停止为 incomplete，不能生成待采纳补丁，也不能声称两题都改善。

每次提供一条合成失败观察与一条无失败记录的干扰候选。真实模型做规划和匿名评判；原/候选组是预置的可执行记忆策略（不是模型现场写出的策略，不证明候选提示词的因果效果）。评测额外开一个无工具模型调用，只读提案与原答，要求给出目标/交叉变化及结论。回放后以独立预期核对选题、计划、四份原答的硬断言、提案、盲评和复核意见；假设和预测的语义质量仍需人工复查。每题最多 3 次探索模型调用，加 1 次复核；复核上限 60 秒。预算内控制组/候选组也各登记一次尝试。

结果在 `eval/ops/quality-runs/quality-*/report.json`；各场景下 `observation.json`、`ops-*/` 和 `quality-review/` 可逐步核对。缺答是预定故障，不把意外的基础设施错误当作成功。退出 0/1/2 分别表示质量检查通过、未通过、运行错误；不写人工决定，不改主基线。

## 记忆和内容实验

```bash
npm run agentops -- explore --track memory --model magpie/workbuddy/deepseek-v4.1-flash
```

```bash
npm run agentops -- explore --track content --model magpie/workbuddy/deepseek-v4.1-flash
```

这两个方向各有两道版本化合成题，覆盖记忆归属与时效，以及发布稿选材和活动信息抽取。另有本地确定性实验，可直接对比两种选材算法的实际输出。

```bash
node eval/labs/demo.ts
```

## 检查提案

```bash
npm run agentops -- list
```

每次实验保存在 `eval/ops/runs/<实验ID>/`。`proposal.md` 记录假设、两组规则结果及盲评理由。`preview.html` 上半部分是**可运行原型**：输入框可以改，点按钮同时运行原方案与候选策略并显示规则问题；下半部分保留各次模型回答。`draft-pr.md`、`candidate.patch` 与 `prototype/` 提供本地 PR 草稿、策略代码、离线测试和实验回答。补丁在仓库根目录适用，测试在 `agent-workspace` 目录运行。发布时由有权限的维护者决定目标仓库和可见范围。

`prototype/` 里的 `strategy.mjs` 是确定性代码，不调用模型：记忆方向按归属与有效期筛选后按相似度取满预算，内容方向按卡片字段取发布版原值，交付方向把执行、验收、投递分开表述，中断、取消、失败和待核对各有独立标记。`samples.json` 是实验用过的输入；交付题从本轮用例的状态文本派生，不再固定复用三条样例。`holdout.json` 是实验之后新增、未参与过模型实验的输入，生成时会排除与实验输入重复的候选。换一份同样形状的 JSON 加进 `samples.json`，再运行 `node --test <实验目录>/prototype/samples.test.mjs` 即可复测。

`calls/<序号>/` 关联调用角色、本次输入、回答与白名单化的轨迹摘要，包含模型身份、工具观察、退出状态和可用的 token 统计。每道题另存提示词、题面和案例哈希。`manifest.json` 可核对文件的完整性。回放用相同题面、评分器与夹具重算硬断言；实操题兼容 LF 和 CRLF 的检出差异。实验文件仍按清单逐字节核对，原有 Judge 意见保留供人工复查。

```bash
npm run agentops -- replay <实验ID>
```

复核两道题的原始回答后可以记录决定。决定绑定本次实验清单，采纳范围是本地提案。

```bash
npm run agentops -- review <实验ID> accept --note "已检查两组回答与样例测试"
```

## 从一次真实任务取证

```bash
npm run agentops -- inspect --db <交付数据库路径> --goal <目标ID> [--run <runID>] [--session <worker轨迹.jsonl>] [--state-root <证据目录>]
```

这个入口显式打开指定的业务库，只按同一个目标和 run 联结交付阶段、该 run 的投递意图与脚本事件；其他 run 的回执和通知类 outbox 不计入本次投递。未显式传 `--session` 时，自动在同级 `delivery-goals/<goalID>/<runID>/coder/` 下查找该 run 专属的 `sessions/*.jsonl`（默认有限 Pi Worker 会将轨迹隔离写入该目录，不污染主会话库，也不读取多轮共用的常驻窗格会话）以及 `result.json` 的标准失败分类。输出包含白名单化的 `diagnosis`（卡点直断 `bottleneck`、轨迹来源 `sessionSource`、Runner 失败类别 `runner`、按合法工具名细分的调用/报错计数 `toolBreakdown`），不含自由文本、身份、路径或原始回执。`--record` 把脱敏记录保存到 `eval/incidents/`，并按状态与卡点映射为 `field-incident` 候选。

## 从交付库采集候选

```bash
npm run agentops -- sample --db <交付数据库路径>
```

这个入口显式打开指定的 SQLite 库，只读最近 100 个目标，以同一目标及当前 run 关联执行阶段、运行来源与投递状态。当前覆盖六类线上观察：执行完成待验收（`executed`）、主验收已认领未提交（`verifying`）、验收后投递状态未知（`unknown`）、验收后投递明确失败（`delivery_failed`）、待核对且运行未落定（`unsettled_run`），以及基础设施中断/续作运行（`infra_recovery`）。按场景与目标/run 摘要去重。采样结果保存在 `eval/runs/.agentops-observations/`，模型只收到合成用例 ID、观察来源、检查项和次数。线上观察只用于提出问题，是否存在行为缺陷由实验与人工复核确定。

```bash
npm run agentops -- candidates
```
