---
name: agent-identity-auth
description: "使用 Agent 独立身份（专属域名邮箱、DPAPI 本机 TOTP、ego-browser 持久化 Profile 与服务账号台账）完成已授权的网站注册、登录验证、凭据登记与异步邮件跟进，严格区分自动闭环与人工 handOff 边界。"
---

# Agent 持续身份与认证闭环（Identity & Auth）

## 1. 启动前自检

调用 `computer_use_capabilities(task_kind="account-auth")` 核对：
- `ego-browser` 是否就绪；
- Agent 邮箱收信（`mail_status`）是否在线；
- 是否已有对应的本机 DPAPI TOTP 标签（`totpLabels`）；
- `service_account_list` 中是否已存在同名服务账号，避免重复注册。

## 2. 自动闭环 vs 人工 `handOff` 硬边界

在用户**已明确委托**的网站注册/登录任务中：

| 场景 | 处理方式 |
|---|---|
| 常规用户协议 / 隐私条款复选框、Cookie 横幅 | **自动勾选通过**（涉及付费、自动续费、扣款或高危第三方写权限时拦截） |
| 发往 Agent 专属邮箱的注册/登录验证码或同源验证链接 | **自动闭环**：触发发送后记下时间戳 → `mail_list(match.since=..., wait_seconds=90)` → `mail_read` 提取验证码 → 核对与本次站点一致后回填提交 |
| 已录入本机 DPAPI 的标准 TOTP 6 位码 | **自动闭环**：通过 `totp-credential.py code --label <label> --out <tmp>` 写入 600 临时文件，由 ego 脚本读取填入并立刻删除临时文件，禁止把码打印到聊天或日志 |
| 个人密码、短信/扫码/硬件 MFA、图形或滑块 CAPTCHA、付款、实名认证 | **强制 `handOff`**：调用 `task.handOff()` 在原页面等待用户处理，绝不在聊天索要密码或绕过 CAPTCHA；用户交还后由 `EgoLifecycle` 唤醒或经 `listTaskSpaces` 核对原 ID 继续 |

## 3. 注册/认证后的收尾闭环

1. **回写服务账号台账**：注册或更新认证后，调用 `service_account_register` 登记 `service`、`label`、`credential_ref`（仅 `env:` / `file:` / `dpapi:` / `none`，**严禁写入任何密钥/密码明文**）及 `expires_at`（如有），纳入后台主动到期巡检。
2. **结果脱敏回报**：Telegram 只回报注册/登录结果与账号服务名，不回传验证码正文、TOTP 码或凭据路径细节。
3. **异步跟进**：若外部服务需要等待审核回复或人工跟进，调用 `mail_followup_create` 绑定稳定邮件 ID 与跟进时间；收到审核邮件后先核对正文，确需回复时走 `mail_draft_create` → `/maildraft` → `/mailapprove` → `mail_send` 受控门禁。
