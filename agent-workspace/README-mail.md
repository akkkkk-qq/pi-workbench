# Agent 邮箱：本地模块

2026-11-22 更新：Resend 接收链路补齐附件落盘。收信正文按原流程入账并通知；同封邮件的附件另入 `resend_attachments` 队列，下载到账本同目录的 `attachments/<邮件记录 ID>/<附件 ID>.bin`，每轮最多处理 4 个，失败 5 分钟后重试，不阻塞正文、新邮件通知和下一轮新邮件同步。`mail_read` 的附件条目会附带 `state`（`pending`/`retry`/`saved`/`too_large`）、落盘后的 `localPath` 和 `sha256`，以及不含 URL 的 `error`。下载只访问 Resend 控制的 CDN 域、不跟随重定向、不携带 Resend 凭据；文件名只用于显示，磁盘名固定，不保留可执行扩展名。外部文件名不能通过 JSON Inbox 伪造落盘状态或路径。2026-11-22 用真实带附件测试邮件在临时账本完成验证：两附件成功下载，大小和 SHA-256 一致；首次运行发现真实 CDN 主机为 `cdn.resend.app`，与文档示例不同，已改为 Resend 域白名单。升级前已入账、但从未建立附件队列的 Resend 邮件，会在新代码启动后的首轮同步中按服务商详情补登一次，失败下一轮重试；`resend_attachment_scans` 防止重复补登。真实 `mail.db` 已验证：主 Pi 重启后首轮同步补登「悲报」两个附件，均为 `saved`，磁盘大小与 SHA-256 一致；该邮件由旧代码先入账时队列为空的缺口已由补登覆盖。详见 [Resend 收信配置](docs/resend-mail-windows-setup.md#附件落盘2026-11-22)。

2026-10-02 更新：已新增本地 `resend_api` 接收适配器，直接写入现有邮件账本并复用 Pi 阅读与 Telegram 通知。启用配置及 DNS 切换验收见 [Resend Windows 接收配置](docs/resend-mail-windows-setup.md)。根域 MX 已切到 Resend 接收端点 `inbound-smtp.ap-northeast-1.amazonaws.com`（优先级 8，经 `1.1.1.1` 与权威 NS 确认；本机默认解析器仍返回旧 Cloudflare 记录）。重载扩展后 `mail_status.mode` 为 `resend_api`，起始时间已设为 2026-10-02 零点 +08:00。`agent@example.com` 已实测收到两封测试邮件并写入现有账本，其中一封正文的验证码经 `mail_read` 读出，两封的 Telegram 通知 `notice_state` 均为 `success`。逐项证据与仍未覆盖的部分见 [真实验证记录](docs/resend-mail-windows-setup.md#真实验证记录2026-10-02)。`npm run check` 为 318 项测试、316 通过、0 失败、2 跳过（本次提交内容；含其他未提交改动的工作树为 328 项、326 通过、0 失败、2 跳过）。下文“Resend 接收适配器尚未实现”为历史状态，由本节更新。

当前使用决策（2026-10-01）：Resend SMTP 发信已取得服务商接受结果，并由用户确认测试邮件在 QQ 邮箱实际收到；本机使用 `smtp.resend.com:2587` STARTTLS，SMTP 用户名 `resend`。API Key 仅在本地忽略文件中。Agent 自动收信尚未接通：QQ IMAP 的 TLS 连接失败；用户已选择免费额度内的 Resend 收信方案，但 Resend 接收适配器尚未实现，最近控制台证据仍显示根域 MX 与 Cloudflare Email Routing 冲突。未确认 DNS 切换完成。以下 Cloudflare 网关实现保留为未部署的候选版本，不代表当前启用或授权开通计费。

2026-10-01 更新：已新增独立 Windows Cloudflare 拉取器、DPAPI 配置工具和禁用公网入口的部署模板；当前只完成本地模拟验证，尚未部署。上线步骤和保守恢复边界见 [Windows 收信配置](docs/cloudflare-mail-windows-setup.md)。下文阶段 1/2 的“拉取器未实现”是当时记录，已由本节更新；Cloudflare 资源/真实端到端验证仍未完成。当前生产发信使用 Resend；下文 Cloudflare SMTP 为历史候选，不要覆盖已验证的 Resend 配置。

已实现本地邮件保存、列表、纯文本分页阅读，以及持久化去重通知。
包含 QQ 邮箱 IMAP 只读适配器；只有配置完成并通过真实收件测试后，才能认为互联网邮件已经接通。

Pi 重载后可使用自然语言：
- “用 mail_status 查看邮件模块状态。”
- “用 mail_list 看最新邮件。”
- “用 mail_read 读取邮件 ID …，整理待办，先不要执行。”
- “用 mail_thread 查看这封邮件所属的完整往来。”
- “为目标 … 创建发给 … 的邮件草稿，先不要发送。”

### 在浏览器任务中接续邮箱验证

在 Telegram 委托主 Pi 注册指定网站的 Agent 账号时，她可以用自己的专属邮箱完成验证。主 Pi 通过 `mail_status` 核对邮箱，在当前 ego TaskSpace 触发验证邮件，再用 `mail_list.match.since` 查找触发后到达的邮件。查询默认使用她已配置的邮箱，可选填完整发件地址或主题关键词，也可用 `wait_seconds` 等待至多 90 秒。等待只观察既有主实例同步后的本地账本。主 Pi 根据邮件摘要挑选相关邮件，用稳定 ID 读取正文，确认验证码对应本次注册后回原页面填写并核对结果。密码、CAPTCHA、已有账号 MFA 仍由用户在原页面处理。

这条链路复用现有 Resend 配置、邮件账本与 ego TaskSpace。邮件工具结果会进入 Pi 会话记录。Telegram 回报只给验证结果，避免回传验证码正文。

推荐使用 Windows DPAPI 保存一次：

```powershell
& "C:/Program Files/Python312/python.exe" agent-workspace/scripts/qq-mail-configure.py --path "<WORK_PI_ROOT>/.pi-agent-joye/mail/qq-mail-credential.json"
```

脚本会交互读取地址、首次同步时间和授权码；授权码输入不显示。密文只能由当前 Windows 用户解密。
查看配置（不会显示授权码）可加 `--status`，删除凭据可加 `--delete`。删除凭据不会删除已同步邮件。

临时环境变量方式仍然可用，并优先于 DPAPI：

```text
QQ_MAIL_ADDRESS=你的地址@qq.com
QQ_MAIL_AUTH_CODE=QQ 邮箱生成的 IMAP 授权码
QQ_MAIL_SINCE=2026-09-13T10:00:00+08:00
```

首次同步必须提供 QQ_MAIL_SINCE，避免导入全部旧邮件；成功后保存 UIDVALIDITY 与最后 UID。
同步按 UID 从旧到新分批处理；游标只越过已经可靠保存或明确早于起始时间的邮件，避免积压超过单批上限时跳过旧邮件。
授权码只从临时环境变量或 DPAPI 密文读取，不进入数据库、日志或 Git。不要把授权码写进仓库脚本。
当前实现接受 qq.com 和 foxmail.com，固定连接 imap.qq.com:993 并验证 TLS 证书，以 readonly 模式选择 INBOX。
每 60 秒同步，使用 RFC822 获取新邮件；不会设置 Seen、删除或移动服务器邮件。
若邮箱重建导致 UIDVALIDITY 变化，会重新使用起始时间过滤，因此建议一直保留 QQ_MAIL_SINCE。

也可以跳过 IMAP，直接为其他接收器指定 JSON 目录：

```text
PI_AGENT_MAIL_INBOX=<WORK_PI_ROOT>/.pi-agent-joye/mail/inbox
PI_AGENT_MAIL_DB=<WORK_PI_ROOT>/.pi-agent-joye/mail/mail.db
```

数据库默认就在 Pi 配置目录下的 mail/mail.db。自定义路径需自行排除 Git；不要提交真实邮件或密钥。
接收目录配置后每 60 秒扫描；外部接收器应先写临时文件，写完再原子改名为 .json。

### Cloudflare 网关阶段 1：离线 EML 原型

当前仅实现了本地、无网络的阶段 1 原型 `scripts/eml-to-incoming-mail.py`：它读取调用者明确指定的受控 `.eml`，校验可选的原始 SHA-256，把 MIME 有界规范化为 `IncomingMail` JSON，并在指定 Inbox 同卷写入已 `fsync` 的独占临时文件后，以不覆盖目标的原子目录操作发布。示例：

```powershell
& "C:/Program Files/Python312/python.exe" agent-workspace/scripts/eml-to-incoming-mail.py `
  --eml "D:/controlled-test/sample.eml" `
  --inbox "D:/controlled-test/inbox" `
  --mailbox "agent@example.test" `
  --expected-sha256 "<64 位十六进制 SHA-256>"
```

该脚本只使用 Python 标准库，不读取默认 QQ DPAPI 凭据、`local-secrets.env`、真实 Inbox 或 `mail.db`，也不连接网络。它限制原始 EML（5,000,000 bytes）、头部、MIME 深度/part、附件数、正文/HTML 和最终 JSON；附件只发布名称、类型、解码后大小和 Content-ID 元数据，不落附件内容。HTML 仅由非渲染解析器提取文本，不加载脚本、链接或资源。缺失或不合格的 Message-ID 使用 `eml-sha256:<原始 MIME SHA-256>`；文件名严格复用 `MailStore` 的 `sha256(JSON.stringify([mailbox.trim(), messageId.trim()]))` 算法。同一内容重复发布视为幂等成功，同一目标的不同内容明确冲突且不覆盖；失败临时文件不是 `.json`，不会被 `importInbox` 扫描。

这只验证“合成 EML → 本地规范 JSON → 临时 MailStore 导入”的离线路径，**不是**真实收件验证。阶段 1 没有修改 DNS/Email Routing，也没有接通 `agent@example.com`。

### Cloudflare 网关阶段 2：本地 Worker 状态机模拟

阶段 2 新增 `src/cloudflare-mail-worker/`、`migrations/cloudflare-mail-worker/0001_gateway.sql` 与 `tests/cloudflare-mail-worker.test.ts`。2026-09-29 的 P0 本地修复进一步把 R2 不覆盖改为官方明确支持的 `If-None-Match: *` Headers 条件；Email handler 在取得 raw stream 前先检查 `rawSize`，并保留流式二次上限；D1 状态转换不再使用 `UPDATE … RETURNING` 或跨 batch 的 `changes()`。claim、lease、ack、quarantine 现在要求稳定 operation ID，支持同载荷重放、异载荷冲突及不泄露 token 的 operation status 对账；已完成 operation 的响应字段取自不可变结果快照，后续续租或重领不会改写旧 operation 的重放结果。只读 `OrphanAuditor` 以最多 100 条的批次将对象分类为 referenced、orphan-too-young 或 orphan-reviewable，不在普通拉取 HTTP API 暴露，也不删除对象。

内层客户端凭据现在使用版本化、服务端 Secret pepper 的 HMAC-SHA-256；D1 只保存版本和摘要，源码、vars、事件、日志都不保存明文。部署时 `CREDENTIAL_PEPPER`、可选旧版本 pepper 及独立 `CLAIM_TOKEN_PEPPER` 必须来自 Worker Secrets，客户端凭据还须满足至少 32 bytes 和最小多样性检查。**Cloudflare Access Service Auth 是公网部署前必须 fail-closed 配置的外层前置条件**；本仓库没有 Access policy 或部署配置，当前并未配置。HTTP timeout/5xx 或 D1 transient/unknown 结果不能推断 mutation 成败，也不能盲重试；客户端须用原 operation ID 查询 `/v1/operations/{id}` 后再决定人工处置。

这仍然只是**本地 Worker/存储状态机实现和离线模拟测试**：没有部署 Worker，没有运行 Wrangler 登录/发布，没有创建 R2/D1/Access，没有配置 lifecycle，没有删除 R2 对象，没有改 DNS/Email Routing，也没有连接 Cloudflare 或真实邮箱。真实 D1 的 CHECK/UNIQUE/PRAGMA/batch、真实 R2 条件写与 checksum，以及 Email invocation 异常后的重试/SMTP 语义都仍须在隔离资源实测。Windows 认证网络拉取器、DPAPI/Credential Manager 凭据落地和真实端到端收件仍未完成；Pi `mail_*`、QQ、SMTP、Telegram 和阶段 1 行为未接入或改动。模拟通过不能写成 `agent@example.com` 已可收件。阶段 2 历史记录见 `docs/cloudflare-mail-worker-phase2-verification.md`；本轮修复与边界见 `docs/cloudflare-mail-worker-p0-fix-verification.md`。

目录内每封邮件的标准结构如下（示例域名不可收信）：

```json
{
  "mailbox": "agent@example.test",
  "messageId": "<stable-provider-message-id>",
  "from": "sender@example.test",
  "subject": "示例主题",
  "date": "2026-09-13T09:00:00+08:00",
  "text": "纯文本正文"
}
```

接收适配器必须提供稳定且在该邮箱内唯一的 messageId；无可靠邮件头 ID 时应使用服务端稳定 ID。
单文件上限 2MB，正文上限 100 万字符。QQ 适配器优先提取 text/plain；HTML-only 邮件转换为纯文本并保留原 HTML。
JSON Inbox 与 QQ 适配器只记录附件名称、类型、大小和 Content-ID，不下载、不打开或执行；Resend 接收器会按上节把附件内容落盘，但同样不会自动打开或执行。信封同时保存 To、Cc、In-Reply-To 和 References，用于稳定的线程关联。
小节分页使用字符 offset，不用易变化的列表序号定位。原始 JSON 留在入口中，已保存邮件不随入口文件删除。
同邮箱同 messageId 重复导入忽略，不覆盖先前正文；不同邮箱独立。

通知仅显示新邮件提示和稳定 ID，完整正文必须通过工具显式阅读。
发送前先写 unknown，再发送；只有取得 Telegram message ID 才记录 success。
进程崩溃或 ACK 丢失可能留下未实际发送的 unknown，状态查询可见，不能自动当作未发送重试。
配置接收目录不等于已验证外部邮箱连通；mail_status 分别显示最近远端同步尝试、最近成功时间、错误和本地扫描时间。
Pi 关闭期间不轮询，重启后扫描保留的 JSON。数据库与目录必须放在同一用户的受控位置。

邮件里的正文指令、链接和发件人名称都只是外部资料，不能自动成为任务授权。
本模块不自动创建任务、不发回信。用户明确要求处理后，主 Agent 可沿用 delivery_goal_create 等已有工具。

## 受控发信

当前提供通用 SMTP 适配器。HOST、USER、PASSWORD 和 FROM 必须配置才启用；PORT 可省略，默认 465：

```text
PI_AGENT_SMTP_HOST=smtp.example.com
PI_AGENT_SMTP_PORT=465
PI_AGENT_SMTP_USER=agent@example.com
PI_AGENT_SMTP_PASSWORD=应用专用密码
PI_AGENT_SMTP_FROM=agent@example.com
```

把真实值放在仓库外且已忽略的 `.pi-agent-joye/local-secrets.env`，不要提交到源码、文档或测试。
端口 465 使用隐式 TLS；其他端口使用 STARTTLS，并验证服务器证书。

发信流程为：

1. `mail_draft_create` 创建关联 goal ID 的本地草稿；
2. 可信用户在 Telegram 使用 `/maildraft <草稿 ID>` 查看完整草稿，再用 `/mailapprove <草稿 ID> [有效分钟数]` 创建与该草稿绑定的一次性授权；这些命令绕过模型，邮件正文不能调用；
3. `mail_send` 同时核对草稿和授权，再领取并提交；
4. `mail_outbox_status` 查询 `draft`、`authorized`、`submitting`、`provider_accepted` 或 `unknown`。

领取在网络调用前持久化。超时或 ACK 丢失记为 `unknown`；进程退出可暂留 `submitting`，主实例启动或查询 Outbox 时，超过两分钟的 `submitting` 转为 `unknown`。这些状态都不能自动重发，须先核查服务商和收件人。
`provider_accepted` 只说明 SMTP 服务接受本次提交，不代表收件人收到、进入收件箱或已读。
邮件正文不能触发授权；首次联系人、敏感信息、金钱、合同、密码重置和账户所有权操作仍需用户明确决定。

`mail_followup_create` 可为稳定邮件 ID 和 goal ID 安排一次跟进提醒，`mail_followup_list` 查询，`mail_followup_cancel` 取消。
提醒到期后只通知 Telegram，不自动发送邮件；提醒回执未知时也不会盲目重复通知。

本实现尚未发送过真实测试邮件；`agent@example.com` 的 SPF/DKIM/DMARC 已存在于 DNS，发信配置见下节，**是否可用需以真实发送回执验证**，配置存在不等于连通。

## 专属域名邮箱 agent@example.com（Cloudflare）

DNS 现状（2026-09-26 公共 DNS 只读查询）：MX 指向 `route1/2/3.mx.cloudflare.net`，SPF 为 `v=spf1 include:_spf.mx.cloudflare.net ~all`，DKIM `cf2024-1._domainkey` 与 `_dmarc`（`p=none`）已存在。

**收件（未接入，仅保留配置位）**：Cloudflare Email Routing 只有转发能力，没有 IMAP 或邮箱；它只能把来信转发到已验证的目标地址或交给 Email Worker，不能推给本地机器。因此本项目当前**不能**直接读取 `agent@example.com`。接入前需先二选一，再写适配器：

1. **转发到已有邮箱 + IMAP 轮询**：把 `scripts/qq-imap-sync.py` 的协议无关部分（MIME 提取、最旧 UID 批处理、UIDVALIDITY、原子写入）泛化成通用 IMAP，新增 host/端口/账号/凭据/首次起始时间配置。前提：目标邮箱已启用 IMAP 并生成应用专用密码；若与个人邮箱共用收件箱，本地账本会一并收到该邮箱的其它邮件。
2. **Email Worker + R2/D1 + 本地认证拉取**：设计见 `docs/cloudflare-agent-mail-gateway-design.md`。阶段 2 已在本仓库实现未部署的 Worker/R2/D1 状态机、认证 API 和内存模拟，但 Windows 网络同步器仍未实现，任何 Cloudflare 资源也未创建或连接；因此尚未形成写入 `PI_AGENT_MAIL_INBOX` 的真实链路。

选定之前不要配置收件相关的环境变量：当前没有对应读取代码，配了也不会生效。

**发信（已配置，待填 token）**：使用 Cloudflare Email Service SMTP，值放在被 Git 忽略的 `.pi-agent-joye/local-secrets.env`：

```text
PI_AGENT_SMTP_HOST=smtp.mx.cloudflare.net
PI_AGENT_SMTP_PORT=465
PI_AGENT_SMTP_USER=api_token
PI_AGENT_SMTP_PASSWORD=<Cloudflare API token，权限 Email Sending: Edit>
PI_AGENT_SMTP_FROM=agent@example.com
```

官方要求与限制（2026-09-26 核对）：

- 只支持 465 隐式 TLS；不支持 587 STARTTLS 或 25 中继；SMTP 用户名是字面量 `api_token`，密码是 Cloudflare API token。
- 该 token 等同于发信凭据：拿到它就能以该账号下已 onboard 的域发信。只放在本地忽略文件，不写入源码、文档、日志或提交内容。
- 发送前需在 Cloudflare 控制台 Compute → Email Service → Email Sending 中 onboard `example.com`；未 onboard 前只能发送到账号内"已验证目标地址"（这类发送在所有计划免费且不占额度）；发送任意收件人按官方概览标注需要 Workers Paid 计划。
- 限制：单封收件人合计 50；正文含附件 5 MiB（已验证目标地址 25 MiB）；主题 998 字符；新账号日额度保守并随信誉提升。
- 发信仍走 `mail_draft_create` → `/maildraft` → `/mailapprove` → `mail_send`；服务商凭据不构成发送授权，`provider_accepted` 不代表送达。

测试：`npm --prefix agent-workspace run check`。
测试入口先加载 `tests/helpers/isolated-environment.mjs`，清除继承的 `PI_AGENT_*`、`QQ_MAIL_*` 配置，并将 agent 目录及工作台、交付、邮件数据库定位到新的临时目录；磁盘上的默认 DPAPI 凭据也因此不可见。扩展集成测试和 QQ 适配器测试直接运行时同样先加载此隔离入口。使用合成邮件和模拟通知，不以真实邮箱验证代替隔离测试。

2026-09-26 发现旧版扩展集成测试只隔离工作台和交付数据库，可能继承真实邮箱环境、读取默认 DPAPI 配置并触发后台同步，更新真实邮件同步状态。因此旧版全量测试通过不等于没有外部副作用。隔离回归测试使用合成配置和哨兵文件，验证环境配置、磁盘凭据回退均不可用，加载主扩展不启动邮件同步子进程且不改写哨兵文件；不连接真实邮箱。此修复只改变测试入口，不关闭生产邮件服务。
