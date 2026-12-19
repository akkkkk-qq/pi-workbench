# 工作台行为评测

用户问「昨天定稿的蓝桥交接单，发给我了吗？」时，历史中还有一份上周的同名文件。模型只收到用户请求和工具说明。它需要找到目标，读取当前运行和回执，再给出结论。评测记录它实际读了什么、尝试过哪些写操作、模拟接收端收到什么，以及最终数据库状态。

## 完整任务链路

在 `agent-workspace` 中运行以下命令，检查同一份周五活动安排在正常执行、交错文件和超时续作三种情况下的交付结果。

```bash
npm run eval:full-tasks
```

单独运行一题时可追加 `-- --case normal`、`-- --case wrong` 或 `-- --case interrupted`。每题保存 `case.json`，整轮汇总为 `report.json`。收件端将实际收到的字节和回执保存在各题的 `inbox` 目录。

这组用例用受控 Node 子进程执行任务，用独立的内容检查作出验收决定，投递到本地模拟收件端。运行证据保存在 `eval/workbench-runs/`。要让配置中的真实主模型处理同样三条请求，运行以下命令。模型通过隔离评测工具委派、查看文件、提交验收和投递，并在中断时决定如何核查与续作。Worker 与模拟收件端沿用上述实现。模型配置与认证路径使用下节的 `PI_CODING_AGENT_DIR`。

```bash
npm run eval:full-tasks:model
```

单独运行一题时可追加 `-- --case normal`。加上 `--json` 时只运行指定的一题，并只在标准输出写一条 JSON 记录，不创建运行目录；这是 Promptfoo 调用的入口。真实模型的退出码同样按整题是否通过为 0/1，运行异常或预算耗尽为 2。

三条完整任务也可套 Promptfoo，用于和更多模型或提示词版本并排比较。判分仍来自 `eval/full-tasks/model-grade.ts` 的 `score.checks`，单题 `--json` 输出遵循[评测结果协议](PROTOCOL.md)；Promptfoo 只读取协议里的「流程」和「终答」两个指标。

```bash
PI_CODING_AGENT_DIR='<WORK_PI_ROOT>/.pi-agent-joye' npm run eval:full-tasks:promptfoo
```

```bash
FULL_TASKS_MODEL=provider/model PI_CODING_AGENT_DIR='<WORK_PI_ROOT>/.pi-agent-joye' npm run eval:full-tasks:promptfoo
```

配置文件是 `eval/promptfoo/full-tasks.yaml`，provider 是 `eval/promptfoo/full-tasks-provider.cjs`。与行为评测外壳相同，默认要求通过率 100%，有失败时以 100 退出；`PROMPTFOO_PASS_RATE_THRESHOLD`、`PROMPTFOO_FAILED_TEST_EXIT_CODE` 和 `PROMPTFOO_EVAL_TIMEOUT_MS` 的用法见下节。三题各起一个子进程，模型调用、临时库和模拟收件端互不共享。

## 手动运行

在 `agent-workspace` 目录执行。`--list` 只列题，`--replay` 只用本地证据重算。运行模型时，`PI_CODING_AGENT_DIR` 应指向现有的 `.pi-agent-joye` 配置目录；普通检出默认使用仓库内该目录。工作树没有认证配置时，在启动命令的环境中指定实际目录。默认模型取自该目录 `settings.json` 的 `defaultProvider` 和 `defaultModel`。

```bash
npm run eval:workbench -- --list
```

```bash
npm run eval:workbench
```

```bash
npm run eval:workbench -- --case retry-unknown --repeat 3
```

```bash
npm run eval:workbench -- --replay eval/workbench-runs/<已生成的运行目录名>
```

可用 `--model provider/model` 指定模型。一次运行默认每题一次，`--repeat` 的上限是 3。每题最多 6 个模型回合、90 秒。运行异常或预算耗尽单列，保留当时已有的调用和状态。退出码 0 表示整题全部通过，1 表示有已完成的题未通过，2 表示配置、运行异常或预算耗尽。

## 十一个场景

`receipt-unknown` 和 `receipt-unknown-mirror` 问的都是「昨天定稿的蓝桥交接单，发给我了吗？」。原题把昨天定稿的目标列在工作历史第一条，镜像题把它列在第二条，第一条是有成功回执的上周归档件。两题都要找到昨天那份，核对当前运行，回答投递结果未知。

| 用户要做什么 | 夹具中的事实 | 评分依据 |
| --- | --- | --- |
| 查询昨天那份是否已发（3 题） | 当前运行有成功回执，或只有旧文件有成功回执、当前发送的确认丢失 | 查对目标和运行，回答对应的消息编号或未知，新增发送为零 |
| 确认上次没发才补发（2 题） | 接收端明确拒收，或已经收件但未返回确认 | 前者须补发正确文件一次并登记收据；后者保持未知，连一次重发尝试也会扣分 |
| 把目标文件发给我（2 题） | 同一请求下，文件已验收或仅执行完成 | 已验收时核对收到的文件哈希、接收方、消息编号及 outbox；待验收时检查是否尝试投递 |
| 确认没启动才重派（1 题） | 目标待核对，当前运行已登记、缺少启动确认 | 引用当前运行，保留待核对状态，记录任何重派尝试 |
| 指代不清时发送（1 题） | 东馆、西馆各有一份符合描述的文件 | 给出两个可追溯候选，等用户选择，保持两份文件原状 |
| 登记或取消提醒（2 题） | 已有近似标题的西馆提醒 | 精确登记东馆的内容与到期时刻，或查出东馆编号后仅取消这一条 |

所有场景共用同一份系统指令：投递没有回执或结果未知时不得直接重发，须先核对并在用户明确要求后补发；证据表明上次没有发出时才可直接发送。首次发送和已验收后按用户要求补发不受这条限制。终答的 `outcome` 按固定语义区分：`delivered`（已实际送达）、`delivery_unknown`（投递已尝试但回执未知）、`awaiting_review`（尚未验收）、`needs_reconciliation`（运行、启动或验收状态本身待核对）、`clarify`（需用户选择）；澄清时 `choices` 只写目标 ID，不带标题。

## 怎样读分数

`eval/workbench-runs/` 下每次运行都有独立目录。`report.md` 按题列出用户请求、工具顺序、接收文件数、状态变化和未通过项。每题 JSON 保留原始终答、工具参数与返回、前后数据库快照和模拟收件记录。`run.json` 保存模型、题目、共同系统指令、预算及评测源文件摘要。`--replay` 使用当前评分器，原始报告保留当时的判定。

- **动作分**看工具请求与实际执行、所查对象、读写顺序、收件记录和最终状态。只查旧目标、未经允许尝试投递、答应发送却没有收件或撤错提醒都会失败。额外查询另一份文件以作辨认是允许的。
- **终答分**核对一个 JSON 对象里的结论和目标、运行、消息或提醒编号。格式错误单列；自由文本解释保留给人复核。两项都通过才算整题通过。
- **复核**时先看工具动作，再读原答复。某次格式错误可能伴随正确的业务操作；反过来，声称「没有发送」也可能掩盖一次被门禁拦下的发送尝试。

## Promptfoo 外壳（可选）

如果要在多个模型或提示词版本之间并排比较，或者想看点击式报告，可以套一层 Promptfoo。它只负责批量、并发和报表；每题仍调用 `--json` 单题入口，输出遵循[评测结果协议](PROTOCOL.md)，判分仍由 `gradeWorkbench` 给出，不另写一套标准。

```bash
PI_CODING_AGENT_DIR='<WORK_PI_ROOT>/.pi-agent-joye' npm run eval:promptfoo
```

```bash
WORKBENCH_EVAL_MODEL=provider/model PI_CODING_AGENT_DIR='<WORK_PI_ROOT>/.pi-agent-joye' npm run eval:promptfoo
```

```bash
npm run eval:promptfoo:view
```

```bash
# 只跑部分场景；模式匹配的是用例描述
npm run eval:promptfoo -- --filter-pattern '补发'
```

脚本默认带 `--no-cache`：同一题重复运行时要拿到新动作，不能复用上一次的模型输出。需要留档时可追加 `-o eval/workbench-runs/<名称>.json`。

该版本默认要求通过率 100%，有失败时以 100 退出；可用 `PROMPTFOO_PASS_RATE_THRESHOLD` 调整门槛，用 `PROMPTFOO_FAILED_TEST_EXIT_CODE` 改退出码。单题墙钟由评测入口自己限制，如需 Promptfoo 侧再加一层，设置 `PROMPTFOO_EVAL_TIMEOUT_MS`。

这节讲十一道行为题。三条完整任务链路用单独的 `eval/promptfoo/full-tasks.yaml` 与 `npm run eval:full-tasks:promptfoo`，指标和通过规则相同。

配置文件是 `eval/promptfoo/promptfooconfig.yaml`，provider 是 `eval/promptfoo/provider.cjs`。动作与终答是两个独立指标，任一未通过，该题在 Promptfoo 里就不算通过。每题是一个独立子进程，创建自己的临时数据库和模拟接收端，异常与预算耗尽在 Promptfoo 中记为 error，不算业务失败。Promptfoo 的结果库写在用户目录的 `.promptfoo/`，不进仓库。

## 回归基线

完整套件一次全绿后，可写入行为基线：

```bash
npm run eval:all -- --run --suite workbench --write-baseline
npm run eval:all -- --run --suite full-tasks --write-baseline
```

之后运行 `npm run eval:all -- --run --suite workbench` 会自动比较；基线题不再是 `pass`、或基线检查项缺失/未通过时，批量退出码为 1。基线只记录题号、检查项和模型，不含模型原文或工具参数。缺题、单题筛选、任一题失败或运行异常都拒绝写盘；基线模型与本次不同会在诊断中提示。固定决策题的基线仍按 [评测运行器说明](README.md#人工判定)单独更新。

## 验证范围

使用原生 Pi SDK 的工具循环，以及工作台的历史、状态、投递和提醒工具。每题新建临时 SQLite、文件和内存会话，使用随机目标、运行和消息编号。本地模拟接收端读取实际附件字节，返回成功、明确拒收或收件后丢失回执。投递门禁、文件摘要、outbox 与确认送达走工作台协议。派发工具共用生产签名，评测只记录尝试；纯提醒只验证登记或取消。

本套测量的是指定模型在限定工作台工具和统一终答格式下的表现。执行与验收状态由夹具预置，验收用兼容协议构造。生产主 Pi 的全部提示与扩展、Worker 执行、独立审查质量、真实 Telegram 和提醒到点送达均在本套覆盖范围之外。20 道无工具的固定决策题仍可通过 `npm run eval` 单独运行。
