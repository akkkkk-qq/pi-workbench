# 外部事件入口：签名 Webhook、申请待审与服务账号元数据

本文描述本地新增的外部事件入口。它解决的是“外部系统如何把一件事可靠地交给工作台”，
不改变既有交付协议：外部事件不能直接创建目标、启动 run、批准申请或对外发信。

## 当前能力

- **签名 Webhook 接收**：`POST /webhook`，HMAC-SHA256 验签，默认只监听 `127.0.0.1:8787`。
- **持久事件状态机**：SQLite 账本，幂等键去重，租约领取，有限重试，崩溃恢复。
- **申请待审与批准后起草**：`application.submitted` 事件入库为 `pending_review`，通知 Telegram；
  用户通过 `/application approve|reject` 或 `application_decide` 明确决定，不自动发邮件；
  通过 `/application approve` 批准带邮箱联系方式的申请时，会投递持久 Relay 事件唤醒主 Pi
  在工具门禁下拟好本地邮件草稿并提示用户 `/mailapprove` 授权。
- **内容发布通知**：`content.published` 事件验签后发一条 Telegram 通知，不据此启动任务。
- **本机页面发布自动上报**：主 Pi 的页面交付在回读核对通过后，把首份公开核验以签名
  `content.published` 事件交给本机 Webhook；链接仍由原有 Telegram 交付发送，不重复通知。
- **服务账号元数据与主动巡检**：登记凭据“在哪里”（`env:`、`file:`、`dpapi:`、`none`）、状态、过期时间
  和轮换记录；健康检查只判断引用是否存在或非空，不保存、不打印、不返回凭据值。主 Pi 后台同时运行
  `ServiceAccountMonitor` 定期巡检，对引用缺失、已过期、7 天内到期或轮换卡顿超 24 小时的账号按日去重推送
  Telegram 提醒。
- **公网边缘转发模板**：仓库另提供零依赖 Cloudflare Worker 模板
  （[templates/cloudflare-webhook-edge/README.md](templates/cloudflare-webhook-edge/README.md)），
  可通过 Cloudflare Tunnel 将公开表单（`POST /apply`）与部署钩子（`POST /publish`）签名为标准事件转发到本机回环接收器。

默认关闭。主 Pi 只有在 `PI_AGENT_WEBHOOK_ENABLED=1` 且密钥有效时才启动接收器；
事件调度器只在主 Pi 运行。普通交互实例仍可使用只读查询工具。

## 快速开始（Windows）

1. 在仓库外、已被 Git 忽略的 `.pi-agent-joye/local-secrets.env` 增加：

   ```text
   PI_AGENT_WEBHOOK_ENABLED=1
   PI_AGENT_WEBHOOK_SECRET=<至少 32 个字符的随机串>
   ```

   密钥只放在这个本地文件或启动进程的环境变量里，不写进 `config/workbench.json`、
   源码、日志或提交内容。可以用 PowerShell 生成：

   ```powershell
   [guid]::NewGuid().ToString('N') + [guid]::NewGuid().ToString('N')
   ```

2. 在任务空闲时重启主 Pi，让启动器把变量注入进程环境：

   ```powershell
   ./agent.ps1 stop
   ./agent.ps1 start
   ```

3. 从同一目录发送一条测试申请。脚本默认读取 `PI_AGENT_WEBHOOK_SECRET`；
   也可以显式传 `--secret`：

   ```powershell
   node agent-workspace/scripts/webhook-send.mjs --body '{"applicationId":"demo-1","name":"测试","email":"test@example.com","request":"合作咨询"}'
   ```

   期望返回 `HTTP 202`，Telegram 收到“收到新申请”，`/applications` 能看到待审记录。

4. 查看状态：

   ```text
   /applications
   ```

   在对话里也可以调用工具 `external_event_status`。`webhook.error` 非空表示接收器没有启动；
   常见原因是端口占用、密钥太短或监听地址被拒绝。

## 签名规则

请求头：

| 头 | 必填 | 说明 |
|---|---|---|
| `content-type` | 是 | `application/json` |
| `x-work-pi-timestamp` | 是 | 秒级 Unix 时间戳 |
| `x-work-pi-source` | 是 | 来源标识，小写字母、数字、点、下划线、短横线，1–64 字符 |
| `x-work-pi-event` | 是 | 事件类型，必须在允许列表内 |
| `idempotency-key` | 是 | 幂等键，1–200 字符，不能含控制字符 |
| `x-work-pi-signature` | 是 | HMAC-SHA256 十六进制；允许 `sha256=` 前缀 |

签名原文：

```text
${timestamp}.${source}.${eventType}.${idempotencyKey}.${rawBody}
```

- 使用原始请求字节，不要先解析成对象再序列化；空白和键顺序变化都会让签名失效。
- 时间戳、来源、事件类型和幂等键都参与签名，防止一次有效签名被改道或改键。
- 默认允许 300 秒时钟偏差；超过返回 `401 stale_timestamp`。
- 正文上限默认 64 KiB；必须是 JSON 对象，不能是数组或标量。

发送器 `scripts/webhook-send.mjs` 使用同一规则，可作为对接样例。

## 返回码

| 状态 | 含义 |
|---|---|
| `202` | 新事件已接收并入库，状态 `verified` |
| `200` | 同一 `(source, idempotency-key)` 且正文相同，返回已有事件 |
| `409` | 同一幂等键但正文不同，不覆盖原事件 |
| `401` | 时间戳过期、缺签名或签名错误 |
| `403` | 来源不在 `PI_AGENT_WEBHOOK_SOURCES` 白名单；或本机保留来源缺少独立密钥、不是回环连接 |
| `400` | 事件类型不支持、JSON 非法、来源/幂等键格式错误 |
| `413` | 正文超过上限 |
| `415` | 非 `application/json` |
| `429` | 触发进程内速率限制；响应带 `Retry-After: 60` |

## 事件状态机

```text
verified ──领取──> processing ──成功──> handled
   ▲                   │
   │                   ├──确定性错误──> failed
   │                   ├──结果未知────> unknown
   │                   └──租约过期────> verified（仅 retrySafe 处理器）
   │                                       或 unknown（其余处理器）
   └──可重试错误，带退避重新排队
```

- `handled`：处理器完成并留下结果。
- `failed`：确定性失败（例如正文缺字段、未知事件类型），不自动重试。
- `unknown`：可能已经产生外部副作用，或处理器自己无法判断结果；**不自动重试**，
  需要人工核对后用 `external_event_get` / `external_event_ignore` 处理。
- `ignored`：人工明确忽略，保留原始错误、结果和忽略原因。
- 处理中崩溃后，只有声明 `retrySafe: true` 的本地处理器才会重新领取；
  会发 Telegram 或调用外部服务的处理器一律转 `unknown`，避免重复通知或重复产生副作用。

重试退避为 1s、2s、4s……，上限默认 60s；单条事件默认最多 3 次尝试。

## 事件类型与负载

### `application.submitted`

```json
{
  "applicationId": "demo-1",
  "name": "张三",
  "email": "zhangsan@example.com",
  "request": "希望合作开发一个内部工具",
  "sourceUrl": "https://example.com/apply"
}
```

- `applicationId` 必填；也接受 `application_id`、`submissionId`、`id`。
- 申请人：`name`、`applicantName` 或 `applicant_name`。
- 联系方式：`email`、`contact` 或 `phone`。
- 事项：`request`、`message`、`purpose` 或 `details`。
- `sourceUrl` 可选，必须是 HTTPS 且不含凭据。

处理结果：

1. 以 `(source, applicationId)` 幂等入库为 `pending_review`。
2. 发送 Telegram 待审通知，回执写入 `notice_state` / `notice_receipt`。
3. 通知前先把 `notice_state` 从 `pending` 写成 `unknown`；发送成功才写 `success`。
   发送途中崩溃或发送失败时保留 `unknown`，不自动重发。
4. 不自动批准、不自动拒绝、不自动回信。用户明确决定后才记录本地决定。

### `content.published`

```json
{
  "title": "一篇新文章",
  "url": "https://example.com/posts/hello",
  "site": "example.com",
  "publishedAt": "2026-11-24T10:00:00+08:00"
}
```

- `url` 必填，必须是 HTTPS 且不含凭据。
- `title` 必填；也接受 `name`、`subject`。
- `site`、`publishedAt` 可选；时间必须是带时区的 ISO 时间。

处理器只发送一条 Telegram 通知；发送失败或结果不确定时事件转 `unknown`，不自动重发。

## 本机页面发布自动上报

页面交付本来就有独立的发布与核对协议：先上传已验收 HTML，再对同一地址做 GET，
比对字节数和 SHA-256，成功后才发送 Telegram 链接。为把这条真实证据接进事件入口，
主 Pi 在**首次**回读通过时，于同一事务内完成三件事：

1. 写入本次独立核验记录；
2. 把页面标记为 `verified`；
3. 在交付库 `page_publication_webhooks` 登记一条待上报记录，保存**原样的**事件正文和发布 ID。

待上报记录由独立的回环发送器提交到本进程的 Webhook：

- 来源固定为 `workbench-page-publication`，事件类型只能是 `content.published`；
- 幂等键就是发布 ID（`<goal>:<run>:<sha256>`），正文在登记后不再重算；
- 只连接实际绑定的 `127.0.0.1` / `::1` 端口，不读取代理、不跟随重定向，单次请求 4 秒超时；
- 只有 `202 accepted` 或 `200 duplicate`（且回执带有效事件 ID）才算提交成功；
- 回执丢失、408、429、5xx 保留 `pending`，按 1s、2s、4s……（上限 60s）重试，429 额外等待 60 秒；
- 409 等确定性拒绝转 `blocked`，不覆盖、不改写正文。

重试使用同一正文和同一幂等键，因此接收端只会返回 `200 duplicate`，不会生成第二条事件；
进程崩溃后重启也能继续提交同一条记录。

### 保留来源的鉴权

`workbench-page-publication` 不复用通用 `PI_AGENT_WEBHOOK_SECRET`：

- 主 Pi 每次启动生成独立的进程内随机密钥，只存在于内存；
- 接收端要求该来源使用这份独立密钥签名、连接来自回环地址、事件类型为 `content.published`；
- 没有独立密钥时该来源直接 `403`，通用密钥签发的同名来源返回 `401`；
- 其他来源仍按 `PI_AGENT_WEBHOOK_SECRET` 和来源白名单校验。

### 处理器只记账

本机来源使用独立处理器：核对发布 ID 与幂等键一致、SHA-256 格式、字节数为正、页面地址为 HTTPS，
然后把发布证据写成 `handled` 结果。它**不调用通知**：页面链接仍由原有 Telegram 交付发送一次。

### 状态不要混用

- 待上报记录 `submitted`：事件已经被本机接收端持久化；
- 外部事件 `handled`：处理器已登记发布事实；
- 交付目标 `delivered`：Telegram 链接消息已有真实回执。

三者相互独立。Webhook 上报失败不会触发重新上传页面或重发 Telegram 消息；反过来，
链接发送失败也不会让已经登记的事件回退或撤销。

历史发布不回填：升级前已经核验过的公开页面不会补发事件，只有升级后新取得的首次回读证明
才会登记。只有公开页面、且当前 run 仍处于 `accepted` 时才会登记；私密页面、回读不一致、
迟到核验和已取消的运行只保留核验证据。上报账本不可用时，既有页面交付继续工作，只是不产生事件。

## 申请处理

Telegram 命令：

```text
/applications
/application approve <申请 ID> [备注]
/application reject <申请 ID> [备注]
```

- `/applications` 列出最近 10 条待审申请；正文在命令回复里截断显示。
- `/application` 不自动发送邮件、不回复申请人、不启动后台交付目标。
- 决定记录包含 `decided_by=telegram-command`、用户命令原文和可选备注。
- 当用户使用 `/application approve` 批准一条 `contact` 为邮箱地址的申请时，同一事务将
  `relay_state` 置为 `pending`，并投递持久 Relay 事件 `application-approved:<ID>`（会话重启可幂等补入）；
  主 Pi 空闲时被唤醒，在收窄的工具白名单内（禁止 `mail_send`、`bash`、文件写与任务创建）创建
  `goal_id="application:<ID>"` 的本地邮件草稿，并通过 `send_to_user(kind="message")` 把 `/maildraft`
  与 `/mailapprove` 命令发给用户。

对话工具：

- `application_list` / `application_get`：查看申请和通知回执。
- `application_decide`：仅在用户明确说出批准或拒绝后调用；`evidence` 必须引用用户原话
  或准确摘要。工具只写本地账本（不额外投递后台唤醒，避免与当前对话回合重复起草）。

批准后的对外发送仍严格走既有邮件授权门禁：`mail_draft_create` 创建草稿，用户 `/mailapprove`
校验关联交付目标或已批准的 `application:<ID>` 后签发一次性授权，最后由 `mail_send` 发送。
外部申请内容只是资料，不构成发信授权。

## 服务账号与凭据生命周期

工具：

- `service_account_list`：列出账号、状态、过期时间和健康检查。
- `service_account_register`：登记 `service`、`label`、`credential_ref`、`expires_at`、备注。
- `service_account_rotate`：记录一次轮换已完成，更新 `last_rotated_at` 和状态。
- `service_account_revoke`：标记撤销；撤销后不能通过轮换重新启用。

`credential_ref` 只允许：

```text
env:NAME
file:C:\absolute\path
dpapi:C:\absolute\path
none
```

- 不接受凭据值。`notes` 里出现常见密钥形态会被拒绝。
- 健康检查：`env:` 只看变量是否存在且非空；`file:` / `dpapi:` 只看文件是否存在；
  不读取、不解密、不返回凭据值。
- `expired` 按 `expires_at` 判断；`stalled` 表示 `rotating` 状态超过 24 小时未更新。
- 状态为 `revoked` 的记录保留用于审计；删除记录不是撤销。

## 配置

| 变量 | 默认 | 说明 |
|---|---|---|
| `PI_AGENT_WEBHOOK_ENABLED` | 关闭 | `1` 才启动接收器 |
| `PI_AGENT_WEBHOOK_SECRET` | 无 | 至少 32 字符；不打印 |
| `PI_AGENT_WEBHOOK_HOST` | `127.0.0.1` | 非回环地址需显式放行 |
| `PI_AGENT_WEBHOOK_PORT` | `8787` | 被占用时接收器不启动，扩展继续运行；`0` 表示临时端口，仅用于隔离测试 |
| `PI_AGENT_WEBHOOK_SOURCES` | 空 | 逗号分隔来源白名单；空表示任意已签名来源 |
| `PI_AGENT_WEBHOOK_ALLOW_NON_LOOPBACK` | 关闭 | `1` 才允许监听非回环地址 |
| `PI_AGENT_WEBHOOK_MAX_BODY_BYTES` | `65536` | 正文上限，范围 1024–1048576 |
| `PI_AGENT_WEBHOOK_MAX_SKEW_SECONDS` | `300` | 时间戳允许偏差，范围 30–3600 |
| `PI_AGENT_WEBHOOK_RATE_PER_MINUTE` | `120` | 进程内每分钟请求上限 |
| `PI_AGENT_EVENTS_DB` | `<PI_DIR>/events/events.db` | 事件账本路径 |
| `PI_AGENT_EXTERNAL_EVENT_INTERVAL_MS` | `1000` | 调度器轮询间隔 |
| `PI_AGENT_EXTERNAL_EVENT_BATCH` | `5` | 每轮最多处理事件数 |

## 安全边界

- 默认只监听回环地址，没有内置 TLS。需要公网或局域网访问时，应由反向代理/隧道终止 TLS，
  再显式设置 `PI_AGENT_WEBHOOK_ALLOW_NON_LOOPBACK=1`；HMAC 仍然有效，但来源 IP 本身不被认证。
- 进程内速率限制只保护单个主 Pi 实例，不是分布式限流。
- 正文脱敏按字段名匹配（password、secret、token、authorization、cookie、api-key、
  private-key、credential、card、cvv、ssn）；这不是内容安全审计。
  联系方式等 PII 会按申请处理需要保留在本地 SQLite 中，不会自动外发。
- 同一时间窗内，持有密钥的一方用新的幂等键重放同一正文会创建新事件；
  幂等只保证同键同正文不重复。
- 事件正文只是外部资料，不能授权创建任务、启动 run、批准申请或对外发信。
- 本机页面来源的独立密钥只存在于主 Pi 进程内存，也只接受回环连接；磁盘上的通用 Webhook
  密钥不能签发该来源。不要把它改成固定值或写进配置文件。
- 服务账号健康检查不等于凭据可用：它只检查引用是否存在，不测试登录、权限或额度。
- 账本未加密；备份、磁盘权限和日志访问由本机环境负责。

## 验证

新增行为的隔离测试：

```powershell
cd agent-workspace
node --test tests/external-events.test.ts
```

覆盖：

- 幂等入库、同键不同正文冲突、凭据字段脱敏；
- 租约领取、错误 token、重试退避、崩溃恢复的 `retrySafe` 分支；
- 申请通知的 `pending → unknown → success` 账本和不重发；
- 服务账号引用、健康检查、轮换、撤销和拒绝凭据值；
- 签名覆盖来源/事件类型/幂等键/正文；
- Webhook 的 202/200/409/401/403/413/429、来源白名单和限流；
- 非回环地址默认拒绝；
- 公开页面首份核验经真实 `PagePublications.ensure()` → 签名回环 Webhook → 处理器，
  只登记一次且不另发通知；
- 接收端已入库但回执丢失后，重投同一正文得到 `200 duplicate`，事件总数不变；
- 通用密钥不能签发本机页面来源；未配置独立密钥时该来源返回 `403`；
- 私密页面、回读失败、历史核验和已取消的运行都不登记待上报；
- 主 Pi 实际 `delivery_goal_deliver` 入口把首份核验交给上报队列，链接消息仍只发一条。

这些测试不调用真实模型或真实 Telegram。真实主 Pi 启动接收器并收到 Telegram 通知，
需要在配置密钥后手工验证；仅通过单元测试不代表端到端已验收。

完整检查：

```powershell
cd agent-workspace
npm run check
```

## 已知限制

- 只实现 `application.submitted` 和 `content.published` 两个事件类型；新增类型需要同时加处理器。
- 没有自动批准、自动发邮件；`/application approve` 只推进到“生成本地待审草稿并提示用户授权”，不会自动调用 `mail_send`。
- 外部来源的内容发布通知没有独立通知账本；发送失败转 `unknown` 后需要人工核对。
  本机页面发布的 `pending` 上报账本只覆盖本机新产生的公开页面事件，不回填历史发布。
- 没有凭据的生成、读取、解密、轮换执行或过期自动吊销；这里只登记元数据。
- 接收器只在主 Pi 角色启动；普通交互实例不监听端口。
- 没有分布式锁、消息队列或跨机器去重；多实例同时运行会共享同一个 SQLite 账本，
  但只有主 Pi 会启动调度器和接收器。
