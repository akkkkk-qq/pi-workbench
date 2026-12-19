# 记忆子系统（Windows / work-pi 适配版）

四层记忆：**static memory**、**recap**、**session_search**、**mem0**，全部在 `.pi-agent-joye` 内自治运行。任何一层失败都不阻断主对话，且失败必须可被 `/memory-status` 观察到（不允许静默吞错）。

> 按日期记录的架构演化、模型切换对比与历史阶段验证已归档至 [docs/memory-changelog.md](docs/memory-changelog.md)；本文聚焦**现行规范、运行配置与验证入口**。

---

## 职责与信任边界（核心）

| 子系统 | 存储位置 | 现行写入 / 触发机制 | 信任级别 | 失败影响 |
|---|---|---|---|---|
| **static memory（L0）** | 分类目录 `memories/{user,feedback,traps,reference}/<id>.md`（或旧版 `memory.md` / `user.md`） | 主 Agent `memory` 工具维护 / 人工维护；快照在 `agent_end` 持久化（`before_agent_start` 不推进会话条目）；`/memory-status` 持续观测 L0 前缀字节（目标 ≤ 8KB） | 长期偏好与规则；`## 好习惯` 置顶 `<rules>` 并从 `<memory>` 剥离避免重复注入 | 缺失或无效 → degraded，不影响主对话 |
| **state slots（L1 状态槽）** | `state-slots.json`（单值 KV 覆写） | 主 Agent `state_slot` 工具维护；`agent_end` 经固定模型单次分流抽取写入 `verified_by="inferred"`（严禁静默覆盖未过期的 `verified_by="user"` 槽位，拒绝保留交付键与凭据）；仅在当轮消息尾部注入，不进 L0 系统提示 | **当下可变状态线索**（带 `[用户确认]`/`[推断]` 标注），不得冒充任务交付状态 | 损坏 → degraded，不影响主对话 |
| **recap / rolling recap（L2）** | `recaps/YYYY-MM-DD.md` + `recaps/rolling-latest.json`（6 段压缩接力）+ `recaps/rolling-history.jsonl` | `agent_end` 静默提取单行 recap；`context-budget` / `session_compact` 在压缩后输出并幂等落盘 6 段结构化接力（Goal / Decisions / State / Artifacts / Risks / Next），并优先供 Lane B 补充召回 | **仅为近期检索与接力线索，不是任务完成证据** | 写入失败记状态，不中断主回复 |
| **session_search（L3 Pi 本地）** | `session-search/index.db`（SQLite FTS5 + trigram） | 检索前自动增量索引；主实例（`PI_AGENT_WORKSPACE_ROLE=main`）在 `agent_settled` 空闲时按冷却间隔异步增量建索引，与显式检索共享单飞 Promise | 明确标注**【历史会话内容】**，只能作线索，不能冒充当前事实 | 默认纯本地；`summarize=true` 调用当前模型，失败回退原始片段 |
| **obelisk ledger（L3 跨 Agent 工程账本）** | `.runtime/obelisk/obelisk.sqlite`（`@obelisk-apps/cli`，SQLite + FTS5） | 永不自动注入主 Prompt；主 Pi 通过 `engineering_ledger` 工具 / `/ledger` 按需查询，所有 Worker 通过 `node .pi-agent-joye/scripts/ledger-cli.ts` 共享下钻（Sessions / Windows 归一化 File Trails / Failure Ledger） | 明确标注**【L3 工程账本历史记录】**，只读线索，不替代工作区源码与 SQLite 任务收据 | CLI 缺失/禁用/超时 → degraded，不影响主对话与 `session_search` |
| **mem0** | `mem0-data/`（本地嵌入式 Qdrant + 常驻 `mem0-daemon.py` + int8 量化 `jina-zh`） | 读：默认 `recall.mode=cue`（命中回忆线索时召回，流式消息在 `input` hook 补召回，`minScore=0.30`，可选 Jev 前置门控）；写：`agent_end` 经固定模型事实筛选后沉淀（默认不记）+ 成功时 best-effort Telegram 推送；同进程通过 `globalThis` `withMem0Lock` 串行访问 Qdrant | `<recalled-memory>` 标注为**背景线索**（置信标签阈值 `0.30/0.40`），引用前须回源核实 | gate/daemon/CLI 任一失败均降级且可观察，前三层不受影响 |

**当前任务状态的唯一权威：SQLite 任务状态 + runner 收据。** 历史检索、recap 与 mem0 召回均不得作为当前任务状态、验收通过或执行授权证据。

---

## 分类记忆、有效期与用户纠偏

启用分类目录后，`memories/{user,feedback,traps,reference}/<id>.md` 保存 Markdown 正文和 Frontmatter（`type`、`scope`、`updated_at`、`expires_at`、`verified_by`、`status` 与修订标记）。运行目录下的分类文件按本地数据忽略。

- **常驻提示**：最多装入 2,400 字符的全局无期限 `user`/`feedback`，以及最多 800 字符的全局 `traps` 单行标题目录（不含踩坑长正文与 `reference` 正文）；超限未常驻条数由 `/memory-status` 报告。其余正文用 `memory_lookup` 按 ID 或关键词查阅；项目限定条目只对项目根目录及其子目录可见。
- **有效期**：使用含秒和时区的 ISO 8601 时间（如 `2026-12-01T18:00:00+08:00`），到点即失效。历史中由 `memory_lookup` 返回的正文会在每次模型调用前按 ID、版本、有效期及项目范围复核过滤（原始会话文件保持不变）。
- **纠偏**：先用 `memory_lookup` 取得 ID 和版本，再用 `memory` 的 `replace` 提交 `id`、`expected_revision` 和新正文（用户明确确认时填 `verified_by: "user"`）；旧版本拒绝覆盖。`remove` 写入撤销状态并保留原正文供本地核对。

### 预览、启用和回滚

```powershell
# 1. 预览迁移方案（$PiDir 为目标 Pi 配置目录）
node .pi-agent-joye/scripts/memory-migrate.ts --dir $PiDir

# 2. 空闲时停止主 Pi，用预览输出的确认码应用迁移（原 memory.md / user.md 保留不动）
node .pi-agent-joye/scripts/memory-migrate.ts --dir $PiDir --apply $PlanId
```

回滚时停止主 Pi，将 `memories/` 改名为 `memories-archive-<日期或批次>/` 再启动即可重新读取旧文件；改回原名可重新启用。

---

## 离线记忆体检 `/memory-dream`

Pi 终端运行 `/memory-dream` 生成本机 JSON 提案并列出命中条目摘要与报告路径；Telegram `/memory_dream` 按主 Pi 启动目录扫描，只回复计数与提案 ID（不外发本机路径与私密正文）。CLI 支持 `--workspace` 指定仓库根目录：

- **到期（`expired`）与待审积压（`needs-review`）**：核对 `expires_at` 与 `status: "needs_review"` 条目；旧稿标题日期仅提示人工核对（`legacy-date`）。
- **重复（`duplicate`）**：按类型、项目范围、有效期与归一正文判重，优先保留用户核验条目。
- **显式声明冲突（`source-conflict`）**：比对根目录 `AGENTS.md`、`README.md` 或 `agent-workspace/README.md` 代码围栏外独立一行的 `<!-- memory-fact: key = value -->` 声明。
- **工作区失效路径锚点（`stale-path`）**：提取活跃分类记忆正文中反引号包裹的工作区子目录路径，缺失时标记 `review` 提示修订或撤销。

```powershell
# 生成提案
node .pi-agent-joye/scripts/memory-dream.ts --dir $PiDir --workspace $RepoDir

# 24 小时内逐条确认应用或回滚
node .pi-agent-joye/scripts/memory-dream.ts --dir $PiDir --apply $PlanId --item $ItemId
node .pi-agent-joye/scripts/memory-dream.ts --dir $PiDir --rollback $PlanId --item $ItemId
```

---

## 文件地图

```text
.pi-agent-joye/
├── scripts/
│   ├── pi-search.py                # 检索引擎: index / search / stats（纯本地标准库，无网络）
│   ├── ledger-cli.ts               # L3 跨 Agent 只读账本共享 CLI（供主 Agent 与 Worker 直接调用）
│   ├── mem0-cli.py                 # mem0 CLI: status / add / search / list / delete
│   ├── mem0-daemon.py              # 常驻服务：stdio JSONL，单 Memory 实例，热查询
│   ├── mem0-build-model.py         # 一次性构建 jina-zh int8 量化模型（产物不进 git）
│   ├── mem0-reembed.py             # 换 embedder 后重算存量向量（默认 dry-run + 备份）
│   ├── memory-migrate.ts           # 旧版 memory.md/user.md → 分类记忆迁移工具
│   └── memory-dream.ts             # 离线记忆体检提案、应用与回滚工具
├── lib/
│   ├── memory-runtime.ts           # 共享运行时：配置解析、受控 Python、daemon/锁、状态落盘
│   ├── obelisk-ledger.ts           # L3 Obelisk 跨 Agent 工程账本封装（无 BOM 配置、路径归一化、只读下钻）
│   ├── rolling-recap.ts            # L2 压缩后 6 段滚动接力解析、原子落盘与 Lane B 查询提取
│   ├── state-slots.ts              # L1 可变状态槽单值覆写、用户槽保护与尾部动态渲染
│   ├── telegram-notify.ts          # 自动沉淀写入成功后的 Telegram 推送（best-effort）
│   └── jev-recall-gate.ts          # Jev 前置门控（off/shadow/active，fail-open）
├── extensions/
│   ├── pi-session-search.ts        # session_search 工具 + /pi-search + /memory-status + 空闲异步建索引
│   ├── session-recap.ts            # recap 提示注入（可选静默）+ 落盘 + 去重
│   ├── memory-inject/index.ts      # 常驻记忆注入与去重 + mem0 召回 + /memory-add /memory-delete
│   └── mem0-autosediment.ts        # agent_end 自动沉淀：固定模型事实筛选 + 受控写入
├── memory-config.json              # 子系统配置（不含密钥；env > 本文件 > 默认值）
├── mem0-config.example.json        # mem0 配置模板（真实 mem0-config.json 已被 gitignore）
├── mem0-requirements.lock.txt      # venv 依赖锁定清单
├── tsconfig.typecheck.json         # 记忆扩展类型检查配置
├── docs/memory-changelog.md        # 历史演化与阶段验证归档
└── tests/
    ├── workspace-deps.ts           # 独立 worktree / CI 下受控包解析回退（保留原生 ESM ?test=N 隔离）
    ├── classified-memory.test.ts   # 分类记忆、迁移、有效期与 /memory-dream 测试
    ├── core-memory.test.ts         # 常驻记忆读写与约束测试
    ├── memory-extensions.test.ts   # TS 扩展层集成测试（须用 node --test，禁用 tsx）
    ├── telegram-notify.test.ts     # 写入推送单元测试（注入 fetch，不触网）
    ├── test_session_search.py      # 检索引擎确定性测试（26 项）
    ├── test_search_upgrade.py      # trigram/升级专项测试（6 项）
    └── test_mem0_e2e.py            # mem0 端到端测试（一次性用户，缺 venv 退出码 2）
```

---

## 受控 Python 调用规范与 mem0 环境重建

### 硬性约束

- 一律通过 `execFile(解释器, [脚本, ...args])` 参数数组调用：**禁止把 `.py` 当可执行文件启动，禁止拼 PowerShell 命令字符串**。
- `pi-search.py` 仅使用 Python 标准库（sqlite3/json/pathlib），解释器按 `PI_SEARCH_PYTHON` → `memory-config.json` → 自动探测（`PATH` 与常见安装路径）解析，不依赖单一硬编码路径。
- `mem0` 使用隔离 venv（默认 `.runtime/mem0-venv/Scripts/python.exe`，`MEM0_PYTHON` 可覆盖）。
- 子进程环境强制 `PYTHONIOENCODING=utf-8`、`PYTHONUTF8=1`；所有调用带超时与 `maxBuffer`，失败分类为 `timeout / spawn-error / exit-nonzero / parse-error` 写入 `tmp/memory-status.json`。

### mem0 环境重建

```powershell
# 1. 创建隔离 venv 并按锁定清单安装
python -m venv <WORK_PI_ROOT>/.runtime/mem0-venv
& <WORK_PI_ROOT>/.runtime/mem0-venv/Scripts/python.exe -m pip install -r <WORK_PI_ROOT>/.pi-agent-joye/mem0-requirements.lock.txt

# 2. 首次下载 embedding 模型（fastembed/ONNX，镜像需禁用 Xet 协议）
$env:HF_ENDPOINT = "https://hf-mirror.com"
$env:HF_HUB_DISABLE_XET = "1"
$env:FASTEMBED_CACHE_PATH = "<WORK_PI_ROOT>/.runtime/fastembed-cache"
& <WORK_PI_ROOT>/.runtime/mem0-venv/Scripts/python.exe -c "from fastembed import TextEmbedding; TextEmbedding('jinaai/jina-embeddings-v2-base-zh')"
```

- **凭据边界**：本地 embedding（`jinaai/jina-embeddings-v2-base-zh`，768 维，支持 `scripts/mem0-build-model.py` 动态 int8 量化至 `.runtime/mem0-model-jina-zh-uint8`）无需外部密钥；`add()` 事实抽取使用 `DEEPSEEK_API_KEY`（配置文件只写 `api_key_env`，密钥放 `.pi-agent-joye/local-secrets.env` 或 Windows 用户环境变量，严禁写入跟踪文件）。换 embedder 须停 Pi 后执行 `scripts/mem0-reembed.py --apply`。
- **Jev 前置门控（可选）**：位于 `memory-config.json` 的 `recallGate`（`off` / `shadow` / `active`，支持 `typesafe` 与 `vercel-gateway` 两种绑定配置），仅门控自动 mem0 召回；发往 Jev 的 `state` 只含清洗脱敏后最多 120 字的用户正文，任何异常一律 fail-open。

---

## 命令与工具

| 入口 | 位置 | 说明 |
|---|---|---|
| `session_search` | LLM 工具 | 检索 Pi 历史对话（默认当前模型扩展关键词，可设 `expand=false` 纯本地或 `summarize=true` 摘要） |
| `engineering_ledger` | LLM 工具 | 查询 L3 跨 Agent 工程账本（`overview` / `search` / `file_trails` / `failures`，只读按需下钻） |
| `/ledger <subcmd>` | TUI + Telegram | 手动查 L3 跨 Agent 账本或触发 `/ledger build` |
| `memory` / `memory_lookup` | LLM 工具 | 维护和按 ID/关键词查阅分类常驻记忆（L0） |
| `state_slot` | LLM 工具 | 维护和查阅可变状态槽（L1 单值覆写，`set`/`delete`/`list`） |
| `/pi-search <关键词> [条数]` | TUI + Telegram | 纯本地历史会话检索 |
| `/pi-search-summary <关键词>` | TUI | 检索并用当前模型摘要前 3 个会话 |
| `/memory-status` | TUI + Telegram | 查看 static / context / recap / session index / recall gate / mem0 / mem0 write / query expansion 状态 |
| `/memory-dream` / `/memory_dream` | TUI + Telegram | 离线记忆体检（Telegram 侧严格脱敏只回计数与提案 ID） |
| `/memory-add <文本>` / `/memory-delete <ID>` | TUI + Telegram | 仅 mem0 可用时显式写入或删除 |

---

## 测试与 Windows CI 入口

```powershell
# 1. 记忆 TS 回归测试（分类记忆、常驻记忆、提前压缩、L2 6 段接力、L1 状态槽、扩展集成、Telegram 推送）
#    必须使用 Node 原生 `node --test`（>=22.18），禁止使用 tsx（tsx 会忽略 ?test=N 造成跨测试状态污染）
node --test .pi-agent-joye/tests/classified-memory.test.ts .pi-agent-joye/tests/core-memory.test.ts .pi-agent-joye/tests/context-budget.test.ts .pi-agent-joye/tests/rolling-recap-and-state-slots.test.ts .pi-agent-joye/tests/memory-extensions.test.ts .pi-agent-joye/tests/telegram-notify.test.ts

# 2. 记忆 Python 检索测试（26 项 + 6 项）
python .pi-agent-joye/tests/test_session_search.py
python .pi-agent-joye/tests/test_search_upgrade.py

# 3. 记忆扩展类型检查与工作台回归
npm --prefix agent-workspace run typecheck:memory
npm --prefix agent-workspace run check

# 4. 可选：mem0 端到端测试（一次性用户+临时数据目录；缺 venv 输出 BLOCKED 退出码 2）
python .pi-agent-joye/tests/test_mem0_e2e.py
```

- 上述第 1、2、3 项已统一接入 [.github/workflows/windows-check.yml](../.github/workflows/windows-check.yml)；在独立 worktree 中运行第 1 项时，`tests/workspace-deps.ts` 会自动回退解析主仓库或当前 checkout 的 `agent-workspace/node_modules`，无需手工拷贝依赖。
- 修改扩展或配置后，在无运行中任务时执行 `/reload`（改 `settings.json` 需重启主 Pi）生效。

---

## 安全边界

1. **密钥零落地**：密钥值不写入仓库、日志、测试产物或 Telegram；配置只存环境变量名，状态与错误输出做密钥脱敏。
2. **不发真实 Telegram 测试消息**：测试一律走隔离 `PI_CODING_AGENT_DIR` 与模拟传输；Telegram 命令注册为 best-effort，不可用时 TUI 命令照常。
3. **不修改任务协议记录**：记忆子系统只写自有目录（`memories/`、`recaps/`、`session-search/`、`mem0-data/`、`tmp/`），绝不改写任务数据库、runner 收据或已交付记录。
4. **历史不当现在**：检索与召回输出一律带来源标注与免责声明；当前任务状态以 SQLite 任务状态与 runner 收据为准。
5. **不自动污染长期记忆**：绝不把对话原文直接写入 mem0；自动沉淀经 LLM 事实筛选（默认不记），筛选失败降级为不写入。
