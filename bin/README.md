# bin — 报告发布

一条命令把 Markdown 报告变成手机可读的网页，上传 Cloudflare R2，返回可点击链接。默认转换与上传直接复用 Joye 原脚本，Windows 入口只处理路径、凭据和留档；来源与适配见 [上游说明](../vendor/joye-publish-artifact/README.md)。

## 一次性准备

1. 安装 rclone（已装可跳过）：

   ```powershell
   winget install Rclone.Rclone
   ```

2. 安装 Joye 转换器依赖：在 `vendor/joye-publish-artifact/scripts` 运行 `npm ci --ignore-scripts`；安装 Git for Windows。

3. 开通 Cloudflare R2：<https://dash.cloudflare.com/sign-up>
   - 建一个桶，例如 `work-pi-reports`
   - 桶设置里启用 Public access（拿到 `https://pub-xxxx.r2.dev`）
   - 创建 R2 API Token，权限选 Object Read & Write，只授予该桶
   - 记下 Account ID、Access Key ID、Secret Access Key

4. 把五个值写进 `.pi-agent-joye/r2-upload.env`（该文件已被 git 忽略）：

   ```
   R2_ACCOUNT_ID=...
   R2_ACCESS_KEY_ID=...
   R2_SECRET_ACCESS_KEY=...
   R2_BUCKET=work-pi-reports
   R2_PUBLIC_BASE=https://pub-xxxx.r2.dev
   ```

## 用法

```powershell
# Markdown 报告：转 HTML → 上传 → 打印链接
.\bin\report.ps1 我的报告.md --title "标题"

# 博客风（作者 blog-style-html）：主题切换、滚动动画、单栏阅读
.\bin\report.ps1 我的报告.md -Style blog

# 终端风幻灯片（作者 terminal-slide-deck）：键盘/触摸翻页、全屏
.\bin\report.ps1 我的报告.md -Style deck

# 已经是 HTML：直接传
.\bin\report.ps1 页面.html

# 图片/PDF 之类：当附件传
.\bin\report.ps1 截图.png
```

输出就是一行 https 链接，手机点开即可阅读。

`-Style` 三档：

| 值 | 外观 | 适用 |
|---|---|---|
| `report`（默认） | 900px 单栏、无脚本、表头吸顶 | 日常报告、任务交付 |
| `blog` | 博客风、深浅色切换、滚动淡入、页头署名 | 长文、笔记、对外文章 |
| `deck` | 青黑终端风、翻页/全屏、进度条 | 汇报、演示 |

`deck` 的分页规则：用一行 `---` 分隔幻灯片；不写 `---` 时按二级标题（`##`）自动分节。`blog` / `deck` 也可以用 `-SiteName "名称"` 改页头署名（默认 `Work Pi`）。

## 行为约定

- **报告默认 HTML**：md/txt 自动转成带手机适配的独立页面，不发 md 附件、不发裸路径。
- **本地留档**：上传后在 `artifacts/YYYY-MM-DD/` 留一份，上传不替代本地副本。
- **上传失败不返回链接**：rclone 失败就直接报错，不返回成功链接。
- **凭据不落第二处**：用 rclone 环境变量方式配置，不写 `rclone.conf`。

## 手机适配要求

默认转换器为 Joye 的 `vendor/joye-publish-artifact/scripts/convert-md.js`；blog/deck 使用本地 `agent-workspace/src/report-cli.mjs`。模板包含：

- 完整 HTML 文档 + `width=device-width` viewport
- 宽表格包在可横向滚动的容器里，不撑破页面
- 暗色模式、16px 正文、安全区内边距

`mobileHtmlProblem()` 会检查这些条件；有表格没被包住时直接判不合格。
`blog` / `deck` 带固定引擎脚本，页面用 `<meta name="generator" content="work-pi-template:…">` 标记来源，校验器只对这类页面放行脚本；blog/deck 正文里的原始 HTML 仍一律转义。

默认 report 保留上游原始 HTML 行为；本地 blog/deck 继续转义正文。已有 HTML 和其他文件直接上传。rclone 成功只说明上传命令成功，脚本不检查公开地址可读性，也不将任务标为 delivered。正式任务的页面发布协议仍独立。

离线验证：`powershell -NoProfile -ExecutionPolicy Bypass -File bin/tests/publish-adapter.ps1`。使用独立临时工作区、虚拟凭据与模拟 rclone，不发布真实文件。
