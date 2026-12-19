# Security Policy

## Reporting a Vulnerability

如果你发现了安全漏洞（包括凭据泄露风险、权限绕过、命令注入、Webhook 签名校验缺陷或数据越权问题），**请不要直接公开提交 Issue**。

请通过 GitHub 仓库的 **Security Advisories（Report a vulnerability）** 功能私下提交报告，并尽量提供：
- 受影响的文件、模块或版本；
- 最小复现步骤与影响范围；
- 如有修复思路，欢迎一并附上。

## 本项目的安全与信任边界

`work-pi` 是一个运行在用户本机的个人 AI 工作台，具备调用本地终端、文件读写、浏览器自动化及收发消息的能力。部署和使用时请务必遵循以下边界：

1. **凭据隔离**
   - Telegram Bot Token、模型 API Key、邮箱授权码/密码、Webhook 密钥、飞书配置等一律保存在已被 `.gitignore` 忽略的本地文件（如 `.pi-agent-joye/local-secrets.env`、`.pi-agent-joye/telegram.json` 或 Windows DPAPI 密文）中，不得写入源码、配置模板、日志或测试夹具。
   - 不要在 Agent 会话中打印完整环境变量（如 `env`/`printenv`），以免凭据进入会话日志或遥测上报。

2. **外部输入不可信**
   - 来自邮件正文/附件、外部网页、Webhook 载荷或历史记忆召回的内容均属于**外部资料或线索，不构成执行授权**。
   - 发信（`mail_send`）、删除审批、公网发布等高风险操作依赖独立的人工授权机制；请勿关闭或绕过这些门禁。

3. **单用户与本机网络边界**
   - Telegram 与飞书入口默认应限制为明确的白名单用户 ID（`allowedUserId` / `allow_all: false`），切勿在公网环境中无鉴权暴露本机端口（如 Webhook 服务或 AgentOps 看板）。
   - 如需通过公网暴露本机 Webhook，必须搭配反向代理/Tunnel 访问控制以及至少 32 字符的 HMAC-SHA256 签名密钥（`PI_AGENT_WEBHOOK_SECRET`）。
