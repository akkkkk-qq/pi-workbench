# 记忆子系统历史演化与阶段验证记录

[返回记忆子系统现行规范](../README-memory.md)

本文件归档原 `.pi-agent-joye/README-memory.md` 中按日期记录的架构演化、性能实测、模型切换与阶段冒烟记录。**其中部分早期设计（如每轮自动双 Lane 召回、拼入 `systemPrompt` 等）已被后续迭代替代，现行默认行为请以 [README-memory.md](../README-memory.md) 与源码为准。**

---

## 2026-12-01：快照落盘延迟到 `agent_end`

- **问题**：常驻记忆文件在两轮之间变化时，`memory-inject` 此前在 `before_agent_start` 直接调用 `pi.appendEntry("work-pi-memory-snapshot-v1", ...)`。在 Pi 1.4 中，`before_agent_start` 位于 Relay 签发内部消息与核心 `__workPiValid` 核对 `leafId` 之间，导致后台唤醒事件（`ego-return`、`goal-review`）因 `leafId` 被推进而被静默丢弃并停放在 `needs_attention`。
- **改动**：`before_agent_start` 仍即时读取最新常驻记忆并注入当轮 `systemPrompt`，不再调用 `pi.appendEntry`；改为在 `agent_end` 统一持久化未落盘快照，写入失败记为 `degraded` 并在下轮重试。Relay 的 `leafId` 准入防线不放宽。

## 2026-11-29：首字延迟（TTFT）与上下文信噪比优化

- **背景**：实测主会话输入到首字延迟达 `78,114ms`（`preAgentMs=72ms`、`agentToFirstTextMs=78,042ms`），定位到四项叠加开销：`defaultThinkingLevel="high"` 长考、`memory-inject` 将 `## 好习惯` 重复注入 `<rules>` 与 `<memory>`、`session-recap` 每轮注入尾巴指令、`session_search` 仅在调用时同步做增量 FTS5 索引（132 会话 6 变更实测 `4,903ms`）。
- **改动**：
  - `extensions/memory-inject/index.ts`：`splitRulesAndMemory` 将 `## 好习惯` 置顶注入 `<rules>` 后从 `<memory>` 剥离，合并双段策略提示；
  - `extensions/session-recap.ts` / `lib/memory-runtime.ts` / `memory-config.json`：新增 `recap.injectPrompt`（代码缺省 `true`，生产配置 `false` 静默提取首句落盘）；
  - `extensions/pi-session-search.ts`：`PI_AGENT_WORKSPACE_ROLE=main` 且 `search.backgroundIndex` 开启时，在 `agent_settled` 空闲且无排队消息时按冷却间隔（默认 30s）异步增量建索引，并与显式检索按 `dbPath` 共享 `globalThis` 单飞 Promise；
  - `settings.json` / `user.md`：`defaultThinkingLevel` 调为 `"low"`。
- **验证**：隔离目录 `memory-extensions.test.ts` + `core-memory.test.ts` 57/57、`telegram-notify.test.ts`、`test_session_search.py`（26/26）、`test_search_upgrade.py`（6/6）通过。

## 2026-11-12：Telegram 写入推送与常驻快照同步调整

- **Telegram 写入推送**：由 `lib/telegram-notify.ts` 复用 `telegram.json` 的 `profiles.default.allowedUserId`，仅在自动沉淀写入成功后 best-effort 推送（新条目 `🧠 已记忆：<提炼句>`，判重合并加 `（已有相似记忆，已合并）`），纯文本、关预览、超 900 字截断，结果写 `tmp/autosediment.log`；开关 `sediment.notifyTelegram`（默认 `true`，`WORKPI_MEMORY_TELEGRAM_NOTIFY=0` 可关）。验证：58/58 单测通过，经用户同意实发链路测试消息回执 `4086`。
- **常驻记忆更新同步**：从“写入后每轮追加完整 `current-core-memory`”改为“变化时同步一次系统提示与快照”，避免长会话每轮重复数 KB；代价是变化当轮前缀更新一次。验证：50/50 通过。

## 2026-11-11：流式消息补召回、mem0 串行化、常驻服务与 int8 量化

- **流式补召回与串行化**：
  - `agent_end` await 沉淀写入（约 10.4s）期间用户发来 steer/followUp 不走 `before_agent_start`，新增 `memory-inject` 的 `input` hook 在 `mode=cue` 且 `streamingBehavior` 存在时补召回（`recallGate.reason=cue-match-streaming`）。
  - `lib/memory-runtime.ts` 在 `globalThis`（`Symbol.for("work-pi.mem0.queue.v1")`）挂载 `withMem0Lock` 串行化同进程多扩展 jiti 副本对嵌入式 Qdrant 的访问。
- **mem0 常驻服务（`scripts/mem0-daemon.py`）**：
  - 解决每次冷启动 Python 支付 ~6s 的问题（`import mem0` 2.16s + `Memory.from_config` 3.85s，热查询仅 32–38ms）。采用 stdio JSONL 协议，复用单 `Memory` 实例，状态挂 `globalThis`（`Symbol.for("work-pi.mem0.warm.v1")`），握手校验协议版本与配置哈希，进程退出后先 `waitProcExit` 再降级冷 CLI。
- **embedding 权重量化（int8）**：
  - RSS 794MB 中 ~640MB 为 jina-zh fp32 ONNX 权重。`scripts/mem0-build-model.py` 做 per-channel QUInt8 动态量化产出至 `.runtime/mem0-model-jina-zh-uint8`（154MB）；`mem0-cli.py` 透传 `specific_model_path`，缺失时静默回退 fp32。
  - 实测：ready 4.3–4.4s、热查询 46–114ms（中位 ~50ms）、RSS 从 794MB 降至 340MB；20 条合成库对照 fp32 MRR 0.975 vs uint8 0.950（top3 均 20/20），噪声最高 0.273 < `minScore=0.30`。换模型需停 Pi 后执行 `scripts/mem0-reembed.py --apply`。

## 2026-11-10：沉淀断链修复与召回改为线索模式（`cue`）

- **问题**：Magpie 下架 `Qwen/Qwen3.7-Plus` 后筛选返回 404，却被记成 `mem0Write.ok=true` 的跳过；同时 `preAgentMs=10146` 占首字耗时 60%。
- **改动**：
  - 筛选模型改默认 `auto/deepseek-v4.1-flash`（`WORKPI_AUTOSEDIMENT_BASE` / `WORKPI_AUTOSEDIMENT_MODEL` 优先），提示词附当天日期，`max_tokens` 300→600，筛选失败写 `ok:false`/`state=degraded`，新增 `tmp/autosediment.log`；
  - `recall.mode` 新增 `cue` 为默认（仅命中回忆线索时自动召回）；新增 `recall.minScore=0.30`（位于 jina-zh 噪声带 ≤0.26 之上）。

## 2026-10-24：Embedding 模型切换为 jina-zh

- **背景**：旧模型 `all-MiniLM-L6-v2`（384 维英文）对中文查询→英文记忆跨语言检索失效。切换为 `jinaai/jina-embeddings-v2-base-zh`（768 维，fastembed），整库重建并留存备份 `mem0-data-backup-20261024-prejina/` 与 `mem0-data-old-384/`。
- **阈值再校准**：召回信任标签阈值从 0.45/0.55 调整为可配置的 `0.30/0.40`（`impressionThreshold/confidentThreshold`）。
- **验证**：Test C 24/24、隔离 `--print` 三会话冒烟通过（S1/S2 写入 2 条，S3 跨会话召回 2 条，留存目录 `tmp/smoke-jina-20261024/`）；真实主 Pi 生产回合召回注入 5 条、耗时 ~5s。

## 2026-10-15：会话快照与追加式自动召回

- 常驻 `memory.md`/`user.md` 改为首轮捕获快照存入会话 custom entry `work-pi-memory-snapshot-v1`；自动召回通过 `before_agent_start.message`（`work-pi-memory-context`，`display=false`）追加而非重写 systemPrompt，替代了早期的“召回拼入 systemPrompt”方案。

## 2026-09-24 / 2026-09-20 / 2026-09-17 / 2026-09-16 / 2026-09-13（早期奠基记录）

- **2026-09-24**：隔离 Pi `--print` 双会话冒烟测试通过（临时 agent 目录与一次性用户 ID，摘要位于 `tmp/memory-print-live-20260924-summary.json`）。
- **2026-09-20（Jev 前置门控）**：新增 `lib/jev-recall-gate.ts`（支持 `off`/`shadow`/`active` 与 `typesafe`/`vercel-gateway` 双 provider），仅门控自动 mem0 召回，缺 key/超时/非 2xx/解析失败一律 fail-open。
- **2026-09-17（单进程双 Lane、自动沉淀与 fastembed 引擎）**：
  - `mem0-cli.py search` 新增 `--also`，单次调用完成 Lane A + Lane B（避免嵌入式 Qdrant 并发冲突，耗时从 24.2s 压至 12.2s）；
  - 新增 `extensions/mem0-autosediment.ts` 经 LLM 事实筛选后沉淀，默认不记；
  - Embedder 由 `huggingface`/torch（冷启动 10.5s、search 13.2s）切换为 `fastembed`/ONNX（冷启动 0.9s、search 3.0–3.4s），缓存路径固定到 `.runtime/fastembed-cache`，首次下载需 `HF_ENDPOINT=https://hf-mirror.com` + `HF_HUB_DISABLE_XET=1`。
- **2026-09-16**：恢复 `before_agent_start` 双 Lane 自动召回并保持 Windows 异步 `execFile`、预算约束与降级可见性（后于 2026-11-10 默认切为 `cue` 模式）。
- **2026-09-13（会话搜索升级）**：`pi-search.py` 增加 mtime/size 增量跳过、trigram FTS5 中文表、BM25 交错合并与 `/pi-search-summary` 模型摘要（升级前备份 `session-search/index-before-upgrade-20260913-102612.db`）。
