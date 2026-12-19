# Goal Monitor 重复提醒修复报告

## 修改内容

- `src/goal-monitor.ts`
  - 30 分钟只作为首次关注门槛；通知身份固定为 `goal + run + status + stable issue`，不再使用时间桶、时间戳、原始错误或重试次数。
  - `check()`、异常升级和 `needs_human` 统一通过一个持久关注发送入口；日志节流不再决定通知是否重试。
  - 通知正文改用人类可读原因，原始异常留在 reconcile receipt、run issue 或诊断日志。
  - 取消提示按证据选择：完整收据提示 `/recovergoal`；仅无任何收据、进程已核实停止且终止关卡满足时提示可选择 `/terminategoal`；进程存活、身份未知、部分收据不推荐终止。
- `src/goal-events.ts`
  - 新增原子 `claimAttention()`：在同一 SQLite 写事务中识别旧桶记录、决定是否创建新身份并领取发送，避免并发 monitor 重复物理发送。
  - 兼容 `cancelling:N:default` 等旧身份：`success` / `unknown` 不重放，`sending` 不另起发送且过期转 `unknown`，多个旧 `pending` 只领取一个并保留其余审计记录。
  - 物理发送前发生数据库锁时事务回滚，后续 tick 可以重试。
- `src/convergence.ts`、`src/goal-orchestrator.ts`
  - `cancelling` 先检查各已启动阶段的退出收据；缺收据不再进入必然报错的 `recover()`。
  - 独立观察 PID + 创建时间；租约过期不作为进程停止证据。
  - `needs_human` 不改写取消结果，后台每轮继续观察；迟到收据齐全后仍走既有 `confirmCancellation` 协议。
  - 分类后的租约若恰好过期，监控仍使用该次收据证据快照，不会把 `cancellation_waiting` 误送进必然失败的恢复。
  - 区分完整收据、部分收据、进程存活、身份未知和满足人工终止条件等稳定分类。
- 测试
  - 更新原“跨时间桶应重发”测试为同一异常永久只提醒一次。
  - 增加跨多个桶、monitor 重建、数据库重开、新 run/状态/故障分类、旧桶 `success`/`unknown`/`sending`、并发 monitor、真实 SQLite 锁、迟到收据、正常取消、进程身份与提示适用性回归。
- 文档
  - `README.md` 更新当前通知去重、取消观察和命令提示规则。
  - `docs/run-reconciliation-2026-10-02.md` 追加后续修复说明，保留原始核查和处置事实。

## 验证结果

在 `D:\Game\work-pi\agent-workspace` 执行：

```text
npm run check
> npm run typecheck && npm test

TypeScript: tsc --noEmit 通过
Tests: 352 total, 350 passed, 0 failed, 2 skipped
Duration: 38168.2716 ms
```

跳过的 2 项是原有、需要 `WORK_PI_REAL_TEST=1` 的真实 Pi `/new` 与 `/restart` 测试，不属于本次逻辑失败。最终完整运行 0 失败；此前一次完整运行出现 1 个 `pi-supervisor` 操作标记释放时序失败，未改代码立即完整重跑后通过，记录为与本修复无关的测试时序抖动而不隐瞒。

另外执行了 `tests/goal-monitor.test.ts`：22 项全部通过；`git diff --check` 对本次相关受跟踪文件无 whitespace error。

## 未验证部分

- 未向真实 Telegram 发送测试通知，未做真实 Bot 端到端投递验证；通知传输使用隔离模拟函数验证。
- 未对正在运行的主 Pi 执行重载或重启；新逻辑尚未加载到现有主实例。
- 未使用真实长期遗留 worker 做破坏性进程处置；进程存活、PID 复用、不可核实和停止状态通过注入式进程探针验证。

## 加载方式

待主 Pi 空闲且没有执行中的目标时，使用 `/reload` 或通过项目受管入口重启主 Pi。不要为了加载本修复中断正在执行的 worker。

## 实施边界核对

- 开始前已检查 Git 状态，并保留工作区内原有未提交修改；未回退其他人的 `goal-monitor.ts`、`convergence.ts` 等改动。
- 未操作真实目标 `4f02203f-a31c-490d-b9f5-2286883a6fd9`。
- 未执行 `/terminategoal`，未手工修改或清理真实数据库、真实 goal outbox。
- 所有新增数据库兼容与通知测试均使用内存数据库或独立临时目录。
