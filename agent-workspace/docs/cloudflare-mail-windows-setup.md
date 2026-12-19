# Cloudflare 收信：Windows 拉取器与上线清单

2026-10-01：本地新增实现，尚未部署或接收真实互联网邮件。发信继续使用已验证的 Resend，收信部署不需要购买 Cloudflare Email Sending。

## 当前实现

`src/cloudflare-mail-sync-cli.ts` 是独立进程，每次领取一封；`--watch` 串行每 60 秒再运行一次。Pi 只扫描规范 JSON 和邮件数据库。凭据保存在当前 Windows 用户 DPAPI 密文里，包含网关 origin、mailbox、client ID、内层 credential、Access service token ID/secret。凭据不传给 Pi 工具，不进命令行、日志或 journal。

使用验证 TLS 的 HTTPS，拒绝重定向，限制响应大小与超时。原始邮件最大 5,000,000 bytes，规范 JSON 最大 2,000,000 bytes；复用阶段 1 MIME 转换器的附件元数据和安全解析。现阶段无效/缺失 Date 或 From 仍按现有转换器规则报错，不伪造时间或发件人。

在下载前验证领取信息，下载后验证原始大小/哈希；耐久发布 JSON，调用 MailStore 入库后从独立 SQLite 连接逐字段核验内容，再发送 ACK。同 Message-ID 不同内容停止且不 ACK。独立 journal 使用 SQLite FULL 同步，另一 SQLite 连接持有进程锁，崩溃时由操作系统释放。journal 不保存 claim token；重启后先查 operation 状态，只有已提交的 claim 才用原 operation ID 重放取得 token。ACK 丢响应通过 operation status 确认，不重复 ACK。

404、pending、未知响应不证明操作未发生：同步器停止，保持 journal 和先前成功时间，记录脱敏错误，需人工对账。不提供自动清除 journal、盲重试、自动隔离或删除远端对象。明确过期的领取保留邮件，由下次运行重新领取；当前串行小批实现不续租，租约不足时停止而不越过租约确认。进程被强制终止可能留下 stateDir 下 `raw-*` 临时原文目录；正常完成/失败均清理本次目录，遗留目录需在停机核查后处理。

## 需要准备的 Cloudflare 资源

1. 一个私有 R2 bucket（不启用公开访问）和一个隔离 D1 数据库。
2. 一个 Email Worker，绑定 `MAIL_R2`、`MAIL_D1`。配置示例为 `../cloudflare-mail.wrangler.example.jsonc`；复制为同目录的 `cloudflare-mail.wrangler.local.jsonc` 后填实际资源标识。示例禁用 workers.dev、版本预览和全部 HTTP routes。
3. Worker Secrets：独立随机 `CREDENTIAL_PEPPER`、`CLAIM_TOKEN_PEPPER`；普通 vars 仅包含版本 `v1`、邮箱和限制。不把 Secrets 写进配置文件。
4. 独立网关 HTTPS 子域及覆盖整个子域的 Access **Service Auth** policy；只允许指定的 service token。先配置并负向测试，再开放 Worker HTTP 路由。不得启用可绕过 Access 的其他 route/preview。
5. 内层 gateway client：生成至少 32 bytes 的高熵随机凭据，以现有 `hashClientCredential(clientId, credential, pepper, 'v1')` 生成 HMAC 摘要，D1 `gateway_clients` 只保存摘要、版本、mailbox 和 `claim/read/status/ack` scopes。不能直接把明文或普通 SHA-256 摘要写入 D1。具体 provisioning 在拥有账户/资源后执行并核验。
6. 先在隔离资源实测 D1 条件更新/事务、R2 条件写及 Access 拒绝，再将 **仅 `agent@example.com`** 的 Email Routing 改到 Worker。切换前导出当前转发规则作为回滚依据。

R2/Workers/D1 的账户开通、额度和计费以控制台为准；本次没有购买或创建资源。不要先改收信路由再补本地接入。

官方依据（2026-10-01 核对）：[Wrangler 配置](https://developers.cloudflare.com/workers/wrangler/configuration/)、[Access service tokens](https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/)、[workers.dev 路由](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/)。Access 请求使用 `CF-Access-Client-Id` 和 `CF-Access-Client-Secret` 两个头；部署配置显式禁用默认公开入口，不能只在控制台临时关闭。

## Windows 配置与运行（资源准备好后）

在仓库根目录运行交互配置工具，输入网关地址及两层凭据，秘密输入不回显：

```powershell
& 'C:/Program Files/Python312/python.exe' agent-workspace/scripts/cloudflare-mail-configure.py --path '<WORK_PI_ROOT>/.pi-agent-joye/mail/cloudflare-credential.json'
```

在 `<WORK_PI_ROOT>/agent-workspace` 运行一次，显式指定所有持久目录：

```powershell
node --import tsx src/cloudflare-mail-sync-cli.ts `
  --credential <WORK_PI_ROOT>/.pi-agent-joye/mail/cloudflare-credential.json `
  --state <WORK_PI_ROOT>/.pi-agent-joye/mail/cloudflare-sync `
  --inbox <WORK_PI_ROOT>/.pi-agent-joye/mail/cloudflare-inbox `
  --db <WORK_PI_ROOT>/.pi-agent-joye/mail/mail.db
```

验证后可加 `--watch` 持续运行。它目前需独立启动，不随 Pi `/restart` 自动启动；尚未注册计划任务/Windows 服务。Ctrl+C 等待当前操作结束。出现 `needs_attention` 时进程非零退出，先核查 journal/远端操作，不删除状态重试。所有状态及凭据均放在 Git 忽略的 `mail/` 下。

只有真实拉取通过后才在 `local-secrets.env` 设置：

```text
PI_AGENT_MAIL_SOURCE=cloudflare_gateway
PI_AGENT_MAIL_INBOX=<WORK_PI_ROOT>/.pi-agent-joye/mail/cloudflare-inbox
```

Pi 空闲时完整重启使环境生效。该模式关闭 QQ 网络同步，保留 QQ 凭据和历史邮件。现有邮件通知器继续读取同一 `mail.db` 中 pending 的邮件；`mail_status` 的 `sync` 包含独立拉取器写入的 `cloudflare_gateway` 健康记录。

## 验证与下一步

测试使用 Windows 临时目录、合成 MIME、真实本地 MailStore 和内存版网关；无 Cloudflare、QQ、Telegram 外部调用。覆盖正常确认、ACK/claim 回执丢失、unknown/404 不重发、损坏字节、旧库正文冲突和跨实例锁。此证据不能替代真实服务验证。

真实验收必须核对同一测试邮件的云端条目、原始哈希、本地稳定 ID、D1 ACK、Telegram 通知回执，最后由用户通过 `mail_read` 读取。当前缺少账户资源、部署、Access policy 和来信，不能声明收信已打通。
