# 手机报告与页面交付

参考 Joye 的 [publish-artifact 工作流](https://github.com/joyehuang/skills/blob/master/personal/publish-artifact/SKILL.md)。转换器、发布适配及 Windows 入口为本地实现；未将原作者公开配置仓库描述为完整产品源码。

新报告使用 delivery_goal_create 的 report_format=mobile-html，默认文件名 report.html。执行者在验收前调用 src/mobile-report.mjs 转换 Markdown，并将最终 HTML 列入当前 run 产物。模板支持标题、列表、链接、代码及宽表；375px 与桌面真实浏览器验证无整页溢出，宽表与长代码内部滚动。验收之后发布器不转换或重写正文。

产物偏好统一放在 [任务 workflow](../../.pi-agent-joye/skills/work-pi-delegation/SKILL.md)，发布操作放在 [publish-artifact](../../.pi-agent-joye/skills/publish-artifact/SKILL.md)，不在协调提示中重复分类规则。默认 HTML、手机可读、R2 链接及本地留档沿用 Joye 的偏好。

2026-10-23 的 HTML 附件方案属于历史选择；当前用户要求对齐 Joye 的 R2 链接交付。现有 R2 配置和 `bin/report.ps1` 为快捷发布入口。正式目标新增 R2 S3 签名适配，仍沿原页面发布和消息回执协议。没有授权渠道或成果须私密交付时，保留相应附件/私密渠道。

R2 渠道在唯一 agent 目录的本地 `page-publishing.json` 中登记，不含密钥：

```json
{"destinations":[{"destination":"reports","visibility":"public","authorized":true,"transport":"r2"}]}
```

R2 适配读取同目录 `r2-upload.env`，缺项兼容 `local-secrets.env`，进程环境变量优先，与既有 Windows 快捷发布入口一致。使用 `R2_ACCOUNT_ID`、`R2_ACCESS_KEY_ID`、`R2_SECRET_ACCESS_KEY`、`R2_BUCKET`、`R2_PUBLIC_BASE`；不把凭据保存到发布账本或产物。公开地址不能配置为 private。正式目标填写 `page_delivery={destination:"reports",visibility:"public"}` 后，验收通过才进行 SigV4 条件 PUT，公开 GET 不携带签名或上传凭据。条件写入参考 [R2 S3 API](https://developers.cloudflare.com/r2/api/s3/api/)。

可选 page_delivery 必须明确 destination 和 private/public，并与 agent 目录 page-publishing.json 中 authorized=true 的渠道一致。只有已配置且用户明确授权的目标才允许填写；不默认公开私密任务。配置格式示意（地址为占位，不是已部署服务）：

```json
{"destinations":[{"destination":"reports","visibility":"private","authorized":true,
"uploadBaseUrl":"https://upload.example.test/reports/","viewBaseUrl":"https://reports.example.test/reports/"}]}
```

适配器契约是 HTTPS 条件 PUT：对象键为 goal/run/内容SHA256.html，If-None-Match 为 *，正文恰为已验收字节。可选 bearerToken 与 readBearerToken 只从本地配置读取，不写入源码或诊断。服务须支持该条件写入和按相同地址 GET 原始 HTML 字节；现有服务需另行验证或增加薄适配，不能假设任意托管服务都接受此接口。

page_publications 保存固定目标、对象键、上传意图及状态。上传回执未知时只 GET 同一对象对账，不自动再次 PUT。明确拒绝才允许显式重试。线上类型、大小和哈希通过后，每次核对生成独立不可变 page_verifications 证明；并发观察不会撤销已用于真实消息的证明。

页面发布、线上内容核对、Telegram 消息送达分别记账。只有对应当前 run 的核对证明以及真实私聊消息回执，才可 confirmDelivery。Telegram 成功/拒绝字段缺失或异常时保留 unknown，不盲目重发。HTML 附件仍走原文件投递协议，历史文本摘要目标保持原契约。
