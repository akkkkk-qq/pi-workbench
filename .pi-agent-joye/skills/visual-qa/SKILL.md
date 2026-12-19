---
name: visual-qa
description: "对本地开发页面、生成的手机/桌面 HTML 报告或线上已发布页面执行结构化多模态视觉验收：通过 ego-browser 采集 DOM/控制台错误与双视口截图，经当前模型原生读图核验，并调用 visual_qa_record 生成带 SHA-256 与逐项结论的正式验收证据。"
---

# 结构化多模态视觉验收（Visual QA）

把“截张图看一眼”升级为可核验、可回放、可接入交付协议的闭环验收流程。

## 1. 验收前置检查

1. 调用 `computer_use_capabilities(task_kind="visual-verify")` 确认 `ego-browser` 可用，并直接从返回的 `manifest.defaultModel` 获取默认模型标识（若需复核，只读 `.pi-agent-joye/settings.json` 的 `defaultProvider`/`defaultModel`）。
2. **凭据防泄露硬禁令**：核对模型或运行时配置时，**严禁执行 `env`、`printenv`、`Get-ChildItem Env:` 或读取 `local-secrets.env`、`auth.json`、`mcp-auth.json`**，避免将 Webhook/SMTP/API 密钥明文写入本地会话日志。
3. 提交截图给当前模型前，先读取 `agent-workspace/docs/ego-native-image-boundary.md`，确认当前模型路由为**原生读图直通**（代理不会静默调用其他视觉模型）。若无法确认原生直通，保留截图但将 `proxy_verified_native=false`、`native_vision_verified=false`，不得标为通过。

## 2. 浏览器采集（双视口 + 运行探针）

通过 `ego-browser` 在已登记的 TaskSpace 中打开目标页面（本地服务、HTML 文件或线上 HTTPS URL），至少覆盖两个视口（按任务需要增减）：
- **桌面视口**：`1280 × 800`
- **手机视口**：`375 × 812`（报告类交付必检）

在每个视口下同时采集：
1. `consoleErrors`（console.error 数量）与 `pageErrors`（未捕获异常数量）；
2. `horizontalOverflow`（`document.documentElement.scrollWidth > window.innerWidth + 1`）；
3. 清晰截图，保存到按日期组织的任务产物目录（窗口最小化导致截图失败时，先恢复窗口再重试，**不重放任何网页写操作**）。

## 3. 原生多模态读图核验

由当前模型直接读取每一张本地截图，逐项核查：
- 页面核心内容是否完整加载（无白屏、无骨架屏卡死、无明显报错横幅）；
- 排版与裁切是否正常（宽表与代码块在自身容器内滚动，无整页横向溢出或文字重叠）；
- 是否包含不应交付的敏感信息（密码、密钥、个人隐私、内部调试堆栈）。

## 4. 落盘结构化证据与有限重试

调用 `visual_qa_record` 提交全部视口截图路径、运行探针与读图观察：
- 工具会自动校验真实图像文件头（PNG/JPEG/WebP）、文件大小与 SHA-256；
- 只要存在控制台报错、横向溢出、未检查敏感信息或未原生读图，结论自动判为 `failed` 或 `unverified`；
- 发现页面或截图问题后，修复并重测，**最多重试 3 次**（`attempt` 1..3）；超过上限保留现场与证据交人工决定；
- 验收 `passed` 后，可将返回的 `markdownPath` 直接作为 `goal_review_submit(evidence=...)` 的正式验收证据，或继续调用 `publish-artifact` 发布页面。
