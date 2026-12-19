# Resend 收信接入（本地新增）

适配器使用 Resend 接收列表和详情 API，以服务商 UUID 为稳定去重 ID，直接保存到现有 MailStore。它不需要公网 Webhook、R2 或新数据库服务。分页完整扫描后从旧到新每轮导入 10 封；失败邮件保持未入账，下轮重试。单次扫描最多 2000 封，超限明确报错，不越过积压。API 响应限制 2 MB，正文限制沿用账本。附件内容另行落盘，见下节。HTML-only 邮件显示需要在控制台审阅的提示，不渲染 HTML 或加载资源。

在本地忽略文件 `.pi-agent-joye/local-secrets.env` 配置：

```text
PI_AGENT_MAIL_SOURCE=resend
PI_AGENT_RESEND_MAILBOX=agent@example.com
PI_AGENT_RESEND_API_KEY=<具有接收读取权限的 Resend API Key>
PI_AGENT_RESEND_SINCE=2026-10-02T00:00:00+08:00
```

起始时间由用户选择；早于该时间的邮件不导入。必须包含时区。API Key 独立配置，不自动复用 SMTP 密码。选用 resend 后不运行 QQ IMAP；发信仍使用既有 SMTP 草稿与 Telegram 授权流程。

配置后在没有执行任务时重载 Pi。调用 `mail_status` 确认 mode 为 `resend_api` 且最近同步成功。HTTP 401/403 表示凭据或读取权限需要检查。同步成功且无新邮件不等于域名收件已通。

环境变量在启动入口加载：首次新增或修改上述配置后，需要退出主 Pi 并在新 PowerShell 中通过 `run-pi-joye.ps1` 启动；仅重载扩展或 Telegram `/restart` 不保证更新 supervisor 继承的环境。已经读取新配置的主 Pi 可在空闲时重载扩展以应用代码修复。2026-10-02 修复了仅有 API 接收器、无 JSON 目录时不启动同步定时器的问题，`mail_status` 和 `mail_list` 也按 API 接收器配置报告连接模式。

## DNS 切换与真实验收

1. 从 Resend 域名“启用接收”复制完整 MX 目标和优先级；不要从截图中的省略字符串猜测。
2. 确认根域其他收件地址也已安排迁移。停用 Cloudflare Email Routing，然后按 Resend 控制台添加根域 MX；保留 Resend 发信记录。此步骤影响整个根域收信。
3. 等 Resend 显示接收 DNS 已验证，用另一邮箱发送主题唯一的测试邮件到 Agent 地址。
4. 确认 Resend 接收列表、Pi `mail_list` / `mail_read` 正文、Telegram 新邮件通知均可核对；重启后重复同步不得新增重复邮件或重复成功通知。

本地模拟测试不能替代真实 MX、API 权限和 Telegram 验收。Pi 关闭时不拉取，应在服务商保留期内重新启动；本地已入账邮件保留在现有 mail.db。

API 依据：[接收列表](https://resend.com/docs/api-reference/emails/list-received-emails)、[接收详情](https://resend.com/docs/api-reference/emails/retrieve-received-email)。

## 真实验证记录（2026-10-02）

本节是本机实测记录，由同一主 Pi 在用户指定的步骤下执行并读取，属同源观察，**不构成独立验收**；也不证明根域其他收件地址已迁移。

| 项 | 实测值 |
| --- | --- |
| DNS | `example.com` MX 为 `inbound-smtp.ap-northeast-1.amazonaws.com`、优先级 8，经 `1.1.1.1` 与权威 NS 查询一致；本机默认解析器（198.18.0.2 代理）仍返回旧的 Cloudflare MX，复查需绕过本地代理 |
| 连接模式 | 扩展重载后 `mail_status.mode = resend_api` |
| 首次同步 | 账号 `agent@example.com`，`last_success_at = 2026-10-02T05:58:23.871Z`（13:58:23 +08:00），`error = null` |
| 收信 1 | 主题 `resend收信测试-001`，2026-10-02 14:16:40 +08:00 发出；正文为空：`text/plain` 分部解码后为空，`text/html` 分部仅 `<div><br /></div><div><!--emptysign--></div>`。已用服务商原始 MIME 复核，属发信侧内容为空，不是本地解析丢失 |
| 收信 2 | 主题 `收信测试-002`，2026-10-02 14:21:50 +08:00 发出；正文 `测试验证码MAIL-002`（13 字符），经 `mail_read` 读出。该码是本次合成的测试值，不是凭据 |
| 通知 | 两封的本地 `notice_state` 均为 `success`；Telegram 回执 message id 只留在本地库，不写入本仓库 |
| 发信 | 本次未验证；仍沿用既有 SMTP 草稿 + Telegram 授权流程 |
| QQ IMAP | `last_success_at = 2026-10-01 22:26:54 +08:00`；`last_attempt_at = 2026-10-02 11:56:42 +08:00` 失败，`SSLEOFError: [SSL: UNEXPECTED_EOF_WHILE_READING]`，属连接层故障，不是邮件内容或业务验收失败 |

验证时的代码检查：`agent-workspace` 的 `npm run check` 在本次提交的独立工作树上（`git worktree add --detach` + 目录联接共享 `node_modules` 与 `pi-current`）为 318 项测试、316 通过、0 失败、2 跳过；同一命令在含其他未提交改动的工作树上为 328 项、326 通过、0 失败、2 跳过。

仍**未验证**的部分：

- 根域其他收件地址的迁移与是否启用 catch-all；
- Pi 未运行期间积压邮件在服务商保留期内的补拉；
- 重启后重复同步不重复入账、不重复通知（本次只观察到两封各入账一次）；
- 附件真实收件：实现与本地模拟已完成，见下节；真实邮箱暂未收到带附件的邮件；
- 通知以外的主动处理链路。

本次未做：未改 DNS、未改凭据、未发送任何外部邮件、未删除或改写历史邮件记录。

## 附件落盘（2026-11-22）

收信正文入账时，同一事务把附件登记到 `resend_attachments`：`pending` 表示待下载，`too_large` 表示超过单附件 25 MiB 上限，不尝试下载。正文入库与通知不等待附件。

下载流程：

1. 每 60 秒同步轮在正文同步后处理，最多 4 个到期附件；
2. 领取时先写 `retry` 和下次尝试时间（+5 分钟），进程中断不会造成本轮重复下载；
3. 先请求服务商附件元数据，核对附件 ID 与声明大小，再访问附件元数据中的 `download_url`；只接受 Resend 控制的 CDN 域（2026-11-22 实测为 `cdn.resend.app`，文档示例 `inbound-cdn.resend.com` 仍兼容）、不跟随重定向、不发送 API Key 或 Cookie；
4. 写入前再次核对实际字节数，流式读取受声明大小和 25 MiB 上限约束；
5. 同卷临时文件写入并 `fsync`，以硬链接发布到 `attachments/<邮件记录 ID>/<附件 ID>.bin`，不覆盖已有文件；已存在但内容不同的文件记为冲突并保留原文件；
6. 成功记录 `saved`、`localPath` 和 `sha256`；任何失败记录不含 URL、路径或服务商响应体的 `error`，下一轮重试。

附件目录与账本同卷：默认 `PI_AGENT_MAIL_DB` 所在目录下的 `attachments/`，目录随账本一起需要本地备份并排除 Git。外部文件名只用于显示并剔除控制字符；磁盘名固定为附件 ID，不使用邮件里的扩展名。`mail_read` 返回附件元数据、`state`、`localPath`、`sha256`、`error`，不会自动打开或执行附件。JSON Inbox 不能通过附件字段伪造这些回执。

旧邮件补登：升级前由旧代码入账的 Resend 邮件只有附件元数据、没有附件 ID，也没有队列。新代码启动后的首轮同步会挑出“有附件元数据、无队列、未扫描”的邮件，按服务商详情补登一次并刷新元数据；成功后写 `resend_attachment_scans`，避免每次启动重复请求。补登失败保留给下一轮同步重试，`mail_status.errors` 显示“Resend 附件补登失败”。

验证状态：

- `npm run check`：945 项、939 通过、6 跳过、0 失败。两次全量运行各出现一次 `recovery-continuation` 超时类测试失败（不同用例），单独重跑该文件均通过；判断为并发负载下的时序抖动，与邮件改动无关，但未做独立复验；
- 新增或扩展的测试覆盖真实字节落盘、大小/标识不符、CDN 域与仿冒域、重定向拒绝、局部文件冲突、超限附件、损坏 JSON 字段伪造、失败冷却与重试，以及旧邮件补登、补登失败重试、已建档邮件不重复补登；
- 2026-11-22 真实收件验证（临时内存账本和临时目录，不写真实 `mail.db`）：测试邮件主题「悲报」带 PNG 902,192 字节与 JPG 81,296 字节两个附件。首次运行暴露真实下载主机为 `cdn.resend.app`，与文档示例 `inbound-cdn.resend.com` 不同，原实现因此全部记为 `retry`；改为 Resend 控制域白名单后重新运行，两附件均为 `saved`，磁盘大小与声明一致，SHA-256 与回执一致，路径位于临时根目录的邮件记录子目录内。
- 真实 `mail.db` 初次核对：主 Pi 拉取首个修复并重启后，`mail_sync_state` 的 `resend_api` 同步成功，「悲报」正文和元数据已入真实账本，但 `resend_attachments` 为空——该邮件在升级前已由旧代码入账，新代码按“邮件已存在”跳过，附件未进入队列。据此增加旧邮件补登。
- 旧邮件补登用真实服务商数据演练（临时账本和临时目录）：先模拟旧版入账（只有元数据），补登后队列从 0 变 2，下载后两附件均 `saved` 且 SHA-256 一致，再次扫描候选为 0，确认不会重复补登。
- **真实账本最终核对（2026-11-22）**：补登修复合入并拉取后，主 Pi 于 12:54:42Z 启动；首轮同步在 12:54:51Z 记录 `resend_attachment_scans`，两个附件随后均为 `saved`。PNG 902,192 字节与 JPG 81,296 字节的磁盘大小、`sha256` 均与回执一致，路径位于 `attachments/<邮件记录 ID>/<附件 ID>.bin`；`mail_sync_state` 最近同步成功（12:58:50Z，`error = null`），邮件附件元数据补上了 `contentId` 和 `attachmentId`。`mail_read` 的合并逻辑由隔离测试覆盖，本次未通过 Telegram 或 Pi 工具会话再次读取。

本项闭环：真实邮件、真实服务商附件、真实 `mail.db` 与落盘文件已对齐；`mail_status` 的聚合计数和 `mail_read` 输出属于工具层，代码测试覆盖但未在本轮由 Pi 会话复核。
