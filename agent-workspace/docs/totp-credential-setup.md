# TOTP 第二因素凭据（本机，DPAPI 加密）

2026-12-03 新增。解决「每次用 ego 登录账号都要用户手动点验证码」的问题：把标准
TOTP（Google Authenticator / Microsoft Authenticator 那类 6 位码）的密钥一次性存进
本机，由主 Pi 在浏览器登录时代填。**短信验证码、手机端「点一下确认」无法自动收**，
需要账号侧改成 TOTP，或保存一次性备份码。

## 边界与代价

- 密钥明文只在 `init` 输入时存在于内存；落盘的是 Windows DPAPI 密文，只有当前
  Windows 用户能解密。目录已在 `.gitignore` 中排除。
- 这等于授权主 Pi 在用户不看着时也能完成该账号的登录。删除凭据即可失效：
  `delete`。删掉后账号侧 TOTP 仍然有效，只是主 Pi 不能再自动算码。
- 脚本只负责「算码 + 存密钥」，不做任何网络请求；账号登录、页面填写仍由 ego 完成。
- 人机验证（CAPTCHA / 「确认是本人」交互挑战）**不能**由此自动通过：不接入第三方
  打码服务，也不绕过。能做的只是减少触发（见下）和出现时 `handOff` 让用户点一次。

## 安装与一次性录入

用户在本机终端自行执行，密钥输入不显示、也不会经过聊天：

```powershell
& "C:/Program Files/Python312/python.exe" <WORK_PI_ROOT>/agent-workspace/scripts/totp-credential.py init --label gmail-main
```

可直接粘贴 `otpauth://totp/...` URI（含 secret/digits/period/algorithm），也可只粘
base32 密钥。`--issuer` / `--account` 只用于备注。已存在时不会覆盖，确需覆盖加
`--force`。

检查、删除：

```powershell
... totp-credential.py status --label gmail-main
... totp-credential.py delete --label gmail-main
... totp-credential.py verify        # RFC 6238 自检
```

账号侧怎么拿到密钥：Google 账号 → 安全性 → 两步验证 → 添加「身份验证器」，出现的
二维码下方有「无法扫描？」可显示密钥；或用已有 Authenticator 的「转移账号」导出。
如果把手机确认也保留，Google 可能优先弹手机确认，需要在登录时选择「使用验证器」。

## 主 Pi 在 ego 登录时怎么用

避免把码打印到会话输出。先把码写入临时文件（权限 600），由 ego 脚本读取并直接
填入页面，填完在同一个脚本里删除文件：

```bash
python <WORK_PI_ROOT>/agent-workspace/scripts/totp-credential.py code \
  --label gmail-main --out <WORK_PI_ROOT>/.pi-agent-joye/tmp/totp-code.txt
```

```js
const fs = await import("node:fs/promises");
const code = (await fs.readFile("<WORK_PI_ROOT>/.pi-agent-joye/tmp/totp-code.txt", "utf8")).trim();
await page.fill("@输入框ref", code);
await fs.unlink("<WORK_PI_ROOT>/.pi-agent-joye/tmp/totp-code.txt");
```

注意：码 30 秒过期，写文件和填表要在同一轮尽快完成；填错或过期时重新算一次，
不要复用旧码。若页面显示的是「手机点确认 / 短信」，说明该登录没有走 TOTP，仍按
`handOff` 处理。

## 减少验证触发（与人机验证）

- 固定使用同一个 ego 配置（当前为 `Profile 1`），登录时勾选「不再在此设备询问」。
  会话 cookie 在同一配置内跨 TaskSpace 共享，不要清理整个配置的 cookie。
- 同一账号长期在同一配置、同一出口 IP 使用，风控评分更稳定，人机验证更少。
- 出现图形/滑块/「确认是本人」时仍走 ego `handOff`：这是账号侧的人机挑战，不是
  TOTP，不能在本地算出来。用户在原页面点一次后，后续会话通常可复用。

## 验证记录

- `verify`：RFC 6238 附录 B 的 SHA1 六组测试向量全部通过。
- 临时目录端到端：init → status → code（59 秒处得 `287082`，与 8 位向量的低 6 位
  一致）→ `--out` 落盘 → 检查凭据 JSON 不含明文密钥 → delete，均符合预期。
- 未验证：真实 Google 账号的完整登录流程（需要用户先完成一次 `init` 并提供账号）。
