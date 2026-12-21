# 执行链有限修复补充报告（report-3）：进程事实/业务结论分离、五场景回归、blocked 通知

- 日期：2026-10-03（+08:00）
- 性质：**新增补充报告**。`run-chain-fix-report.md`（= 投递副本字节）与 `run-chain-fix-report-2-2026-10-03.md`（已作为聊天附件发出）均保持原样；本文件只记录本轮修复与复核结果。
- 当前最终版本验证：`npm run check` = **374 用例 / 372 通过 / 0 失败 / 2 跳过**，`duration_ms` 40405.1；`tsc --noEmit` 通过。
- 未做 git commit（按用户要求）。

## 1. 缺陷与有限修复（逐条对应要求）

### 1.1 区分进程退出事实与业务校验结论（要求 1）
- `src/run-supervisor.mjs`：新增两条独立字段
  - `process`：进程事实，取值 `exited` | `timeout` | `cancelled` | `not_launched`
  - `verdict`：契约层结论，取值 `goal_complete` | `error` | `none`
- 每次尝试的 `attempts.json` 记录同时写 `process` / `reason`（= 进程事实）与 `verdict`：
  - 正常成功：`process='exited'`、`verdict='goal_complete'`、`category='none'`
  - 契约校验失败（含退出码 0 的情况）：`process='exited'`、`verdict='error'`、`category='invalid_result'`（或其它协议类别）
  - 限流/网络/超时/取消：`verdict='none'`（没有产生契约结论），`process` 分别为 `exited`（限流）/`timeout`/`cancelled`
- `result.json` 同样写入 `process` 与 `verdict`；`reason` 保留兼容字段。
- 语义强约束：**只有契约校验全部通过才写 `goal_complete`**；`exitCode=0` 单独不构成业务成功；正常退出不再被默认记成 `error`（`record.process = stopping ?? 'exited'`）。
- `src/evidence-runner.ts`：`RunnerReceipt` 类型补上 `process` / `verdict` 可选字段与说明。

### 1.2 回归测试：五个场景 + 证据文件语义一致性（要求 2）
`tests/run-chain.test.ts` 新增「五个场景的证据文件语义一致：进程事实与业务结论分开记录」，逐场景断言：

| 场景 | process | verdict | reason | 每次尝试 verdict |
| --- | --- | --- | --- | --- |
| 正常成功 | `exited` | `goal_complete` | `goal_complete` | `['goal_complete']` |
| 退出码 0 但契约失败 | `exited` | `error` | `error` | `['error']` |
| 429 重试后成功 | `exited` | `goal_complete` | `goal_complete` | `['none','goal_complete']` |
| 取消（中途写 `cancel.json`） | `cancelled` | `none` | `cancelled` | `['none']` |
| 超时 | `timeout` | `none` | `timeout` | `['none']` |

跨文件一致性断言：`result.json.attempts === attempts.json.attempts.length`；末次尝试的 `process`/`verdict` 与收据一致；`progress.jsonl` 的 `finish` 事件 `reason`/`attempts` 与收据一致；`drift.json` 存在；被停止的运行不得重试。
配套：`tests/goal-monitor.test.ts` 新增 2 个用例（见 1.3）。测试总数：`run-chain.test.ts` 20 个、`goal-monitor.test.ts` 24 个。

### 1.3 修正 blocked 通知（要求 3）
`src/goal-monitor.ts`：
- `guidance()` 现在**先于**"有收据就推荐 /recovergoal"的分支处理 `blocked`，输出：未通过的检查 + `blocked 不支持 /recovergoal（恢复会被拒绝）` + 返工上限已用尽需人工决定（修复后新开目标重跑验收，或保留现状）。`rework` / `planning` 同样不再推荐 `/recovergoal`。
- 新增 `blockedDetail()`：只引用**已提交的运行证据**（`getActiveRunEvidence().checks` 中 `passed === false` 的名字，或 `error` 文本）；没有可读证据时输出「没有已提交的检查证据」，不编造原因。
- 测试：`blocked 通知说明未通过的检查与返工路径，且不推荐 /recovergoal`（断言不出现「可使用 /recovergoal」、出现失败检查名与新开目标）与 `blocked 但没有可读证据时如实说明，而不是编造失败原因`。

## 2. 第五轮独立复核结果（要求 5）

- 目标 `8ebdc604-40df-4095-a692-802136c96204`，run `8dee31b1-12c3-44a5-88f3-efe49e35c9e4`
- 结果：**passed=true**，状态 `delivered`
- 真实投递回执：messageId **2183**，`acceptance-report.md`，15456 B，sha256 `749b6cf7…`
- reviewer 独立动作（自述，摘录）：亲自重跑 `npm run check`（374/372/0/2）与 `tsc --noEmit`；亲自读 8 个源码文件 + 4 个测试文件并 `grep -n` 核对行号；指出 `run-supervisor.mjs` 的 `processOutcome/verdict` 声明位置、每次尝试字段、`goal_complete` 只由契约校验通过产生、`not_launched` 分支；并核对本轮未改码（coder `attempts.json` 首条即 `process=exited`、`verdict=goal_complete`、`category=none`）

历轮汇总（同一范围）：

| 轮次 | 目标 | 结果 | 关键发现 |
| --- | --- | --- | --- |
| 1 | `3811a33c` | blocked | 成功尝试被记成 `error`；成功尝试缺 `category` |
| 2 | `1f8f1408` | blocked | 隔离声明可被 worker 自授 |
| 3 | `d050f18b` | blocked | 累计 stderr 掩盖后续 Retry-After；上限/预算归因顺序错 |
| 4 | `b462d55a` | delivered（2180） | 未发现问题 |
| 5 | `8ebdc604` | delivered（2183） | 未发现问题（本轮修复经确认） |

## 3. 历史保留（要求 4）

- 三个 blocked 复核目标（`3811a33c`、`1f8f1408`、`d050f18b`）与其报告目录、收据、事件**均未改动**；未手工改状态、未补造通过结果。
- 本轮修复后按现有协议**新开目标**重跑独立复核（第五轮），没有复用或改写旧目标的结论。
- 历史交付回执保持不变：2163（A 阶段）、2180（第四轮）、2183（第五轮）。

## 4. 仍待完成：空闲重启 + 隔离验证（要求 5 后半段）

- 空闲条件已满足（无活动运行、无 worker 进程、租约仅一条过期残留），但**受管重启没有暴露为 agent 工具**（`/restart`、`/new` 仅为 Pi 命令；手工写控制文件属绕过协议，不做），需要用户侧发一次 `/restart`。
- 重启后按原定计划用隔离小任务验证默认路径 5 点（`prompt.txt` 自带自检与按 run 报告路径、coder 自检通过、reviewer 独立复核且 drift 为 0 变更、投递拿到真实 messageId+sha256、`progress.jsonl`/`attempts.json` 真实可用）。

## 5. 未验证项

1. 真实网关限流与真实 `Retry-After` 未触发过（仅隔离用例与一次性 worker 复现）。
2. 真实长跑上的进度定位能力未验证。
3. `proven-no-tools` 在监督器循环内不可达（未启用能力，保留了显式拒绝分支）。
4. blocked 通知的文案由测试断言与代码阅读核对，未在真实 blocked 目标上再触发一次通知（历史 blocked 目标已是 final 状态，按"保留历史、不改状态"未重放）。
5. 重启后的默认提示词链路未验证（等待 `/restart`）。

## 6. 提交范围（未 commit）

在 report-2 的清单基础上，本轮新增/修改：

新增：
```
agent-workspace/run-chain-fix-report-3-2026-10-03.md                 （本文件）
agent-workspace/acceptance-reports/8dee31b1-12c3-44a5-88f3-efe49e35c9e4/acceptance-report.md   （第五轮，已投递 2183）
```
修改：
```
agent-workspace/src/run-supervisor.mjs      （+ process/verdict 分离、not_launched、契约失败标记）
agent-workspace/src/goal-monitor.ts         （+ blocked/rework/planning 的 guidance 与 blockedDetail）
agent-workspace/src/evidence-runner.ts      （+ RunnerReceipt.process / verdict 类型说明）
agent-workspace/tests/run-chain.test.ts     （+ 五场景语义一致性、取消场景支持）
agent-workspace/tests/goal-monitor.test.ts  （+ 2 个 blocked 通知用例）
```
沿用 report-2 的其余清单（`result-contract.*`、`check-result.mjs`、`run-failure.*`、`run-files.mjs`、`goal-orchestrator.ts`、early reports 与 5 份验收报告）。仍**未** git commit。

## 7. 补正（2026-10-03 晚，提交轮）

本节纠正 §4/§5 中已被后续实测取代的说法；§1–§6 原文保持原样（含当时的用例数与"未验证"结论）。

1. §4「受管重启没有暴露为 agent 工具，需要用户侧发一次 `/restart`」→ 已由用户侧 `/restart` 在受管入口完成：op `musin6zy-bh43ubo1`，留痕为 `request → approval → commit → relaunch → ready(expected=same, expectationSatisfied=true) → result=restarted（旧进程 exitCode=0） → notice 2199`。
2. §4/§5「重启后的默认提示词链路未验证」→ 已完成重载后的隔离冒烟：目标 `b0de99e6-d60e-418f-bf44-9a8fc6631a5a` / run `4151801b-0d71-4e0c-bceb-f1a96fb60f64`。`prompt.txt` 自动包含结果契约、`check-result.mjs` 自检命令、按 run 的报告路径与结构化交付文件约束；coder 自检通过，reviewer 独立复核 `passed=true`，协议投递 messageId **2202**、387 B、SHA-256 `b90627ee…`。详见 `docs/delivery-contract-smoke-2026-10-03.md`。
3. §3 的用例数（374）为当时版本；当前最终版本 `npm run check` = **381 用例 / 379 通过 / 0 失败 / 2 跳过**（跳过的两个为 `tests/pi-control-real.test.ts` 中需要 `WORK_PI_REAL_TEST=1` 的真实 Pi `/new`、`/restart` 用例）。
4. 首次隔离冒烟（目标 `ee3a7e7c` / run `f967231c…`）还暴露了一个**新的交付契约缺口**：目标声明了 Telegram 交付文件，coder 却使用了别的文件名，验收仍进入 `accepted`，直到投递端才在发送前报「当前 Run 没有唯一匹配的交付文件」。已按三条要求修复并独立复核：缺失/不唯一不得 `accepted`；coder 自检、reviewer 与投递端共用同一结构化约束（`src/delivery-contract.mjs`）；区分「发送前失败」与「发送结果未知」且不盲目重发。独立复核目标 `556f0c38-112f-4feb-b77b-ac6395a586b1` 判定 `passed=true`。
5. 本链条的报告 1–3、goal-monitor 修复/验收报告与相关文档此前均未提交；本次以本地提交（未 push）纳入源码、类型声明、测试与文档，各稿正文保持原样，本节为最终补正。
