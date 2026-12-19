# Cloudflare 公网 Webhook 边缘转发模板

本模板将本机默认仅监听 `127.0.0.1:8787/webhook` 的签名 Webhook 状态机安全地接入公网，无需暴露家庭公网 IP 或放开非回环监听：

```text
公开表单 (POST /apply) / CI 部署钩子 (POST /publish)
   │ HTTPS
   ▼
Cloudflare Worker (worker.mjs)
   │ 校验字段 + 蜜罐/Bearer 鉴权 + 生成 work-pi HMAC-SHA256 签名
   ▼
Cloudflare Tunnel -> 本机 http://127.0.0.1:8787/webhook
   │ 验签 + 幂等去重 + SQLite 持久状态机
   ▼
Telegram 通知 / 审批 (/application approve) -> 受限白名单起草 -> /mailapprove 发信
```

## 上线步骤（由用户确认授权后执行）

1. 在本机启动一条 Cloudflare Tunnel，将 `http://127.0.0.1:8787` 映射到受控子域（例如 `https://ingress.example.com`）。
2. 复制 `wrangler.example.jsonc` 为 `wrangler.jsonc`（不要把敏感值写进文件）。
3. 写入三个 Worker Secrets：
   ```powershell
   wrangler secret put TARGET_WEBHOOK_URL      # https://ingress.example.com/webhook
   wrangler secret put WORK_PI_WEBHOOK_SECRET  # 与本机 PI_AGENT_WEBHOOK_SECRET 一致
   wrangler secret put PUBLISH_BEARER_TOKEN    # 至少 16 字符随机串，供发布钩子使用
   ```
4. 部署 Worker：`wrangler deploy`。
5. 在本机 `.pi-agent-joye/local-secrets.env` 中确认：
   - `PI_AGENT_WEBHOOK_ENABLED=1`
   - `PI_AGENT_WEBHOOK_SOURCES` 若配置了白名单，需包含 `edge-apply-form,edge-publish-hook`。

## 接口约定

- `GET /health`：只读健康探测，不返回凭据或上游地址。
- `POST /apply`：接收 `{ name, email, request, sourceUrl?, applicationId?, _hp? }`，自动生成 `application.submitted` 签名事件。
- `POST /publish`：携带 `Authorization: Bearer <PUBLISH_BEARER_TOKEN>`，接收 `{ title, url, site?, publishedAt? }`，自动生成 `content.published` 签名事件。
