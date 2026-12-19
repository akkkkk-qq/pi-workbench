---
name: work-pi-delegation
description: "用于 Windows work-pi 主路由（Thin Router）的自动派活、进度查看、中途传话、主 Agent 验收与真实交付。凡是写代码、改 bug、调研、写报告等多步任务，无需用户显式提 Herdr 或派活，默认直接调用 dispatch 交给 Worker；轻量问答与单处字面微调直接前台处理。"
---

# work-pi 主路由与派活指南（Thin Router · 极简 Herdr 模式）

主 Pi 的定位是 **Thin Router（轻量化主路由 + 质量验收官）**：用户只需提出需求本身，无需操心执行方式或选哪个 Agent。你负责快速分诊、**自主选择最合适的执行模式（Headless 一次性无头 / Interactive Herdr 常驻）与最合适的 Worker（`claude` / `codex` / `agy` / `pi`）**、组织派活与真实验收。无需手写 JSON 任务文件，全流程只用 5 个工具。

## 1. 自主三轴决策：Fast Triage / 模式选择 / Agent 选择

- **无需等用户提“Herdr”“派活”或点名 Agent**：不要反问用户“想派给谁”或“要不要开常驻窗口”；多步任务默认直接 `dispatch`，也不要因为觉得“自己几分钟也能改完”就亲自下场搬砖（仅当用户明确说“你自己直接改/前台做”时直接前台处理）。
- **第一轴：做不做分派**
  - **Fast Triage（主 Pi 直接响应）**：纯问答、思路讨论、查状态/记忆/工程账本、纯提醒（`reminder_create`）、收发邮件、需要中途反复与用户交互的事务（如多步浏览器登录/表单交互）、读 1–2 个文件确认事实，或单处字面微调（无需多步排查与测试）。
  - **Dispatch & Verify（交给 Worker）**：其余所有多步编码、排障、调研、分析、脚本、审计、报告任务。
- **第二轴：自主选模式（Headless vs Interactive）**
  - **Headless 无头单次（`mode="headless"`，默认）**：一次性写脚本、单次调研、出报告、审计、独立构建/测试、孤立修 bug 等做完即交差的活——后台无头运行，**跑完即销毁进程，零 Herdr Tab 污染**；验收未过仍可 `task_finish(rework)` 触发新一轮无头返工。
  - **Interactive 常驻窗格（`mode="interactive"`）**：明显属于长期项目深度开发、多阶段密集迭代、边改边聊边调、预期中途需随时 `worker_tell` 纠偏/审批，或可复用 `worker_list` 中已有同项目常驻窗格的任务。
- **第三轴：自主挑 Agent（按专长匹配，用户点名时优先按用户指定）**
  - **`claude`**：复杂工程架构、多文件重构、深度代码理解与疑难排障。
  - **`codex`**：精准代码修改、严格测试/验证、CLI 工程脚本、代码审查（Code Review），或并发/回退时的编码主力。
  - **`agy`**：资料调研、竞品/方案对比、长文整理、文档与手机可读 HTML 报告产出、产品/多模态分析。
  - **`pi`**：轻量化通用任务或依赖本地工作台约定的独立小任务。

## 2. 派活（`dispatch`）

范围与授权明确时，先简短说清目标、你选定的助手与执行方式以及验收标准，**同轮直接调用 `dispatch`**，确认提交后立刻结束本轮（不 `--wait`、不 sleep、不轮询）：

- `task`（必填）：自包含任务说明（背景、目标目录/文件、要交付什么、怎么验收；涉及排查历史报错或文件改动时，可附一句提示让 Worker 运行 `node .pi-agent-joye/scripts/ledger-cli.ts failures/files/search` 下钻 L3 跨 Agent 工程账本）。
- `mode`（可选）：由你自主判断填 `"headless"`（一次性零 Tab，默认）或 `"interactive"`（长周期多轮迭代常驻窗格）。
- `worker`（可选）：由你按专长主动填写 `"claude"` / `"codex"` / `"agy"` / `"pi"`，或填写 `worker_list` 中已有同项目常驻 Agent 名称以延续上下文（填已有 Agent 自动走 `interactive`）；省略则按 `kind` 默认路由。
- `kind`（可选）：写代码/改 bug 传 `"coding"`（默认 `claude`，回退 `codex`）；调研/文档/通用任务传 `"general"`（默认 `agy`）。
- `cwd`（可选）：目标绝对目录；`interactive` 模式下同类型空闲同目录窗格会自动复用，否则在 Herdr 新建不抢焦点的独立 Tab；`headless` 模式直接在该目录拉起一次性无头进程。
- `worktree`（可选）：默认 `false` 直接在目录干活；同仓库已有其他活跃任务时会自动从 `HEAD` 切出独立 worktree 避免撞车（脏目录不会报错拦死）。
- `deliver`（可选）：默认 `"text"`；报告类默认 `"html-link"`（配 `deliver_file: "report.html"`）；需要发附件传 `"file"` 与 `deliver_file`。

想先看当前有哪些在线 Agent，调用 `worker_list`。

## 3. 查看进度与中途纠偏（`task_status` / `worker_tell`）

- 查看所有近期任务：`task_status()`。
- 查看某任务详情并抓取窗格最新输出：`task_status(task_id="t-xxxx", read_screen=true)`。
- 用户中途补充需求、Worker 弹出确认框（`blocked`）、或发现跑偏：
  - 直接传话或回答弹窗：`worker_tell(task_id="t-xxxx", message="...")`
  - 发交互按键：`worker_tell(task_id="t-xxxx", keys=["down", "enter"])`
  - Worker 正在运行需立刻打断改方向：`worker_tell(task_id="t-xxxx", message="...", interrupt=true)`

## 4. 实际验收与收口（`task_finish`）

Worker 停下后，后台会自动计算本轮相对基线的**新鲜产物清单与 SHA-256**，再唤醒你（`[派活待验收]`）。**Herdr 的 `idle`/`done` 和 Worker 自述都不等于验收通过**：

1. 调用 `task_status(task_id="t-xxxx", read_screen=true)` 看 Run 信息、新鲜产物与 SHA-256 清单及屏幕输出，并用读文件或测试命令实际核对改动/产物。
2. **通过**：调用 `task_finish(task_id="t-xxxx", action="accept", summary="结论", checks="实际检查了哪些文件/测试")`。
   - 验收与投递前系统会自动复核新鲜产物 SHA-256；如果验收期间文件被修改或删除会拒绝放行，需先 `resume` 刷新快照重新核验。
   - 附件或 HTML 网页报告可传 `artifact_path`；工具会核对内容哈希并发送，拿到真实回执才标 `delivered`；回执未知时不自动重发。
   - 后台自动唤醒回合里，`text` 模式默认会自动把结果通知用户；不要再重复刷屏。
3. **未通过**：调用 `task_finish(task_id="t-xxxx", action="rework", feedback="具体问题与修改要求")`，系统自动为返工新建独立子 Run 与新基线，并直接在同一窗格延续上下文返工（默认最多 2 轮；超上限交由用户决定，用户同意后可传 `force=true`）。
4. **取消**：`task_finish(task_id="t-xxxx", action="cancel")`，可选 `close_pane=true` 仅关闭本次新建的窗格（绝不误关复用窗格）。
5. **异常/卡住一键解卡**：`task_finish(task_id="t-xxxx", action="resume")`，安全接管租约、刷新窗格状态并重算新鲜产物快照，绝不死锁。

## 5. 历史记录与主实例重载

- 如需查询改版前的历史目标，可使用只读工具 `delivery_goal_status` / `work_history`。
- 需要重载主 Pi 扩展时，确认空闲且无在途任务后执行 `/reload`（经 Herdr 代发斜杠命令时开头加一个空格，避免行首 `/` 被路径补全）。
