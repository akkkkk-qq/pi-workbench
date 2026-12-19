# 飞书入口（Windows 升级版）

基于本地适配的 `pi-feishu-agent`（保留 MIT 许可与原 README），在 Windows 上新增流式卡片、图片/文件收发与受管后台守护能力，飞书会话与 Telegram 主工作台相互独立。

## 核心能力

1. **流式 Markdown 交互卡片（[card.mjs](card.mjs)）**
   - 默认 `FEISHU_CARD_MODE=auto`：优先使用飞书 **CardKit 原生流式打字机卡片**（需开通 `cardkit:card:write` 权限）；若未开通权限，本进程自动降级为 **Card JSON 2.0 + PATCH 节流更新**（无需额外权限），仍支持原生 Markdown 表格、代码块、标题状态着色与工具执行折叠面板。
   - 卡片超长时按 UTF-8 字节预算与代码块围栏边界自动拆分续卡；若卡片接口异常则兜底回退到 `post` / 纯文本。
2. **图片与文件双向收发（[media.mjs](media.mjs)）**
   - **入站**：支持 `text`、`image`、`file`、`post`（图文混排）及音视频附件；下载保存到 `.pi-agent-joye/feishu-agent/inbox/`，图片同时以多模态视觉输入直接传给 Pi RPC。
   - **出站**：聊天发送 `/send <文件路径>`，或让 Agent 在回复中附带 `[FEISHU_IMAGE: <路径>]` / `[FEISHU_FILE: <路径>]`，系统会自动上传回复并拦截敏感凭据文件。
3. **Windows 后台守护（[launcher/feishu-supervisor.mjs](../../launcher/feishu-supervisor.mjs)）**
   - 隐藏运行、基于进程身份防 PID 复用误杀、通过 Node IPC 优雅停止所有 Pi RPC 子进程、崩溃后指数退避有限重试（短时间连续崩溃超限停止死循环）、5MB 自动日志轮转。

## 飞书开发者后台建议权限

- 基础必选：`im:message`、`im:message:send_as_bot`、`im:message.p2p_msg:readonly`、`im:message.group_at_msg:readonly`，事件订阅选**长连接**并订阅 `im.message.receive_v1`。
- 体验增强（强烈建议开通并重新发布版本）：
  - `cardkit:card:write`：启用 CardKit 原生打字机流式卡片（不开也能自动用 Card 2.0 PATCH 卡片）。
  - `im:resource`：用于接收/发送图片和文件附件。

## 常用命令（在仓库根目录运行）

```powershell
# 检查配置、模型、飞书 Token 与 CardKit 权限
powershell -NoProfile -ExecutionPolicy Bypass -File launcher/feishu.ps1 doctor

# 后台守护启动 / 查看状态 / 看日志 / 停止 / 重启
powershell -NoProfile -ExecutionPolicy Bypass -File launcher/feishu.ps1 daemon
powershell -NoProfile -ExecutionPolicy Bypass -File launcher/feishu.ps1 status
powershell -NoProfile -ExecutionPolicy Bypass -File launcher/feishu.ps1 logs
powershell -NoProfile -ExecutionPolicy Bypass -File launcher/feishu.ps1 stop
powershell -NoProfile -ExecutionPolicy Bypass -File launcher/feishu.ps1 restart

# 获取一次性配对码（在飞书私聊发送：/pair <配对码>）
powershell -NoProfile -ExecutionPolicy Bypass -File launcher/feishu.ps1 pairing-code

# 前台调试模式（Ctrl+C 退出）
powershell -NoProfile -ExecutionPolicy Bypass -File launcher/feishu.ps1 start
```

## 离线测试

```powershell
# 渲染 + 卡片 + 媒体 + 真实 Pi RPC 离线检查
npm --prefix vendor/pi-feishu-agent test
node --test vendor/pi-feishu-agent/test-card.mjs vendor/pi-feishu-agent/test-media.mjs vendor/pi-feishu-agent/test-windows.mjs

# Windows 后台监督器集成测试（独立临时目录）
node --test launcher/test-feishu-supervisor.mjs
```

> 说明：本入口与主工作台互相独立，飞书中的成功回复与 Team PASS 不等同于主工作台正式交付协议的 `accepted` / `delivered`。
