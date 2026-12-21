---
name: verify-pi-supervisor
description: 验证 Windows Pi 监督器的身份隔离、会话控制、有限崩溃恢复与状态 JSON 发布。修改这些协议或排查恢复回归时使用。
---

# 验证 Pi 监督器

Codex 项目入口为 `.agents/skills/verify-pi-supervisor/`。原 `.cursor/skills/verify-pi-supervisor/` 文件保留，本入口的命令与功能页独立使用新目录。

在 Windows 实机运行现有监督器与假 Pi 协议夹具，保存命令、TAP、退出码和合成状态证据。范围见 [功能索引](features/README.md)。本技能验证本地 Windows 适配；主 Pi、真实模型、Telegram bridge 与手机端到端仍需单独授权和验收。

## Launch

从仓库根目录运行以下命令。使用 Node >=22.19 与 `agent-workspace/node_modules` 已有的本地 `tsx`，无需安装依赖或保持服务运行。

```powershell
node .agents/skills/verify-pi-supervisor/helpers/verify.mjs doctor
```

`doctor` 只读检查 Windows、Node、本地依赖、源码、夹具和源码哈希。退出码 `0` 且输出的 repo、tsx 与 sourceHashes 对应当前检出，表示验证环境可运行。退出码 `2` 时按输出的原因和下一步修复前置条件，再检查。该检查不代表主 Pi 已就绪。

真实入口为根目录 `run-pi-main.ps1`，兼容入口 `run-pi.ps1`，运行时由 `resolve-pi-runtime.ps1` 解析。日常入口还包括 `launcher/bin/pi.ps1` 与 `agent.ps1 start`。本技能不运行这些入口，不重载或替换正在工作的主 Pi。

## Doctor

任何异常先重跑上面的只读检查。已有一次运行时，使用其输出的绝对目录核对归属与状态。

```powershell
node .agents/skills/verify-pi-supervisor/helpers/verify.mjs doctor --run ABSOLUTE_RUN_DIR
```

`ABSOLUTE_RUN_DIR` 必须替换为帮手实际返回的目录。身份或进程状态未知时保留目录与证据，按拒绝信息核查。

## Drive

先预览，再执行。`run` 会调用现有测试收回自己的假 Pi，因此也提供 `--dry-run`。

```powershell
node .agents/skills/verify-pi-supervisor/helpers/verify.mjs run --feature all --dry-run
node .agents/skills/verify-pi-supervisor/helpers/verify.mjs run --feature all
```

按修改范围运行 `--feature identity`、`--feature control`、`--feature recovery` 或 `--feature publication`。逐项步骤和预期结果在功能页中。每次 `run` 都是独立的短命 CLI；正常验证必须退出 `0`，命中测试数大于零，TAP 无失败。退出 `1` 表示验证失败，退出 `2` 表示用法、前置条件或安全清理检查拒绝；两者都不能报告通过。

验证故障识别能力时运行以下演练，然后用正常 `publication` 重新验证。

```powershell
node .agents/skills/verify-pi-supervisor/helpers/verify.mjs run --feature publication --fault legacy-report --dry-run
node .agents/skills/verify-pi-supervisor/helpers/verify.mjs run --feature publication --fault legacy-report
node .agents/skills/verify-pi-supervisor/helpers/verify.mjs run --feature publication
```

`legacy-report` 只在隔离验证进程恢复旧 `report` 行为，预期断言失败并退出 `1`。把它记为故障演练符合预期，不能计作产品通过。帮手只接受这项已知故障注入，不修改生产源码。

## Evidence

`run --feature all` 只覆盖监督与崩溃恢复的两份测试，不代表工作台全量检查。交付前另在 `agent-workspace/` 运行 `npm run check`，保存首次失败及最终日志。定向重跑通过不能覆盖原始失败；`run-chain` 的已知时序条件与归因限制见 [调查记录](../../../agent-workspace/docs/run-chain-flake-investigation-20261029.md)。

每次运行在真实系统 TEMP 下创建直接子目录 `work-pi-supervisor-verify-UUID`。根目录保存 `owner.json`、`manifest.json`、`evidence/` 与 `scratch/`。记录帮手返回的绝对目录。保留原始 stdout、stderr、退出码、执行命令、`summary.json` 和清理前的合成夹具快照，核对对应功能页列出的状态。

帮手使用本地 `tsx`、已有 `isolated-environment.mjs` 与 Node TAP 测试执行器，选择 `pi-supervisor.test.ts` 和 `pi-crash-recovery.test.ts` 的具名测试。子进程 TEMP/TMP 指向本次 `scratch`，清除继承的 `NODE_OPTIONS`、`PI_AGENT_`、`PI_CODING_AGENT_DIR`、`QQ_MAIL_` 和 `WORK_PI_REAL_TEST`，启用监督器夹具诊断。数据库和会话均为合成数据。真实历史数据库、凭据与用户会话不作为夹具。

用 TAP 断言与收据核对动作和结果。`result.json`、出生身份、精确会话、预算、停止事实与就绪证据分别核对。JSON 展示成功或进程退出不能替代权威数据库事实、业务验收或实际投递。

`--dry-run` 只输出计划，预期不创建运行目录，不派生子进程，不删除文件，不访问网络。报告 dry-run 验证时还需观察这些副作用确实未发生。

## Cleanup

每次正常或失败运行后都清理。先确认命令已经结束，再预览和执行以下命令。

```powershell
node .agents/skills/verify-pi-supervisor/helpers/verify.mjs cleanup --run ABSOLUTE_RUN_DIR --dry-run
node .agents/skills/verify-pi-supervisor/helpers/verify.mjs cleanup --run ABSOLUTE_RUN_DIR
```

清理核对真实 TEMP 直接子目录、路径归属、owner、manifest 与受管进程状态，仅删除 `scratch/`。原有测试负责收回本次派生的假 Pi；只允许按已知 PID 和身份处理本次子进程。超时终止同样限定在本次归属内。异常退出或无法证实进程已消失时，清理退出 `2` 并给出下一步，保留现场供核查。禁止按进程名批量终止。

清理后重新检查 `owner.json`、`manifest.json`、`evidence/`、日志、`summary.json` 和合成快照仍存在。证据丢失表示此次验证流程未完成。

## Helpers

`helpers/verify.mjs` 提供 `doctor`、`run`、`cleanup`，用法见上文。`helpers/capture-fixtures.mjs` 由 `run` 自动预载，在现有测试删除临时 `crash-*` 数据库夹具前复制到 `evidence/fixtures/`。监督器夹具由运行结束后的收集步骤保留。

`helpers/legacy-report.mjs` 是由 `--fault legacy-report` 加载的受限故障预载，只在验证进程导入当前 `PiCrashRecovery` 和 `writeJsonAtomic`。这两个预载文件无需直接执行。

源码或用户入口变化后，使用 `/maintain-verification-skill` 核对功能索引、具名测试与实际行为。维护时更新本技能的覆盖边界，并重新保存正常验证、预期失败演练与清理证据。
