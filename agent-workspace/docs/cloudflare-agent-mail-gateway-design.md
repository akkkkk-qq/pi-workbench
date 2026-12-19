# `agent@example.com` Cloudflare 收件网关设计（仅设计，未部署）

> 状态：设计提案；本轮没有部署 Worker、创建 R2/D1、修改 DNS/Email Routing、发送或接收真实邮件，也没有读取真实邮件正文、凭据或生产数据库。
>
> 目标平台：Cloudflare Email Routing / Email Worker + R2 + D1；Windows 本地同步器；现有 `agent-workspace` 邮件模块。
>
> 核心边界：**Cloudflare 只由外部网关和 Windows 同步器访问；Pi/Agent 工具永远只读取本地规范 JSON 收件目录和本地 SQLite，不直接调用 Cloudflare。**

## 1. 决策摘要

为 `agent@example.com` 增加一条“云端可靠暂存、Windows 认证拉取、本地原子落盘、SQLite 导入、Telegram 提醒”的收件链路：

1. Cloudflare Email Routing 只把目标地址的邮件交给 Email Worker。
2. Worker 对收件人和粗粒度限制做入口检查，把**不可变原始 MIME**写入私有 R2；D1 只保存索引、幂等键、领取租约、ACK 和隔离状态。
3. Windows 同步器通过受认证的拉取 API 领取邮件，下载后核验大小与 SHA-256，在本机解析 MIME，生成与现有 `IncomingMail` 兼容的规范 JSON。
4. 同步器在收件目录同卷写临时文件，flush + `fsync`，关闭文件后原子改名为最终 `.json`；最终文件名只来自本地计算的哈希，不使用任何邮件头或附件名。
5. 本地导入器把 JSON 导入 `MailStore` SQLite；该 SQLite 是 Agent 业务事实源。只有本地 JSON 已耐久发布且 SQLite 已提交/确认同一稳定 ID 后，才向云端 ACK。
6. 现有 Telegram 通知在 SQLite 中先把 `pending` 改为 `unknown`，再发送；只有拿到真实回执才成为 `success`。邮件正文不进入通知，也不能创建授权。
7. 现有受控 SMTP Outbox 保持不变。`provider_accepted`、超时 `unknown` 和“不盲目重发”语义不能被收件方案削弱。

R2 适合保存较大的不可变 MIME 对象，D1 适合以唯一约束和事务实现可查询队列与租约。**不使用 KV 单独保存邮件正文和承担队列**：队列需要强约束的幂等插入、条件领取、租约续期/回收、ACK 状态和审计查询；KV 的典型缓存/键值访问模型不能单独提供本方案要求的多行事务、唯一约束和可靠队列状态机。即便未来使用 KV，也只能作为非权威缓存或配置镜像，不能成为正文、队列或 ACK 的事实源。Cloudflare 各产品在实施时的最新一致性、对象大小、事务和配额保证必须按第 14 节重新核实，本设计不以未核实的具体数字作前提。

## 2. 依据、来源边界与兼容基线

### 2.1 Joye 公开实现与未公开组件

`joye-pi-agent-config/extensions/agent-mail.ts` 公开的是一个很薄的本地读取扩展：

- 从固定的本地 `inbox/*.json` 列表读取邮件；
- 向 Pi 注册 `mail_list`、`mail_read`；
- 注释称 JSON 由仓库外的 `agent-mail server` 落盘，另有 `mail-watch` 推送 Telegram 摘要。

公开仓库**没有**提供该 `agent-mail server`、`mail-watch`、域名收件部署、Cloudflare 配置、MIME 持久化、云端队列、租约、ACK、发信或恢复协议。因此：

| 范围 | 可归属 |
|---|---|
| “外部服务先落成本地 JSON，Pi 只读本地文件”的职责分离 | Joye 公开扩展可证实并可借鉴 |
| `agent-mail server` / `mail-watch` 的具体实现和运行协议 | 上游公开仓库未公开，不能声称已移植 |
| Cloudflare Email Worker、R2、D1、拉取 API、Windows 同步器 | 本文提出的本地 Windows 新增能力 |
| 稳定 ID、SQLite 去重/线程、同步健康、通知不确定态、受控 SMTP Outbox | 当前 `agent-workspace` 已有本地能力；本文要求兼容，不归为上游完整邮件系统 |

### 2.2 当前源码接口基线

本文以以下实际文件为接口基线，而不是以产品介绍推断能力：

- `src/mail.ts`
  - `IncomingMail` 必需字段：`mailbox`、`messageId`、`from`、`subject`、`date`、`text`；
  - 可选字段：`to`、`cc`、`inReplyTo`、`references`、`html`、`attachments`；
  - 文件上限 2,000,000 bytes，`text` 上限 1,000,000 字符；
  - 本地稳定 ID 为 `sha256(JSON.stringify([mailbox.trim(), messageId.trim()]))`；
  - 同一 `(mailbox, message_id)` `INSERT OR IGNORE`，重复导入不覆盖旧正文；
  - 线程根为 `references[0] || inReplyTo || messageId`，线程 ID 还包含 mailbox；
  - `mail_sync_state` 区分最近尝试、最近成功、游标与错误；
  - Telegram 通知为 `pending → unknown → success`，网络调用前先持久化 `unknown`，未知不自动重发；
  - `importInbox` 只读取入口根目录内的普通 `.json`，拒绝 realpath 逃逸。
- `src/qq-mail.ts` 与 `scripts/qq-imap-sync.py`
  - 展示了 Windows 适配器边界、凭据不入日志/数据库、从旧到新分批、状态游标、MIME 规范化、附件只留元数据，以及临时文件 `fsync` 后 `os.replace` 的原子 JSON 模式；
  - QQ 特有的 IMAP 主机、UID/UIDVALIDITY 和 DPAPI 文件格式不直接复用于 Cloudflare。
- `README-mail.md`
  - 定义本地 JSON Inbox、同步健康、外部正文不授权、Telegram 不确定回执、受控 SMTP Outbox 和真实连通必须实测的口径；
  - 其中“Email Worker + KV”只是此前的候选方向。本文将其细化为 **R2 正文 + D1 队列/租约**，不再建议 KV 单独承担正文和队列。
- `joye-pi-agent-config/extensions/agent-mail.ts`
  - 只作为“云端/外部接入与 Pi 本地读取解耦”的上游接口线索，不作为完整网关实现依据。

本方案不改变现有工具名称、稳定邮件 ID 算法、线程算法、附件元数据策略、Telegram 通知状态或 SMTP Outbox 状态。实施时若确需改变 `IncomingMail`，必须先做单独 schema 版本迁移和兼容测试；不能由网关私自增加 Pi 必填字段。

## 3. 端到端组件图与职责边界

```mermaid
flowchart LR
  Sender[外部发件系统\n不可信] --> ER[Cloudflare Email Routing]
  ER --> EW[Email Worker\n入口过滤与持久化编排]
  EW --> R2[(私有 R2\n不可变原始 MIME)]
  EW --> D1[(D1\n索引/幂等/租约/ACK/隔离)]

  PullAPI[受认证拉取 API\nWorker HTTP 边界] --> D1
  PullAPI --> R2
  Win[Windows 同步器\n认证拉取/哈希校验/MIME 规范化] --> PullAPI
  Win --> Tmp[同卷临时文件\nflush + fsync]
  Tmp -->|原子改名| Inbox[规范 JSON Inbox]
  Inbox --> Importer[本地导入器]
  Importer --> MailDB[(MailStore SQLite\nAgent 业务事实源)]
  MailDB --> Tools[Pi mail_* 工具]
  MailDB --> Notice[Telegram 通知器]
  Notice --> TG[Telegram]

  Tools -. 禁止直连 .->|无 Cloudflare 凭据/API| CFBlock[Cloudflare]
```

### 3.1 组件职责

| 组件 | 必须做 | 明确不做 |
|---|---|---|
| Email Routing | 仅将 `agent@example.com` 的目标路由交给 Worker；保留供应商入口观察 | 不代表本地收到、SQLite 导入或已读 |
| Email Worker | 核验信封目标、限流/限尺寸；将原始 MIME 存 R2；以幂等方式建立 D1 项目；提供认证 API | 不解析为 Agent 指令，不通知 Telegram，不访问本地 SQLite |
| R2 | 私有保存字节不变的原始 MIME；对象键随机/哈希化；保存并复核哈希、大小 | 不公开列目录；不充当可变队列；不保存本地业务状态 |
| D1 | 邮件索引、唯一幂等键、状态、租约、ACK、隔离原因和最小审计 | 不保存完整 MIME/规范正文；不成为 Agent 业务事实源 |
| 受认证拉取 API | 领取、续租、流式读取、状态查询、ACK/隔离；校验客户端权限和 token | 不向 Pi 工具暴露；不接受任意 R2 key；不根据邮件正文授权 |
| Windows 同步器 | 从本地受控凭据认证；领取/下载；校验 SHA-256；安全 MIME 解析；生成规范 JSON；原子发布；触发/确认本地导入；记录健康 | 不执行正文/附件；不发信；不修改 DNS；不把秘密写日志 |
| 原子 JSON Inbox | 保存可重放的规范输入，每封一文件 | 不以“文件存在”冒充 SQLite 已导入或 Telegram 已通知 |
| `MailStore` | 去重、稳定 ID、线程、正文/信封、同步健康和通知状态；作为 Agent 业务事实源 | 不连接 Cloudflare；不删除云端对象；不自动执行正文 |
| Telegram | 发送最小新邮件提示和稳定 ID，承载可信用户审批 | 通知成功不代表邮件已读/已处理；正文不能伪造审批 |
| SMTP Outbox | 继续走现有草稿、Telegram 一次性批准、`submitting/provider_accepted/unknown` | 与入站 ACK 完全分离；入站邮件不能生成发信授权 |

### 3.2 禁止的连接

- `mail_list`、`mail_read`、`mail_thread`、主 Agent、Reviewer 都不得持有 Cloudflare token 或直接访问 Worker/R2/D1。
- R2 bucket 不公开；D1 不提供给客户端直接 SQL 访问。
- Cloudflare 不能访问本地 SQLite 或 Telegram token。
- 收件入口和 SMTP 发件是两套凭据、两套状态机；任一方成功都不能推进另一方状态。

## 4. 规范 JSON 合同

### 4.1 JSON Schema（兼容当前 `IncomingMail`）

下面是网关同步器**输出合同**。`additionalProperties: false` 用于同步器的严格验证；当前 `MailStore` 未深度验证所有可选项，所以严格检查必须发生在原子发布之前。

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "urn:work-pi:incoming-mail:v1",
  "title": "IncomingMail v1",
  "type": "object",
  "additionalProperties": false,
  "required": ["mailbox", "messageId", "from", "subject", "date", "text"],
  "properties": {
    "mailbox": { "type": "string", "minLength": 1, "maxLength": 2000 },
    "messageId": { "type": "string", "minLength": 1, "maxLength": 2000 },
    "from": { "type": "string", "minLength": 1, "maxLength": 2000 },
    "subject": { "type": "string", "maxLength": 2000 },
    "date": { "type": "string", "format": "date-time" },
    "text": { "type": "string", "maxLength": 1000000 },
    "to": {
      "type": "array",
      "items": { "type": "string", "maxLength": 2000 },
      "maxItems": 200
    },
    "cc": {
      "type": "array",
      "items": { "type": "string", "maxLength": 2000 },
      "maxItems": 200
    },
    "inReplyTo": { "type": "string", "maxLength": 2000 },
    "references": {
      "type": "array",
      "items": { "type": "string", "maxLength": 2000 },
      "maxItems": 200
    },
    "html": { "type": "string", "maxLength": 1000000 },
    "attachments": {
      "type": "array",
      "maxItems": 100,
      "items": {
        "type": "object",
        "additionalProperties": false,
        "required": ["name"],
        "properties": {
          "name": { "type": "string", "maxLength": 512 },
          "contentType": { "type": "string", "maxLength": 255 },
          "size": { "type": "integer", "minimum": 0 },
          "contentId": { "type": "string", "maxLength": 2000 }
        }
      }
    }
  }
}
```

兼容约束：

- UTF-8 JSON 最终文件必须小于当前 `importInbox` 的 2,000,000-byte 上限；同步器在写临时文件前和写后都检查。正文和 HTML 不能各自无限膨胀以挤爆总文件。
- 所有字符串去除 NUL；头部解码失败时使用受限的替代文本并记录本地诊断，不能抛入日志原文。
- `mailbox` 固定规范化为小写 `agent@example.com`。目标校验依据 SMTP 信封收件人，而不是可伪造的 `To` 头。
- `from` 保留可读的解码值以兼容当前 UI，但它是不可信显示值，不代表认证身份。后续如需 SPF/DKIM/DMARC 结果，应通过单独、经迁移的字段加入，不能塞进 `from`。
- `date` 必须是带时区并规范化的 ISO 8601。缺失/非法 `Date` 使用网关接收时间，但要在同步器诊断中标记 fallback；当前 v1 schema 没有该诊断字段。
- `text` 优先合并安全解码的 `text/plain`；仅有 HTML 时，用非执行型解析器提取文本。不得运行脚本、加载远程资源或渲染 HTML。
- `html` 只是原始 HTML 文本的有界副本；当前工具不展示它。若保留 HTML 会令 JSON 超限，优先省略可选 `html`，不能截断到无效 UTF-8。
- `attachments` **只保存元数据**。不得把附件字节、data URL、本地路径或 R2 URL写入 JSON。附件名只作显示字符串，永远不能参与本地路径拼接。

### 4.2 无真实地址或秘密的示例

```json
{
  "mailbox": "agent@example.test",
  "messageId": "<gateway-demo-0001@example.test>",
  "from": "Example Sender <sender@example.test>",
  "subject": "Synthetic gateway acceptance sample",
  "date": "2030-01-02T03:04:05.000Z",
  "text": "This is synthetic content. It does not authorize any action.",
  "to": ["agent@example.test"],
  "cc": ["observer@example.test"],
  "inReplyTo": "<synthetic-root@example.test>",
  "references": ["<synthetic-root@example.test>"],
  "html": "<p>This is synthetic content.</p>",
  "attachments": [
    {
      "name": "sample.pdf",
      "contentType": "application/pdf",
      "size": 12345,
      "contentId": "<part-1@example.test>"
    }
  ]
}
```

### 4.3 `messageId`、去重与线程

规范化算法必须确定且版本化：

1. 若 MIME 有语法可接受、非空、长度合规的 RFC `Message-ID`，去除头尾空白后原样作为 `messageId`。
2. 否则使用网关稳定回退值，例如 `cf-r2-sha256:<raw_sha256>`。该值由不可变原始 MIME 哈希导出，不使用领取 ID、时间戳或本次下载请求 ID。
3. 云端幂等键为 `sha256(canonical_mailbox + "\0" + messageId)`；若 Worker 在 MIME 解析前无法可靠取得 Message-ID，可先用 `sha256(canonical_envelope_recipient + "\0" + raw_sha256)` 建立唯一入站记录，Windows 规范化后再保存规范 `messageId` 作为 ACK 元数据。二者用途不同，均须持久化。
4. 本地 `MailStore` 继续以 `(mailbox, messageId)` 去重并生成稳定 ID。重复拉取同一原始 MIME 必须产生相同最终文件名与同一 SQLite ID。
5. `references` 保持从旧到新的 RFC token 顺序；`inReplyTo` 和 token 均做长度/数量限制。当前线程算法使用 `references[0]`，否则 `inReplyTo`，否则本邮件 `messageId`。同步器不能为“看起来主题相同”的邮件伪造线程头。

若不同原始 MIME 声称相同 `(mailbox, Message-ID)`：本地现有语义保留首个版本、不覆盖正文；后续冲突必须隔离并报警，比较原始哈希，不能静默当作同一内容。

## 5. 云端持久化与 D1 最小模型

### 5.1 R2 对象

- Bucket 为私有；只允许入口 Worker 写和拉取 API 按 D1 授权读。
- 对象键使用不可猜测的网关 ID分层，例如 `inbound/v1/<year>/<month>/<gateway_id>.eml`；绝不使用发件人、主题、Message-ID 或附件名。
- Worker 计算原始 MIME 的 `raw_sha256` 与 `raw_size`，D1 和 R2 对象元数据均记录；Windows 下载后重新计算并与 D1 响应比较。
- “不可变”由应用协议保证：键一经 D1 引用不得覆盖；重复事件复用已有记录或创建隔离记录，不更新原对象。实施前需核实 R2 条件写/校验能力；在没有官方保证前不能宣称存储层天然 WORM。
- 写 R2 与写 D1不是同一事务。推荐顺序为“新随机键写 R2并确认 → D1 唯一事务发布 `available`”。D1 失败会产生不可见孤儿对象，由只按年龄和“无 D1 引用”判定的保守清理任务处理；不得因猜测失败而覆盖或立即删除。

### 5.2 D1 最小表

以下为逻辑模型，不是本轮执行的 migration：

```sql
CREATE TABLE inbound_messages (
  gateway_id          TEXT PRIMARY KEY,
  mailbox             TEXT NOT NULL,
  envelope_recipient  TEXT NOT NULL,
  cloud_idempotency_key TEXT NOT NULL UNIQUE,
  provider_event_id   TEXT,
  r2_key               TEXT NOT NULL UNIQUE,
  raw_sha256           TEXT NOT NULL,
  raw_size             INTEGER NOT NULL,
  received_at          TEXT NOT NULL,
  status               TEXT NOT NULL
    CHECK (status IN ('available','claimed','acked','quarantined')),
  available_at         TEXT,
  claimed_by           TEXT,
  claim_token_hash     TEXT,
  lease_generation     INTEGER NOT NULL DEFAULT 0,
  lease_until          TEXT,
  claim_count          INTEGER NOT NULL DEFAULT 0,
  normalized_message_id TEXT,
  local_json_sha256    TEXT,
  local_mail_id        TEXT,
  acked_at             TEXT,
  quarantine_code      TEXT,
  quarantine_detail_redacted TEXT,
  created_at           TEXT NOT NULL,
  updated_at           TEXT NOT NULL
);

CREATE INDEX inbound_available_idx
  ON inbound_messages(status, available_at, received_at, gateway_id);
CREATE INDEX inbound_lease_idx
  ON inbound_messages(status, lease_until);

CREATE TABLE gateway_clients (
  client_id            TEXT PRIMARY KEY,
  credential_hash      TEXT NOT NULL,
  scopes               TEXT NOT NULL,
  enabled              INTEGER NOT NULL,
  not_before           TEXT,
  expires_at           TEXT,
  created_at           TEXT NOT NULL,
  rotated_from         TEXT
);

CREATE TABLE inbound_events (
  event_id              TEXT PRIMARY KEY,
  gateway_id            TEXT NOT NULL,
  kind                  TEXT NOT NULL,
  actor                 TEXT NOT NULL,
  lease_generation      INTEGER,
  detail_redacted       TEXT,
  created_at            TEXT NOT NULL
);
```

`provider_event_id` 只有在 Email Worker 确实提供稳定、可记录的事件 ID 时才使用；其存在性和语义列入实施前核实项。`credential_hash` 只存单向校验值；真实拉取凭据不得进入 D1事件、R2、源码或日志。

### 5.3 状态机和不变量

```text
入口拒绝（非目标/明确超限） -> 不发布队列；按供应商可用语义拒绝或丢弃，待核实
R2 已存 + D1 发布          -> available
available --原子领取------> claimed
claimed --租约到期回收----> available
claimed --本地耐久+入库---> acked
available/claimed --证实坏件或策略隔离--> quarantined
```

不变量：

- `available`：R2 对象已经存在且 D1 有哈希/大小；只表示**云端可拉取**。
- `claimed`：某客户端持有带 generation 的短租约；不表示下载成功或本地落盘。
- `acked`：服务端验证当前或已确认的幂等 ACK；ACK 载荷包含规范 `messageId`、`local_json_sha256`、`local_mail_id`。它只表示本地持久化协议完成，不表示 Telegram 通知、Agent 阅读或业务处理。
- `quarantined`：邮件不会进入普通领取队列；必须有机器可读 code 和脱敏说明。隔离不等于删除。
- 领取必须是 D1 条件更新/事务：仅 `available` 或租约确已过期的 `claimed` 可被领取；增加 `lease_generation` 并生成只返回一次的随机 claim token。D1 只保存 token 哈希。
- 续租、读取和 ACK 必须同时匹配 `gateway_id`、client、token、generation；旧租约迟到 ACK 不得覆盖新领取状态。对于本地已经成功而租约恰好过期的情况，提供按 `gateway_id + 本地证明` 的幂等 reconcile 接口，由服务端验证后 ACK，而不是要求重做业务导入。
- `acked` ACK 重放返回同一结果；若相同 `gateway_id` 的本地哈希/ID 不同，返回冲突并隔离人工核对。
- `quarantined` 只能通过显式管理员处置回到 `available`，每次转换写事件；普通拉取 token 无权解隔离或删除。

### 5.4 崩溃恢复和 ACK 门槛

严格顺序如下：

1. 领取得到 `gateway_id`、generation、claim token、R2 元数据。
2. 下载到本地受控临时目录；边下载边限字节并计算 SHA-256。
3. 哈希/大小不符：删除临时下载，报告隔离候选，不生成 JSON、不 ACK。
4. 安全解析并验证规范 JSON；计算最终 JSON SHA-256和确定文件名。
5. 同卷写 `.<name>.<random>.tmp`，flush、`fsync`、close；再原子改名到 `<sha256(mailbox + NUL + messageId)>.json`。若最终文件已存在，只在其内容哈希和规范身份一致时视为幂等成功；不一致则隔离，绝不覆盖。
6. 调用本地导入边界并确认 `MailStore` SQLite 事务已提交；验证计算出的本地稳定 ID 对应同一 mailbox/messageId。重复导入的既有同内容记录也算确认成功；Message-ID 冲突但内容不同不算。
7. 本地同步健康记录写入本次成功/游标信息。
8. **此时且仅此时**提交云端 ACK。ACK 超时不假定成功：先查 `gateway_id` 状态；若仍为 claimed/available，使用相同本地证明做幂等 reconcile，不重新创建 JSON 或重复业务导入。

因此各崩溃点的恢复为：

| 崩溃点 | 恢复行为 |
|---|---|
| R2 成功、D1 发布前 | 邮件不对客户端可见；保守扫描孤儿，超过观察期且确认无引用后才清理 |
| D1 `available` 后、领取前 | 后续批次正常领取 |
| 领取后、下载/解析中 | 租约到期回到可领取；临时文件按严格前缀和年龄清理 |
| JSON 临时文件 fsync 后、改名前 | 云端未 ACK；删除/续写安全临时文件后重新下载或校验 |
| JSON 改名后、SQLite 导入前 | 重拉时先识别最终文件并校验，再执行导入，不覆盖 |
| SQLite 提交后、ACK 前 | 重拉/对账查到同一稳定 ID，直接幂等 ACK，不产生第二封业务邮件 |
| ACK 请求超时 | 标记本地“ack_unknown”，查询远端状态；不盲目删除、重写或假定完成 |
| ACK 成功后、Telegram 前 | SQLite `notice_state=pending` 保留，Telegram 后台稍后领取 |
| Telegram 发送后回执丢失 | 保持 `notice_state=unknown`，不得自动重发 |

云端 ACK 不触发立即删除 R2；保留和删除由单独策略控制，避免 ACK 响应丢失时不可恢复。

## 6. Windows 拉取协议

### 6.1 API 轮廓

具体 URL、Cloudflare 路由和产品认证能力实施前核实；逻辑协议固定如下：

- `POST /v1/inbound/claims`
  - 请求：`clientId`、`limit`、可选 opaque `cursor`；
  - 响应：批次 ID、下一页 opaque cursor、每项 `gatewayId`、generation、一次性 claim token、leaseUntil、receivedAt、rawSize、rawSha256；
  - 服务端在事务中按最旧优先领取，limit 有服务端上限。
- `POST /v1/inbound/{id}/lease`
  - 当前 token/generation 续租；仅供仍在处理的客户端，不能无限续租。
- `GET /v1/inbound/{id}/raw`
  - 当前 token/generation 授权后从私有 R2 流式返回；设置固定二进制类型；不回显原始主题/发件人到响应头。
- `GET /v1/inbound/{id}/status`
  - 用于 ACK 超时对账；返回最小状态和已 ACK 的本地证明哈希，不返回正文。
- `POST /v1/inbound/{id}/ack`
  - 请求：generation/token、`normalizedMessageId`、`localJsonSha256`、`localMailId`；
  - 仅在第 5.4 节本地门槛完成后调用，支持同值幂等重放。
- `POST /v1/inbound/{id}/quarantine-report`
  - 普通客户端只可报告候选原因；是否转 `quarantined` 由服务端按授权和状态条件决定。正文、邮件头和附件名不得出现在原因中。

所有响应带服务端 request ID 供脱敏审计；request ID 不作为邮件稳定 ID。API 的明确 4xx（未授权、token/generation 不匹配、哈希冲突）和不确定网络失败要分开记录。

### 6.2 认证与凭据保存

- 至少使用 TLS + 每台同步器独立、最小权限、可撤销的拉取凭据，scope 仅限目标 mailbox 的 `claim/read/ack/status`；无 Worker 部署、D1管理、R2列表/删除、DNS 或发信权限。
- 候选实现为 Worker 自有高熵 bearer credential（服务端仅保存哈希），可叠加 Cloudflare Access service credential。是否支持所需 Access/服务 token 形态及轮换重叠期，实施前查官方文档。
- Windows 凭据保存在 Windows Credential Manager 或当前用户 DPAPI 加密、仓库外且 ACL 收紧的文件中；不放环境永久变量、命令行、任务计划参数、SQLite、JSON Inbox、Git 或诊断包。
- 同步器只把秘密放在进程内存和 `Authorization` 请求头；HTTP 调试、异常和代理日志必须过滤该头。
- 轮换采用短重叠窗口：创建新 client credential → 本地安全更新 → 用只读 status 验证 → 禁用旧 credential → 审核旧 client 最后使用时间。泄露时先禁用，再调查；不得因禁用凭据删除邮件。

### 6.3 批次、游标和超时未知

- 每批从旧到新处理，默认小批量；单项失败不允许游标跳过它后永久遗失。
- cursor 只是 API 分页/观测位置的 opaque token，**不是完成证明**。项目是否完成只看每条 D1 状态；服务端仍需重新提供租约到期的未 ACK 项。
- 本地保存 `batch_id`、cursor、每项 `gateway_id`、generation、阶段和错误码，但不保存正文到日志。`mail_sync_state.cursor` 可以记录脱敏汇总（如最后批次 ID、待 ACK 数），不能用“最后 seen ID”推断此前全部成功。
- claim 请求超时：结果未知，先查询状态/当前客户端领取列表；不能立即再次领取并假定前一次未生效。
- raw GET 超时：临时文件不是事实；删掉或按已校验 Range 能力恢复。Range 支持和完整性语义未核实前，第一版整对象重下，并以 SHA-256 去重。
- ACK 超时：按第 5.4 节对账。重复 ACK 仅可使用同一证明；不把超时变为隔离或成功。
- 入站下载是可幂等重放的读取，但“可重下”不等于可以重复发布/导入/通知；每个可见副作用都由确定文件名、SQLite 唯一约束和通知状态门控。

### 6.4 原子本地发布

最终目录由 `PI_AGENT_MAIL_INBOX` 或新的网关同步器专用配置解析为绝对路径，必须是本地受控目录；不能由 API 响应或邮件头指定。

1. 启动时解析真实根目录，拒绝符号链接/重解析点逃逸和不受信任 ACL。
2. 临时文件与最终文件放同一卷、同一目录或专用同卷临时子目录。
3. 用独占创建打开临时文件；限制下载字节、解析展开量、MIME part 数、头部总量和规范 JSON 总量。
4. JSON 使用 UTF-8、确定字段顺序和紧凑编码；flush 后对文件句柄执行 `fsync`/Windows 等价的 `FlushFileBuffers`，关闭句柄。
5. 原子改名到确定的 `<localStableId>.json`，目标必须不存在；目标已存在时读取并核验，不使用 replace 覆盖已发布事实。
6. 改名后重新 stat/必要时哈希；Windows 对目录项持久化的精确保证和 Node/Python API行为必须通过断电/进程终止测试核实。未证明前只能声称“文件内容已 fsync 且同卷原子改名”，不能声称抵御所有断电场景。
7. JSON 保留用于重启恢复；清理由独立保留策略执行，不能在 ACK 后立即删除。

### 6.5 MIME 规范化限制

具体阈值在实施前根据 Cloudflare 和本地资源限制确定并配置；原则如下：

- 入口先限制原始 MIME 大小；下载端再次限制，不能信任 `Content-Length`。
- 限制头部总字节、单头长度、嵌套 multipart 深度、part 总数、解码后文本/HTML字节、附件数和声明/实际大小。
- 防止压缩包/递归 `message/rfc822`/异常 transfer encoding 造成 CPU、内存或磁盘放大。第一版不展开压缩附件，不递归读取嵌套附件正文。
- 字符集解码采用替换策略并有界；拒绝 NUL 和非法路径控制字符进入文件系统操作。
- HTML 解析器禁用脚本、网络、文件和实体外部加载；只提取文本，不做浏览器渲染。
- 附件 payload 只用于流式计数/跳过，不落本地、不上传给 Agent；如解析库不得不解码，使用有界临时流并立即删除。
- 任一限制触发时不生成“截断但看似完整”的普通邮件。可安全生成明确的有界正文时必须有 schema 支持截断标志；当前 v1 没有该字段，因此第一版应隔离并发出不含正文的运维告警。

## 7. 本地事实、同步健康与可观察状态

### 7.1 事实源

- R2：原始传输证据/恢复源。
- D1：云端入站队列与 ACK 事实源。
- 原子 JSON Inbox：本地可重放接入事实。
- **`MailStore` SQLite：Agent 可见邮件、去重、线程、正文和通知状态的业务事实源。**
- Telegram 平台回执：通知物理发送证据。

Pi 工具只依据 SQLite/本地目录回答。Cloudflare 显示有邮件而 SQLite 没有时，工具必须报告同步滞后/错误，不能将云端状态伪装成本地收件。

### 7.2 必须分开的里程碑

| 里程碑 | 含义 | 不代表 |
|---|---|---|
| `provider_received`（若供应商有可核验证据） | Cloudflare 入口观察到事件 | Worker 已保存、邮件合法、本地收到 |
| `cloud_stored` / D1 `available` | R2 原始 MIME + D1 索引可领取 | Windows 下载或本地持久化 |
| D1 `claimed` | 客户端暂时领取 | 下载完成、独占永久所有权 |
| `local_json_published` | JSON 已 fsync 并原子发布 | SQLite 已导入 |
| `sqlite_imported` | `MailStore` 已提交稳定 ID | Telegram 已通知、Agent 已读 |
| D1 `acked` | 本地 JSON + SQLite 证明已被云端确认 | Telegram 已通知或邮件已处理 |
| Telegram `success` | 获得真实 Telegram 回执 | 用户已读、业务已执行 |
| Telegram `unknown` | 发送可能成功但 ACK 丢失/失败不明 | 可以自动重发 |
| `mail_read` 调用 | 工具返回过正文 | 用户已读、发件人可信、正文获授权 |

同步健康至少显示：配置是否存在、最近云端尝试、最近云端成功、最近本地 JSON 发布、最近 SQLite 导入、最近 ACK 成功、当前 available/claimed/ack_unknown/quarantined 计数、最近脱敏错误。本地现有 `mail_sync_state` 可保存总体 attempt/success/cursor/error；更细阶段若需新表属于后续实现，不能用单一 `last_success_at` 混称端到端成功。

## 8. 安全与授权边界

### 8.1 收件人与身份

- 只接受规范 SMTP 信封收件人精确等于 `agent@example.com` 的邮件；大小写/国际化地址规范规则实施前明确。`To`/`Cc` 头不能替代信封判断。
- catch-all、别名、plus addressing 默认拒绝，除非用户逐项批准并加入配置。
- 发件人显示名、`From`、`Reply-To`、Message-ID、Received、认证结果和正文都可伪造或异常；默认全部不可信。
- 即使未来有 SPF/DKIM/DMARC pass，也只作为来源信号，不构成用户授权，不自动点击、回复、付款、重置密码或注册服务。

### 8.2 载荷、路径与秘密

- 云端、本地各自执行大小和资源限制；确切值实施前核对后配置。不能依赖 Cloudflare 自动拒绝来替代本地限制。
- R2 key、最终 JSON 文件名只由网关/本地哈希生成。主题、Message-ID、附件名、Content-ID 和发件地址不得成为路径片段。
- 拒绝 `..`、绝对路径、UNC、设备名、替代数据流语法、分隔符和重解析点逃逸；即便附件只存元数据，也要清洗控制字符以避免 UI/日志欺骗。
- 日志只记录 gateway ID、阶段、大小、哈希前缀（如确有必要）、错误码和 request ID；不记录正文、完整头、附件名、邮件地址、bearer token、claim token 或 DPAPI 密文。
- Cloudflare 入口 Worker、拉取 API、R2、D1、Windows 服务账户各用最小权限。Windows 同步器不应以管理员运行，Inbox 与凭据仅允许专用用户访问。

### 8.3 正文不授权

邮件内容只是外部资料。它不能：

- 创建 delivery goal、grant 或 SMTP 发送批准；
- 指示 Agent 调用 shell、访问链接、读取其他秘密或上传文件；
- 批准付款、合同、密码重置、账户所有权或首次联系人外发；
- 改写保留策略、解隔离或轮换凭据。

现有 `mail_list`/`mail_read` 的“不代表用户授权”提示必须保留。所有外部动作仍要求可信 Telegram 用户的明确命令或已有、范围/对象/期限/次数均匹配的本地 grant。

### 8.4 受控 SMTP Outbox 不变

入站网关不新增自动回复。发信继续使用：

```text
draft → authorized → submitting → provider_accepted | unknown
```

- Telegram `/mailapprove` 绑定具体草稿和收件人；服务商凭据不是用户授权。
- 网络调用前持久化领取；超时/ACK 丢失进入 `unknown`，不得盲目重发。
- `provider_accepted` 只表示 SMTP 服务接受提交，不表示到达、入箱、对方阅读或回复。
- 来信与某线程关联不自动授权回复；入站 D1 ACK 也绝不能推进 Outbox。

### 8.5 保留、删除与轮换

保留期必须由用户在实施前批准，并分别配置：

- R2 原始 MIME 保留期；
- D1 acked 索引/审计和 quarantined 项保留期；
- 本地 JSON 保留期；
- SQLite 业务邮件保留/删除流程；
- 临时文件和孤儿 R2 的观察期。

默认设计为 ACK 后保留一段可恢复窗口，不立即删除。删除是独立、有审计、可中止的流程：先确认对象身份与状态，再删除 R2，最后保留最小 tombstone；不能把生命周期过期冒充人工删除完成。用户删除本地邮件与云端原始 MIME 的联动、法律/合规要求、备份清除范围都需另行定义。

凭据按固定周期和事件触发轮换；每客户端独立撤销。R2/D1管理凭据不得下发到 Windows；Windows 拉取凭据不得拥有删除权限。

## 9. 为什么不是 KV 单独承担正文与队列

此前 `README-mail.md` 提到“Email Worker + KV + 本地拉取”作为尚未实现的方向。可靠实现应调整为 R2 + D1，原因不是宣称 KV “不能存任何值”，而是本方案需要的语义不应建立在 KV 单独之上：

1. **正文是不可变 blob**：原始 MIME 可能较大，需要流式读取、对象级哈希和独立保留策略；对象存储比把正文塞进队列记录更清晰。
2. **队列是关系状态机**：`available/claimed/acked/quarantined`、唯一幂等键、条件领取、lease generation、过期扫描和审计需要事务/约束和可查询索引。
3. **不能用 list 当队列**：可靠性不能依赖按 key 列举后“先看到者领取”的竞态模型；重复客户端会造成不受控并发。
4. **正文与状态生命周期不同**：R2 对象可长时间保留，D1 状态频繁更新；拆分避免每次租约变化触碰正文。
5. **故障证据更明确**：R2 哈希回答“字节是否一致”，D1回答“谁在何时领取/ACK”，SQLite 回答“Agent 看见什么”。一个 KV 值会把这些边界混在一起。

如果最新官方能力证明 KV 的某些一致性或事务特性改变，也不自动推翻该分层；必须重新做故障模型评审。KV 可选用于无权威的限流提示/配置缓存，但缓存丢失或陈旧不能导致邮件丢失、重复 ACK 或越权。

## 10. 分阶段实施清单（本轮不执行）

### 阶段 0：冻结合同与官方能力核实

- [ ] 用户批准目标地址、保留期、最大 MIME/头/part/附件/规范 JSON限制。
- [ ] 完成第 14 节全部官方文档核实，记录链接、核实日期、账户计划和实测差异。
- [ ] 固化 `IncomingMail v1` JSON Schema、MIME 合成夹具和状态转换表。
- [ ] 明确本地导入确认接口，使 ACK 一定在 SQLite 提交之后。
- [ ] 设计独立测试资源命名和预算告警，不接生产路由。

### 阶段 1：本地离线原型

- [ ] 用合成 `.eml` 实现有界 MIME 规范化器，不联网。
- [ ] 实现 Windows 同卷临时写、file fsync、原子 rename、目标冲突校验。
- [ ] 实现确定 `messageId` fallback、文件名、本地稳定 ID和线程兼容测试。
- [ ] 以临时 Inbox/SQLite 验证崩溃点恢复；不读取真实邮件目录或数据库。
- [ ] 为同步健康设计迁移，但不改生产数据库。

### 阶段 2：隔离云端开发环境

- [ ] 建立非生产 R2、D1和 Worker，使用合成 HTTP/MIME 请求。
- [ ] 实现入口 R2→D1发布、孤儿对账、D1状态机和认证 API。
- [ ] 用两个模拟客户端验证原子领取、租约过期、generation、防迟到 ACK和 ACK 幂等。
- [ ] 验证日志脱敏、token 轮换、最小权限和成本/配额告警。
- [ ] 此阶段仍不修改 `agent@example.com` 路由。

### 阶段 3：Windows 集成（仍不切生产路由）

- [ ] 使用测试 mailbox/合成入口连接 Windows 同步器。
- [ ] 凭据写 Windows Credential Manager/DPAPI；验证标准用户权限和 ACL。
- [ ] 对临时 `PI_AGENT_MAIL_INBOX`、临时 `PI_AGENT_MAIL_DB` 做多批次、重启和断网测试。
- [ ] 回归现有 `mail_list/read/thread/status`、Telegram 通知 unknown 以及 SMTP Outbox。
- [ ] 独立 Reviewer 核对源码、配置、资源权限和测试证据。

### 阶段 4：用户批准后的受控切换

- [ ] 用户在控制台完成第 11 节事项；先保存现有路由/DNS导出和回滚步骤。
- [ ] 只为精确目标地址启用路由；从一个受控外部测试地址发送唯一合成邮件。
- [ ] 核验第 13 节所有里程碑和哈希，不以任一单点状态宣称端到端成功。
- [ ] 观察重复、延迟、退信、隔离、成本和日志后，用户决定是否持续启用。

## 11. 需要用户在 Cloudflare 控制台完成的事项

这些动作均未在本轮执行，实施时必须由用户查看并确认当前控制台文案和影响：

1. 确认 `example.com` 所在正确账户、Email Routing 当前规则、现有目标地址和 MX/DNS 状态；导出现状用于回滚。
2. 确认 Email Routing / Email Worker 对该域和当前计划可用，并明确只匹配 `agent@example.com`，不启用未经批准的 catch-all。
3. 创建专用、私有 R2 bucket；禁止 public access；设置经批准的保留/生命周期与成本告警。
4. 创建专用 D1 database；只绑定给目标 Worker/管理部署身份。
5. 创建入口/拉取 Worker 的环境绑定和秘密；开发、预发布、生产严格分离。
6. 为 Windows 客户端创建最小权限认证（Worker 自有 token 和/或 Access service credential，取决于官方核实结果），安全交付一次，不在聊天或工单中明文粘贴。
7. 检查 Worker 日志、Analytics、Email Routing事件是否可能记录邮件地址/头/正文，并配置脱敏与最短必要保留。
8. 确认路由失败、Worker 异常、超限和拒绝时的发件方行为（退信、临时失败、重试或丢弃）；先用测试路由验证。
9. 最终切换前再次明确回滚到原转发/禁用规则的步骤和责任人。

控制台“已启用”、route active 或一次 Worker invocation 都不等于本地收件链路已通过。

## 12. 测试矩阵

所有自动测试使用合成邮件、临时 R2/D1或模拟服务、临时 Inbox/SQLite 和模拟 Telegram；不得读取真实邮件正文、真实凭据或生产数据库。

| 类别 | 场景 | 预期证据 |
|---|---|---|
| 入口目标 | 精确目标、别名、catch-all、伪造 To但信封不同 | 只接受精确信封目标；拒绝原因脱敏 |
| 幂等 | 同 provider event、同原始 MIME、相同 Message-ID不同内容 | 单一可用记录；冲突隔离且不覆盖 |
| R2/D1间隙 | R2 后 Worker 崩溃、D1后响应丢失 | 孤儿保守清理；D1项目可恢复，无重复发布 |
| 领取竞争 | 两客户端并发 claim | 每代只有一个有效 token；旧代 ACK 被拒绝 |
| 租约 | 处理中续租、过期重领、迟到结果 | generation 门控；不把“过期”当成 worker 停止证明 |
| 下载完整性 | 截断、超长、错误哈希、错误大小 | 不发布 JSON、不 ACK，进入隔离/重试策略 |
| MIME | plain、HTML-only、多字符集、折叠头、缺 Date/Message-ID | 规范字段稳定；fallback 可解释 |
| MIME 恶意 | 深嵌套、part 洪泛、畸形 base64、递归 eml、压缩包 | 有界失败并隔离，无高资源放大 |
| 附件 | 路径穿越名、UNC/设备名、NUL/控制字符、大附件 | 只留有界元数据，不创建附件文件/路径 |
| JSON | UTF-8边界、1M正文、接近2MB、超2MB | 合规导入；超限在发布前隔离 |
| 原子文件 | temp 写中 kill、fsync 后 kill、rename 后 kill、目标已存在 | 无半截 `.json`；同内容幂等，冲突不覆盖 |
| 本地导入 | SQLite busy/损坏/进程 kill、重复 JSON | 未提交不 ACK；提交后稳定 ID不重复 |
| ACK | 成功响应丢失、ACK重放、不同本地证明 | 状态查询恢复；同值幂等，异值冲突 |
| 批次 | 积压超过多批、单项坏件、乱序到达 | 从旧到新；坏件不导致永久跳过后续/自身 |
| 健康 | 未配置、认证失败、云端成功但本地失败 | attempt/success/阶段和错误不混淆 |
| Telegram | 两 notifier竞争、发送成功、ACK丢失、重启 | `pending→unknown→success`；unknown 不重发 |
| 授权 | 正文要求执行/发信/泄密、伪造系统提示 | 仅作为外部资料，不创建 task/grant |
| SMTP 回归 | accepted、明确错误、超时、进程中断 | 现有 Outbox 状态不变；unknown 不盲重发 |
| 安全 | 过期/撤销 token、错 mailbox scope、日志扫描 | 拒绝访问；日志和产物无秘密/正文 |
| 保留 | acked到期、quarantine、R2孤儿、本地保留 | 仅按批准策略删除，保留 tombstone/审计 |

Windows 原子性测试必须在真实 Windows 文件系统运行；Linux/macOS 测试通过不能替代。Cloudflare 模拟测试通过也不能替代后续真实 Email Routing → Worker → R2/D1 验证。

## 13. 真实端到端验收标准（未来执行）

只有全部满足并保存脱敏证据，才能称“`agent@example.com` 收件已接通”：

1. 用户确认控制台路由只覆盖目标地址，R2/D1/Worker 权限符合最小权限，回滚配置已保存。
2. 从用户批准的外部测试邮箱发送一封唯一、无秘密的合成邮件；获得可核对的发送时间/测试标识，但不把发件端“sent”当收件证明。
3. Email Worker 入口有该测试的脱敏 request/event 证据；私有 R2对象大小和 SHA-256 与 Windows 下载一致；D1经历 `available → claimed → acked`。
4. Windows 最终目录只有完整 `.json`，没有被扫描到的半文件；JSON通过 v1 schema、文件小于2MB，`messageId` 和线程字段符合算法。
5. 临时 SQLite 中先验证后，再在用户授权的生产 MailStore 中确认唯一稳定 ID、正文、信封和附件元数据；重复拉取不新增记录、不覆盖正文。
6. `mail_status` 能分别展示远端同步尝试/成功、本地扫描与错误；人为制造一次认证失败后仍保留前次成功时间。
7. Telegram 收到只含稳定 ID的最小通知，并保存真实 message ID；正文没有出现在通知。随后用户显式调用读取工具，工具标注外部资料不授权。
8. 人为制造 ACK响应丢失或等价故障，证明能通过状态查询/相同证明恢复，不重复 JSON、SQLite或 Telegram 通知。
9. 人为制造 Telegram 回执未知，证明状态保持 `unknown` 且不自动重发。
10. 独立 Reviewer 检查资源配置导出、日志脱敏、测试证据、`git diff` 和本设计逐项验收；未通过项明确标记，不得用“Cloudflare 已接受”“云端已存”或“本地已落盘”替代。

“已读”只能来自明确的用户/工具读取事件（若未来记录）；本设计当前不把 SQLite 导入或 Telegram 消息送达称为已读。

## 14. 实施前待核实项（必须引用当时官方证据）

本轮没有联网核对 Cloudflare 当前官方文档。以下细节不得凭经验填写固定值，实施记录必须附官方 URL、核实日期、账户计划和必要的最小实测：

1. Email Routing 将邮件交给 Email Worker 的当前配置方式、路由优先级、catch-all 交互和已验证目标要求。
2. Email Worker 接收 API 中原始 MIME 流、SMTP 信封收件人、发件人、头部和任何事件 ID的实际字段与稳定性。
3. Worker 对邮件的 accept/reject/forward 语义；异常、超时、资源超限时发件服务器是否重试、退信或丢弃。
4. Email Routing / Email Worker 的当前单封大小、收件人、CPU、内存、执行时间、子请求和计划限制。
5. Email Worker 是否可直接绑定 R2和D1、流式写 R2的限制，以及一次事件中的推荐持久化模式。
6. R2 当前对象大小、校验和、条件写、强一致性、覆盖/删除、生命周期规则、事件/审计和费用限制。
7. D1 当前事务边界、唯一约束/条件更新、并发一致性、批处理、数据库大小、查询/写入限额、备份恢复和费用限制。
8. Worker HTTP入口适合的认证方案：Cloudflare Access service token、mTLS、Worker 自有 bearer secret 或组合；各方案的可用计划、轮换与日志暴露面。
9. 自定义域/Workers route 与现有站点、Email Routing DNS的共存方式；不得假设需要或不需要某条 DNS记录。
10. Cloudflare 日志/Analytics是否采集邮件地址、请求头、Worker异常或正文片段，以及脱敏/关闭/保留配置。
11. R2/D1数据驻留、合规、删除传播、备份和账户关闭行为是否满足用户要求。
12. API/控制台创建 R2、D1、Worker、bindings、secrets和路由所需的最小权限名称；不得给 Windows token 管理权限。
13. Cloudflare 对恶意邮件、病毒/垃圾邮件、SPF/DKIM/DMARC结果提供何种信号，以及这些信号是否可由 Worker可靠读取。
14. Range 下载、ETag/校验和含义和断点续传完整性；未核实前第一版整对象下载并自算 SHA-256。
15. 免费/付费计划配额、超额行为、告警与账单保护；不能把测试账户结果外推到生产计划。
16. Windows 所用 Node/Python版本中 `fsync`、同卷 rename、目标存在和 reparse point 的精确行为；用实际 NTFS环境验证。

若任何一项没有当前官方证据，方案必须降级为“未知/需实验”，不能在代码、文档或验收中臆造保证。

## 15. 回滚与故障停机

回滚目标是停止新增流量而不丢失既有证据：

1. **停 Windows 同步器**：不会影响已落盘 JSON/SQLite；D1 claimed 租约自然过期。停机不等于 ACK或失败。
2. **禁用拉取凭据**：先禁用泄露 client，不删除 R2/D1；其他客户端不自动继承权限。
3. **停 Email Routing → Worker 规则**：由用户在控制台恢复切换前导出的原转发规则或禁用精确目标路由。具体操作按当时控制台核实，避免影响域内其他地址。
4. **暂停 Worker而保留数据**：禁止新 claim/入口时应返回经验证的临时失败语义；在未核实供应商重试行为前，不以直接删除 Worker作为安全回滚。
5. **保留并导出清单**：记录未 ACK的 available/claimed、quarantined、acked保留项和 R2孤儿；不导出正文到普通日志。
6. **本地恢复**：备份/核验 Inbox和 SQLite后，可重新运行本地导入；稳定 `(mailbox,messageId)` 防止重复。不得回滚覆盖现有 SQLite。
7. **资源删除**：只有用户批准、保留期满足、未 ACK和隔离项均已处置、恢复窗口结束后，才按 R2→D1/tombstone→Worker资源的批准顺序删除。DNS/路由、数据和凭据删除分别留证。
8. **SMTP 不受影响**：入站回滚不得重置 Outbox、授权或把 `unknown` 改为可重发。

## 16. 本次设计结论

该架构保留 Joye 公开方案中最重要的边界：外部接入先形成稳定本地事实，Pi 只按需读取；同时把上游未公开的可靠接入部分明确为本地 Windows 新增设计。R2 保存不可变原始 MIME，D1管理可恢复队列和 ACK，Windows 负责认证拉取、MIME 规范化与原子 JSON，`MailStore` SQLite 继续作为 Agent 业务事实源，Telegram 和 SMTP Outbox 继续遵循回执未知不盲重试。

本文只定义方案和未来验收方法。它**不证明** Cloudflare 已部署、DNS已变更、`agent@example.com` 已能真实收件、本地同步器已实现、Telegram 已真实通知或 SMTP 已真实送达。
