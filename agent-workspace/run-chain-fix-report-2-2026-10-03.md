# 执行链收紧与独立复核补充报告（report-2）

- 日期：2026-10-03（+08:00）
- 性质：**补充报告**。已投递的 `run-chain-fix-report.md` 与已投递的验收报告保持原样（见 §4），本文件承载收紧、复核与重启核查的新内容。
- 当前最终版本验证：`npm run check` = **371 用例 / 369 通过 / 0 失败 / 2 跳过**，`duration_ms` 39868.3（跳过的两个为需要 `WORK_PI_REAL_TEST=1` 的真实 Pi `/new`、`/restart` 用例）；`tsc --noEmit` 通过。
- 本轮**不含** git commit（按用户要求暂不提交）。

## 1. 收紧后的自动重试条件

原来的"没有痕迹就可重试"被判定为过度推断：未发现工作区痕迹**不等于**没有执行过工具或没有外部副作用（网络调用、外部系统、baseline 之外的文件与命令都不会留下痕迹）。现在改为：

**许可必须来自可证明或已声明的事实**（`retryPermission()`，`src/run-failure.mjs`）：

| mode | 允许重试的条件 | 说明 |
| --- | --- | --- |
| `never`（**默认**） | 从不 | 收据写 `failure.suppressed = 默认不自动重试：无法证明上一次尝试没有执行工具或外部副作用，先对账` |
| `proven-no-tools` | `launchAttempted === false` | 只有"从未启动过 worker 进程"才是可证明的未执行；监督器循环内该条件恒不成立（⚠️ 见 §6.1） |
| `isolated-readonly` | 三条同时满足 | ① 声明文件 `.pi-isolated-readonly-task.json` **存在于本次运行的 pre-run baseline**（worker 自授无效）；② 内容 `{repeatable:true, readOnly:true}`；③ `cwd` 等于声明的隔离根 |

**执行痕迹只用于否决，从不用于授权**（`retryTraces()`）：工作区漂移、worker 阶段标记、结果文件出现，任一命中即拒绝重试并记 `retry-suppressed` + `failure.suppressed` 原因。`stdout`/`stderr` 字节数不作为痕迹（429 文本本身就写在 stderr）。

## 2. Retry-After 处理

1. **不截短**：`parseRetryAfter()` 返回真实值（`99999` → `99_999_000ms`），不再截到 15 分钟。
2. **超预算就停**：`serverDelay > 剩余预算` → 不等待、不提前重试，写成 `服务端 Retry-After 需要 Ns，但本次运行只剩 Ms：不截短等待、不提前重试，停止并报告限流`。
3. **上限归因优先**：达到 `maxAttempts` 时归因于上限（`已达本次运行的重试上限（n/max）`），不再错写成预算不足。
4. **每次尝试只读自己的 stderr 片段**（`record.stderrFrom/stderrTo` + `readSlice()`）：
   - 避免后续尝试更大的 Retry-After 被首次匹配掩盖；
   - 同时修正了同类问题——旧 429 文本不会把后续的**协议失败**重新归类为限流。失败分类与 Retry-After 解析都改用本条尝试的输出片段。

## 3. 独立复核结果（item 3）

同一范围共四轮，均由真实 coder/reviewer 进程执行；**三轮被如实发现的缺陷卡为 `blocked`（保留为审计事实，未改状态）**，第四轮通过并投递。

| 轮次 | 目标 | 结果 | 发现 | 处置 |
| --- | --- | --- | --- | --- |
| 1 | `3811a33c` | `blocked` | 成功尝试在 `attempts.json`/`progress.jsonl` 的 exit 事件里 `reason='error'`，与 `result.json` 的 `goal_complete` 矛盾；成功尝试无 `category` | 已修：`exited` + `category:'none'` + `retryPermission:'成功，无需重试'` |
| 2 | `1f8f1408` | `blocked` | 确认上述修复；另发现隔离声明可被 worker 自授（仅间接兜底） | 已修：声明必须存在于 pre-run baseline（`declarationWasPresentBeforeRun()`） |
| 3 | `d050f18b` | `blocked` | F1：`parseRetryAfter`/分类读到**累计** stderr，后续更大的 Retry-After 被首次匹配掩盖（真实复现 1s→600s 仍按 1s 重试）；F2：`maxAttempts=1` + `retry-after:600` 时抑制原因错写为"剩余预算不足" | 已修：按尝试切片读 stderr；上限归因提前 |
| 4 | `b462d55a` | **`delivered`** | 未发现问题（passed=true） | 投递 messageId **2180**，`acceptance-report.md`，13788 B，sha256 `ca672b98…` |

第四轮 reviewer 的独立动作（用于判断独立性）：亲自跑 `npm run check`（371/369/0/2）；在 `D:/tmp/rev-repro` **自建 5 个一次性 worker**（独立于 coder 的复现目录）直接驱动真实 `src/run-supervisor.mjs`，读回收据核对 `attempts`/`progress`/`suppressed` 文案；逐个读源码并用 `grep -n` 核对行号。

三轮 `blocked` 的验收报告保留在 `acceptance-reports/f28cba39…/`、`f8f24152…/`、`fb8debd6…/`（各自记录当轮发现与证据）。

## 4. 三次"真跑"的区分（item 5）

| 阶段 | 版本 | 目标 / run | 结果 | 真实投递回执 |
| --- | --- | --- | --- | --- |
| **A. 旧版本首次真跑** | 执行链初版（结果契约 + 429 退避 + 进度 + 漂移，未收紧重试、无 Retry-After 优先级） | `863787e9` / `8b289830` | 通过（coder 4m32s，reviewer 独立复核，`accepted` → `delivered`） | messageId **2163**，27124 B，sha256 `83a539be…` |
| **B. 当前最终版本独立复核** | 收紧后（§1、§2 + 四轮修复） | `b462d55a` / `c2505cd1` | 通过（第四轮） | messageId **2180**，13788 B，sha256 `ca672b98…` |
| **C. 重启后默认流程验证** | 重启后由**默认提示词**驱动（不靠 instruction 补齐） | —— | **未执行**（等待受管重启，见 §5） | —— |

关于已投递报告原样保留：
- `run-chain-fix-report.md` 已从投递副本（`acceptance-reports/8b289830…/acceptance-report.md` 的附录）**还原为投递当时字节**：14994 B，sha256 `3b37d1a424fc…`（与 reviewer 记录一致）。
- 因此旧报告的 §2 仍写着"卡在提交结果这一步"的旧表述；**本文件的 §5.3 是该表述的更正**，不改写旧报告。
- A 阶段与 B 阶段的验收报告各自独立，互不覆盖。

## 5. 重启核查与机制限制（item 4）

### 5.1 空闲核查（2026-10-03 18:5x）
- 无任何活动运行：`running` / `verifying` / `cancelling` / `rework` / `executed` / `needs_reconciliation` 目标数为 **0**
- 非终态目标：`blocked` 5 个（3 个复核轮次 + 2 个历史邮箱目标）、`planning` 4 个（从未启动，非执行中）
- 无 worker 进程：只剩主 Pi `14468`（16:01:42）与 `pi-supervisor.mjs` `26172`（16:01:42）；其余 node 进程是 OpenAI Codex 运行时服务器（与工作台无关）
- 执行租约：仅 `4f02203f` 一条已过期残留（2026-10-01 14:01），不影响判定
- 结论：**空闲条件满足**

### 5.2 机制限制：受管重启不能由 agent 触发
`pi-control.ts` 只把 `new` / `restart` 暴露为 Pi **命令**（`/restart`、`/new`），`index.ts` 注册的工具列表里**没有**重启工具。手工写控制文件绕过协议（需要本进程自我停机并写入健康回执）属于绕过 fail-closed 设计，**不做**。
→ 需要用户侧执行一次 `/restart`（或重启工作台）；重启后本会话按受管流程恢复，我可以在下一轮直接跑 §5.4 的验证任务。

### 5.3 第 5 次超时结论的更正（替换旧报告 §2 的表述）
旧报告写的是"卡在提交结果这一步"。按证据只能支持：**报告已存在（mtime 00:02:09），但没有结果提交（缺 `coder-result.json`），stdout/stderr 为 0 字节且当时没有进度记录，因此报告写完之后到被杀之间具体执行到哪一步无法判断**。可以确认的只是第 3、4 次失败都直接指向"结果提交"环节，故该环节值得加固；第 5 次只能归为"超时且缺少结果提交"。

### 5.4 重启后的验证计划（默认路径，不靠 instruction 补齐）
用一个隔离小任务（工作区放在 `tmp/` 下的独立沙箱目录）验证：
1. 该 run 的 `prompt.txt` **自带** `check-result.mjs` 自检命令与 `acceptance-reports/<runId>/acceptance-report.md` 路径 → 这是"扩展已加载新代码"的硬证据；
2. coder 按默认提示词写出合规结果并自检通过（不依赖 instruction 中的手工约定）；
3. reviewer 独立复核（含 `drift.json` 核对），其自身 drift 为 0 变更；
4. 投递拿到真实 messageId + sha256；
5. `progress.jsonl` / `attempts.json` 在真实运行中可用（含成功尝试 `reason=exited`、`category=none`）。

## 6. 未验证项

1. **§6.1** `proven-no-tools` 在监督器循环内不可达（`launchAttempted` 为真才进入循环）：该模式实际只在"启动前失败"语义上有意义，而那种情况由编排器按新 run 处理。当前保留该模式的显式拒绝分支，但它是**未启用的能力**。
2. 真实网关限流未复现：`Retry-After` 的实际返回、真实退避节奏、真实长跑中的进度定位，均只有隔离用例与一次性 worker 复现，没有真实 429 触发记录。
3. 重启后的默认提示词链路未验证（§5.4，等待 `/restart`）。
4. `parseRetryAfter` 只支持 1–9 位秒数与 HTTP 日期；10 位以上纯数字不匹配（返回 0，安全侧为"不按服务端等待"）。
5. 历史三个复核轮次目标保持 `blocked`（按"保留历史、不改回旧状态"处理），其结论已被后续轮次取代，但状态本身未变。

## 7. 提交范围（未 commit）

新增：
```
agent-workspace/src/result-contract.mjs
agent-workspace/src/result-contract.d.mts
agent-workspace/src/check-result.mjs
agent-workspace/src/run-failure.mjs
agent-workspace/src/run-failure.d.mts
agent-workspace/tests/run-chain.test.ts                      （19 个用例）
agent-workspace/run-chain-fix-report.md                      （= 投递副本字节，14994 B / 3b37d1a4…）
agent-workspace/run-chain-fix-report-2-2026-10-03.md         （本文件）
agent-workspace/acceptance-reports/8b289830-381c-4323-ae2b-8f22eabd39ca/acceptance-report.md   （A 阶段，已投递 2163）
agent-workspace/acceptance-reports/c2505cd1-277f-4509-a431-09ade55944fa/acceptance-report.md   （B 阶段，已投递 2180）
agent-workspace/acceptance-reports/f28cba39-cf5c-41fe-9930-9178e7404e10/acceptance-report.md   （第 1 轮 blocked）
agent-workspace/acceptance-reports/f8f24152-e413-4d4a-bb2c-be3127b7ac1b/acceptance-report.md   （第 2 轮 blocked）
agent-workspace/acceptance-reports/fb8debd6-4c61-4768-9e66-e57e3357f07b/acceptance-report.md   （第 3 轮 blocked）
```
修改：
```
agent-workspace/src/run-supervisor.mjs     (+276/-59)  纯本次：契约校验、重试许可、进度、漂移、stderr 切片
agent-workspace/src/run-files.mjs          (+21/-1)    纯本次：replace / appendLine / diffBaseline
agent-workspace/src/evidence-runner.ts     (+25/-2)    纯本次：失败类别入错误文本 + 类型
agent-workspace/src/goal-orchestrator.ts   (+99/-8)    ⚠️ 叠加：既有 goal-monitor 未提交改动 + 本次提示词契约与按 run 报告路径
```
待定项：`acceptance-reports/` 的忽略策略（当前 `.gitignore` 未忽略）——建议先提交这 5 份作为验收证据，后续再决定是否忽略 per-run 报告。
