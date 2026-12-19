# 现在可以委派什么（workbench-capabilities）

核对时间：2026-10-17（Asia/Shanghai）。核对方式：只读查看 <WORK_PI_ROOT> 的源码与验证记录，未改配置、未重启服务、未新增功能。
依据三类：**源码**（工具定义与实现文件）、**任务库**（`.pi-agent-joye/agent-workspace.db` 实际记录）、**验证文档**（`agent-workspace/docs/*verification*.md`）。
本页只覆盖三块：代码交付、调研文档、一次性提醒与接续。凡"已验证"必须能指到实际记录；只看到实现、没跑过的写"未验证"。

2026-11-06 工具分工补充：公开资料使用当前可用的搜索或 API；Cloudflare 账户查询与已授权管理优先原生 MCP 或 API；项目构建使用既有脚本，已有 Wrangler 配置的 Cloudflare 项目本地开发、dry-run、部署与回滚使用目标项目 Wrangler；登录、验证码、仅界面可做的操作与视觉验收使用 ego。详见 [Cloudflare 工具分工与操作](cloudflare-tool-routing.md)。这是入口策略，不构成新的操作授权或端到端验证。Pi 1.4 已有内建 MCP，但正式交付 Worker 的启动参数含 `--no-mcp`。账户查询由主 Pi 执行后传入脱敏证据，Worker 的 MCP 能力仍不可用。

## 共同前提（三块都适用）

- 主 Pi 正在运行**并加载当前源码**；新工具/改动需 `/reload` 或重启才生效（本轮未重启，仅静态核对）。
- 任务入口是 Telegram 私聊；目标是登记在任务库的状态机，状态可查（`/goalstatus`、`/workbench`）。
- 有限 Coder 默认在**独立 Herdr workspace/pane** 执行（实测 w1A/w1B/w1C 与 `goal-<任务前8位>-<run前8位>-coder` 标签）。
- `accepted`（验收通过）≠ `delivered`（真实投递）；Herdr 的 idle/done、执行者自述都不能当完成证据，只看收据与产物哈希。
- 失败分类要分清业务失败与基础设施故障（额度、启动、通信失败不算业务验收失败）。

## 1. 代码交付

**能做**：登记带逐项验收标准的目标 → 派有限 Coder 在独立工作区实现 → 主 Agent 逐项验收 → 通过后把产物作为附件投递到 Telegram。

**已实现（源码依据）**：`delivery_goal_create / amend / cancel / terminate`、`goal_review_begin / submit / retry / revise / upgrade`、`herdr_delegate_async`、`delegation_observe`、`coordination_anchor`、`relay_status`；实现集中在 `src/delivery-protocol.ts`(58KB)、`goal-orchestrator.ts`、`evidence-runner.ts`、`herdr-run-host.ts`、`herdr-goals.ts`、`goal-review.ts`、`convergence.ts`。收据含 `result.json`（真实退出码/进程身份）、`drift.json`（写入范围）、`herdr-host.json`/`host-started.json`（宿主绑定）。

**已验证**：
- 任务库：`delivery_goals` 共 **29 delivered**、`delivery_runs` **26 executed**；`delivery_reviews` 已提交 10 条（另 1 expired、1 invalidated，那是标准升版重领的正常痕迹）。
- 文档：`main-agent-acceptance-live-verification.md`(passed)、`herdr-execution-host-live-verification.md`(通过)、`herdr-unified-goals-live-verification.md`(通过)、`herdr-natural-dialog-live-verification.md`(通过)、`delivery-capability-evidence.md`(通过)。
- 实际交付过的产物类型：`index.html`×9、`acceptance-report.md`×9、`goal-monitor-acceptance-report.md`×5 等。
- 返工路径实测：首轮故意 2 卡片 → 判 failed → 返工补成 3 卡片 → 5 项全通过（目标"返工流程测试…"）。

**限制（附依据）**：
- 返工有上限（`max_reworks`）；**上限为 0 时验收失败直接 blocked**：2026-10-13"主 Pi 重启与 Telegram 并发验收"因根路径缺项判 failed 而停在 blocked，需人工对账。
- 任务库现存 blocked 6 / planning 5 / cancelled 24。这些含历史迭代与中间轮次（标题带"第 N 轮/重跑"），**不能当当前链路的失败率**；近期(10-12～10-16)记录以 delivered 为主。
- 验收依赖真实产物：引用文件必须存在且非空，缺失即判 failed，不能靠执行者自述补齐。

## 2. 调研文档

**能做**：接下来一个问题与来源范围，最终收到**能追溯到原始出处**的 Markdown 文档（区分事实/推断/未确定项），验收后附件送达。

**已实现（源码/技能依据）**：与代码交付共用同一条交付链（同一组 `delivery_goal_*` / `goal_review_*`）；文档本身靠 `delivery_file_name=*.md` 登记为交付产物。验证技能侧有独立路径文件 `features/research-delivery.md`（下单、观察、验收、投递四步与"链接不等于支持结论"的注意事项）。

**已验证**：
- 交付过 Markdown 的目标（任务库）：`report.md`、`acceptance-report.md`×多、`windows-delivery-smoke-20261004.md`、`cloudflare-*-verification.md` 等，均 delivered。
- 调研类目标真实跑过且结果不一：**"复核修正日期的 Agent 邮箱调研报告" delivered**；"独立验收 Agent 专属域名邮箱调研报告""Agent 专属域名邮箱接入方案调研"停在 blocked；"隔离修复后的重新核验" cancelled —— 说明这条路能出成果，也会按规则停在需要人工判断的地方。
- 产出的研究文档自带来源与范围声明（例：`docs/multi-agent-defense-research-2026-10-12.md` 明写"仅静态核对、未做模型/Telegram 实验"）。

**限制（附依据）**：
- 无独立"网络检索"工具：公开信息走 API/搜索优先，需要登录或页面交互时才用专用浏览器；需要抓取/登录的站点会给验证带来人工接管环节（`features/research-delivery.md` Gotchas）。
- 限一份文件交付；多文档或多附件形态未验证。
- 引用真实性靠验收逐条抽查，链路本身不校验链接内容（同上 Gotchas）。

## 3. 一次性提醒与接续

**能做**：①按指定时间**一次性**安排任务，到点触发（Pi 离线时按 `late_policy` 补跑一次或跳过）；②登记持续跟进事项（等待/暂停/恢复改期/关闭），到点做检查、必要时发一条通知；③**用户明确授权后**，到点自动提交一次已登记的目标（"没人看着也能跑完"）。

**已实现（源码依据）**：`task_schedule_create / list / cancel`；跟进 13 个工具（`followup_create / list / amend / pause / resume / close`、`followup_execution_schedule / authorize / revoke / status`、`followup_check_begin / execute / finish`）；实现 `src/followups.ts`(27KB)、`tasks.ts`；表 `followup_items / followup_checks / followup_execution_grants / scheduled_goals`。

**已验证**：
- 一次性安排：`scheduled_goals` 3 条真实记录（2 dispatched、1 cancelled），`late_policy=run_once`，`notification` 有 always 与 failure_only 两种。
- 跟进全生命周期实测：登记 → 暂停(v2) → 恢复并改期(v3) → 显式人工关闭(v4，带 by=human 证据)。
- 授权自动执行**跑通**：ok 授权（time 条件，`condition_key` 精确绑定时点）→ 到点自动提交目标 → 执行 → 验收 3/3 通过 → 投递 `test-result.txt`（messageId 与 SHA-256 入回执）；`followup_execution_grants` 中该 grant 状态 `used`。
- 失败面也实测过：第一轮把 5 分钟窗口在登记途中用完，授权登记被拒（"先把事项设为等待"），**没有发生任何执行**，目标仍停在 planning —— 守卫按预期拦住了"用旧授权跑新时间点"。
- 检查事件四种结局都出现过：`decision`、`deliverable`、`no_change`、`continued` 各 1 次。

**限制（附依据）**：
- **不是周期任务**（工具描述明写"不是周期任务"）；重复提醒要另建事项。
- 授权必须**先于**时间点登记；条件或参数一变授权即失效，只覆盖**首次提交**，之后的验收/投递仍走既有协议。
- 主 Pi 离线期间不执行（`scheduling.automatic_checks=true` 依赖主 Pi 运行）；重启后按 `late_policy` 处理，不保证准点。
- 后台检查事件里工具受限（实测 bash 被拒："当前后台检查未获准使用该工具"），只能核对与通知。
- 事项摘要可能保留历史文字，**时间字段才是真源**；通知身份不得使用会增长的计数/时间桶（历史教训，见 memory.md）。

## 现在**不能**委派的（避免误解）

- 周期任务/长期无人值守的循环；多轮无人干预的长链（每次授权只覆盖一次提交）。
- 需要用户不在场时完成的人工环节：验证码、滑块、指纹、支付审批 —— 必须保留现场交回用户。
- 对外发送（邮件、发帖、发布站点）与任何不可逆外部写：需单独授权，投递回执不等于对方已读。

## 下单与验收速查

```text
代码交付  给：产物路径/文件名 + 逐项验收标准（方法要可核对）+ 返工上限（建议 ≥1）
调研文档  给：问题、来源范围、截止、交付 Markdown 名；验收抽查"结论↔原始来源"
提醒接续  给：时间+时区、等什么、只提醒还是授权到点自动执行一次（授权要早于时点）
验收看点  产物存在与哈希、drift 写入范围、宿主绑定与真实退出码；accepted 与 delivered 分开记
```

## 一句话结论

三块都**已实现且各有真实记录**：代码交付最成熟（29 次 delivered，含返工与 blocked 的真实分支；历史上的独立 Reviewer 策略曾交付过真实结果，该策略已于 2026-11-26 移除，历史记录保持原样）；调研文档可用但产出质量依赖来源与验收抽查；一次性提醒与接续能跑通"授权 → 到点自动执行 → 验收 → 投递"，前提是授权早于时点、且主 Pi 在线。
