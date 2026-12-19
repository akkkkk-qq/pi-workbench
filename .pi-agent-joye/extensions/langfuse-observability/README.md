# langfuse-observability

把 Pi 的每次问答上报到 Langfuse，用于查看请求时间线、各步骤耗时与 Token 用量。

本地新增扩展（不是上游 Joye 的已提供实现）。记录用户提问、最终回答、模型信息与错误；正文先脱敏再截断，每项最多 8000 字符，错误最多 1000 字符。

## 记录什么

一次用户请求对应一条 Trace：

```
Pi agent request                agent    Pi 输入到 settled 处理器完成（含 flush）
├─ Input preparation            span     输入到 agent_start
│  └─ Memory recall             retriever 同进程状态报告的本轮 mem0 总耗时（可选）
├─ Turn 1                       chain    一轮 agent 执行
│  ├─ Model preparation         span     turn_start 到请求边界
│  ├─ Model response            generation 请求边界到 message_end；usage、成本
│  │  ├─ Provider response wait span     请求边界到响应头
│  │  └─ Response stream        span     响应头到 message_end
│  │     ├─ Stream before visible text  响应头到首个非空白正文
│  │     └─ Visible text output         首个非空白正文到 message_end
│  └─ Tool: read                tool     单次工具执行耗时与 isError
├─ Post-response cleanup        span     最终 message_end 到 agent_settled
└─ Telemetry flush              span     原有的一次主动上报等待
```

- Token 用量映射到 Langfuse 规范键：`input`、`output`、`cache_read_input_tokens`、
  `cache_creation_input_tokens`、`total`；成本走 `cost_details`。
- `agentRunCount` 大于 1 表示这次提问中间发生过自动重试或压缩续跑，
  但它们仍在同一条 Trace 里。
- 根节点 input.question / output.answer：`text`、`originalLength`、`truncated`。仅记录 before_agent_start 的 prompt 和最后一轮正常结束、无工具调用的助手文本；不拼接历史上下文。
- 模型节点：provider、model、responseModel、stopReason、用量、费用；错误脱敏并标记 ERROR，根节点保留最近一次错误（即使后来重试成功）。
- 根节点附带会话 ID（上下文提供时）；请求关联使用 OTEL traceId。
- 输入通过文本摘要与 `before_agent_start.prompt` 配对，只保存摘要用于关联。无法配对时从 `agent_start` 起算，`inputTimingKnown=false`，不虚构输入时间。根节点时间不等于 Telegram 收件到送达时间。
- 请求起点优先使用 `before_provider_request`，避免 `message_start` 在响应头之后触发而漏记等待。缺少提供商钩子时回退到有效的助手消息时间或 `message_start`，并记录 `requestTimingBasis`；没有响应头事件时不生成头部等待节点。
- `requestToHeadersMs` 包含传输和服务端等待，不能单独当成网络延迟。标准 `completionStartTime` / `firstStreamDeltaMs` 记录首个非空白流增量，可能是思考或工具调用；`firstTextLatencyMs` 专门记录首个非空白正文，不把思考当成用户可见首字。无对应事件时保持未知，SDK 不导出 null 元数据，界面会缺少该字段。
- `Post-response cleanup` 汇总响应后的扩展收尾；重试前的收尾标记 `intermediate=true`。它不等于某个记忆扩展的独占耗时。
- 不上报：系统提示词、注入到系统上下文的记忆、工具参数、工具返回正文、模型中间回答、思考和图片。
- 脱敏覆盖进程环境中的凭据值、常见 key/token/password 字段、Bearer/Basic、URL 用户密码及私钥块。任意自然语言中的未知秘密无法保证全部识别；用户提问或最终回答引用的记忆文本也无法识别其来源。

## 配置

密钥只从进程环境读取，不读独立 `.env`。本工作区已有被 `.gitignore` 覆盖的密钥文件，
由启动脚本注入进程环境后再启动 Pi：

1. 在 `.pi-agent-joye/local-secrets.env` 里加三行（替换为真实值）：

   ```
   LANGFUSE_SECRET_KEY=sk-lf-...
   LANGFUSE_PUBLIC_KEY=pk-lf-...
   LANGFUSE_BASE_URL=https://jp.cloud.langfuse.com
   ```

2. 重启 Pi（不是 `/reload`）：主实例走 `pi` 或 `./run-pi.ps1`，
   两者都会经 `launcher/common.ps1` 的 `Initialize-WorkbenchEnvironment` 加载该文件。

启动后应看到提示 `Langfuse tracing enabled (<base url>). Question and final answer captured (redacted, max 8000 chars).`。
缺任一环境变量时会提示 `Langfuse tracing disabled: missing environment variables: ...`，
扩展本身仍正常加载，Pi 不受影响。

`LANGFUSE_BASE_URL` 故意设为必需项：不设置时 SDK 会默认发往欧洲区，
容易造成"数据发出去了但控制台看不到"。

## 验证

离线探针不读取真实密钥、不发往云端，以本地 HTTP 服务接收真实 SDK 导出的 OTLP 数据。

```powershell
node .pi-agent-joye/extensions/langfuse-observability/probe.mjs
node .pi-agent-joye/extensions/langfuse-observability/probe-runtime.mjs
```

当前 Windows 验证环境依赖 `<WORK_PI_ROOT>` 下已有 Pi 运行时和该扩展的 node_modules；不安装额外依赖。离线探针断言正文、脱敏、截断、错误、连续请求状态重置、重试父子关系、用量、费用和各阶段计时。`probe-runtime.mjs` 启动隔离的真实 Pi RPC 进程，连接本地延迟 SSE 模型服务与 OTLP 接收器，验证真实事件顺序、首字与思考的区分、收尾及父子节点边界；不读取真实会话、不调用线上模型、不发送 Telegram 消息。可通过 `WORK_PI_ROOT` 指定既有运行时所在工作区。测试夹具保留在系统临时目录中，便于核查。

更新 index.ts 后，在 Pi 空闲时 `/reload` 生效；修改密钥文件则需要重新启动 Pi。不会补报历史请求。真实 Pi 到 Langfuse 的新字段显示仍需重载后的新请求验证。

## 实现要点（改动前请先读）

- **收尾用 `agent_settled`，不是 `agent_end`。** Pi 在 `agent_end` 之后仍可能自动重试、
  自动压缩后再跑，或继续消费排队消息；用 `agent_end` 收尾会把同一次提问拆成多条 Trace
  或提前截断。见 Pi 运行时 `docs/extensions.md` 的
  `agent_start / agent_end / agent_settled` 一节。
- **`NodeSDK` 没有 `forceFlush()`。** `@opentelemetry/sdk-node` 0.223 只暴露
  `start()` / `shutdown()`；主动推送必须调用 `LangfuseSpanProcessor.forceFlush()`，
  因此 processor 实例单独保存。不能用 `sdk.shutdown()` 替代——它会注销全局 provider，
  `/reload` 之后就再也上报不了。
- **OpenTelemetry SDK 是进程级全局资源**，用 `globalThis.__piLangfuseOtelStateV2` 防止
  `/reload` 重复 `start()`。共享结构变化时把后缀版本号 +1。
- 任何上报异常只写 `console.error`，不向 Pi 的事件流抛出。
- 正常回合仍只等待原有的一次 `forceFlush()`。为测到这次等待，根节点和 `Telemetry flush` 在等待结束后才关闭，由下一次 SDK 批量导出送出；因此控制台可能稍后才显示完整根节点。退出和切换会话时显式推送最后节点，不为测量本身增加第二次正常回合的同步上报。

## 已知边界

- `Memory recall` 只读取 `tmp/memory-status.json` 已报告的数值。要求自动召回、记忆上下文 PID 与当前进程相同，且报告的开始/结束均在本次输入准备窗口内。状态没有 mem0 请求 ID，归属仍基于时间窗口和上下文 PID；缺失、陈旧或不匹配时不生成节点。不能据此拆解 mem0 网络、排序或 BM25 内部耗时。
- 不关联 Herdr Worker 或其他独立进程，跨进程的父子关系需要传递 trace context。
- 工具参数和工具结果继续丢弃；未对 mem0 内部调用或独立 worker 增加追踪。
