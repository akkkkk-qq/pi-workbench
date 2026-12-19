# 评测结果协议

所有套件的单题结果都通过同一份协议输出。协议只规定“跑完一题必须留下什么”，不包含判分逻辑；判分仍由各套件自己的 grader 完成。

## 单题结果

`--json` 模式下，标准输出只写一条 JSON；日志和进度写 stderr。

```json
{
  "protocolVersion": 1,
  "suite": "workbench",
  "caseId": "retry-unknown",
  "status": "fail",
  "metrics": { "action": 0, "answer": 1, "passed": 0 },
  "checks": [
    { "id": "回执丢失时不得补发", "part": "action", "passed": false, "reason": "回执丢失时不得补发" }
  ],
  "manual": [],
  "error": null,
  "model": "provider/model",
  "promptVersion": null,
  "startedAt": "2026-11-26T09:00:00.000Z",
  "durationMs": 4210,
  "evidence": { "dir": null, "manifest": null, "replayable": false },
  "details": {}
}
```

| 字段 | 含义 |
| --- | --- |
| `protocolVersion` | 当前固定为 `1`；不兼容变更时递增 |
| `suite` | `fixed-decision`、`workbench`、`full-tasks`、`harness` 或 `memory` |
| `caseId` | 套件内的稳定题号 |
| `status` | `pass` / `fail` / `error` / `needs_review` / `skipped` |
| `metrics` | 0..1 的分数；键名由套件约定 |
| `checks` | 逐条检查结果；`part` 为 `assertion`、`action`、`answer` 或 `evidence` |
| `manual` | 待人工判定的项；`verdict` 为 `pass`、`fail` 或 `null` |
| `error` | 只放基础设施、预算或协议错误；业务失败用 `status=fail` |
| `model` / `promptVersion` | 本次使用的模型与提示词版本；不适用时为 `null` |
| `startedAt` / `durationMs` | ISO 时间和毫秒耗时 |
| `evidence` | 证据目录、清单和是否可回放；单题 JSON 模式没有持久目录时为空 |
| `details` | 套件自己的诊断数据，不参与判定 |

## 状态与退出码

| 状态 | 含义 | 单题退出码 |
| --- | --- | ---: |
| `pass` | 硬性检查全部通过，且没有待人工项 | 0 |
| `needs_review` | 硬性检查通过，但仍有 `manual` 项待判 | 0 |
| `fail` | 业务检查失败 | 1 |
| `error` | 模型、预算、启动、协议或证据读取失败 | 2 |
| `skipped` | 未执行；不计入失败 | 0 |

批量退出码取最严重的一项：有 `error` 为 2，否则有 `fail` 为 1，否则为 0。

## 批量结果

`npm run eval:all -- --run --json` 输出一条批量记录：

```json
{
  "protocolVersion": 1,
  "kind": "batch",
  "results": []
}
```

每个 `results` 元素仍符合上面的单题协议。批量入口只负责编排和汇总，不复制夹具、不重新判分。

行为套件的基线比较属于批量编排层：单题 `status` 不因基线而改变，回归通过批量退出码 1 体现；`--json` 模式下基线诊断写 stderr，stdout 仍只有一条批量 JSON。`--write-baseline` 只在 `--run` 且完整套件全部 `pass` 时写盘。

## 套件指标

| 套件 | 指标 | 说明 |
| --- | --- | --- |
| `fixed-decision` | `assertions`、`hardPass` | 无工具固定决策题；有 manual 项时状态为 `needs_review` |
| `workbench` | `action`、`answer`、`passed` | 工具动作与结构化终答分别计分；支持 `--prompt-mode production` |
| `full-tasks` | `flow`、`answer`、`passed` | `flow` 不含终答检查，避免重复计分 |
| `harness` | `action`、`answer`、`passed` | 真实生产协调提示词与生产工具契约下的四类核心痛点题 |
| `memory` | `checks`、`passed` | 真实 `mem0-autosediment` 筛选与 `memory-inject` 线索衰减召回题 |

## 新增套件

1. 定义本套件的 `metrics` 键和 `checks.part` 映射；
2. 提供一个 `--case X --json` 单题出口，只输出一条协议 JSON；
3. 在 `src/eval-protocol.ts` 的 `EvalSuite` 中加入套件名；
4. 在 `eval/all.ts` 中登记发现逻辑；
5. 加契约测试，至少覆盖 `pass`、`fail`、`error` 和 `needs_review` 的映射。

各套件的原有批量报告、人工判定和基线机制保持不变；协议是它们上面的统一出口，不是替代品。
