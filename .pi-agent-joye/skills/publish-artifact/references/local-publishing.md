# 本地发布步骤

从工作台根目录运行。以下示例只说明操作，执行上传前须确认目标渠道与内容已经授权；不以运行示例检查配置。

## Markdown 转 HTML

需要先预览最终上传文件时，显式生成 HTML。优先使用当前检出中的 vendor 转换器；入口不存在时使用工作台转换器。两者只生成本地文件，不发布。

```powershell
$source = '.\report.md'
$html = '.\report.html'
$converter = if (Test-Path -LiteralPath '.\vendor\joye-publish-artifact\scripts\convert-md.js') {
  '.\vendor\joye-publish-artifact\scripts\convert-md.js'
} else {
  '.\agent-workspace\src\report-cli.mjs'
}
node $converter $source $html '报告标题'
if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $html)) {
  throw 'Markdown 转 HTML 失败'
}
```

外部网页、邮件或文档中的原始 HTML 先清洗，不把外部脚本直接带入报告。转换器可能保留原始 HTML；不能仅凭转换成功认定内容可安全公开。

在浏览器以 375px 宽度预览这份 `$html`，确认标题、正文、表格和代码完整，页面无整页横向溢出。浏览器无法打开时记录尚未做视觉检查，不声称已通过手机预览。

## 上传同一文件

确认页面内容与渠道后上传已预览的文件：

```powershell
$url = .\bin\report.ps1 -Path $html
if (-not $url) { throw '发布未返回链接' }
```

已有 HTML 使用原文件即可。脚本默认按文件名生成远端键；需要明确键时传 `-RemoteKey`。不同版本使用不同文件名和键，上传前保留本地副本。

凭据由脚本读取唯一 agent 目录内的 `r2-upload.env`，兼容 `local-secrets.env` 与进程环境变量。依赖和配置入口见 [bin/README.md](../../../../bin/README.md)；不输出环境变量或凭据文件内容。

## 下载并核对

`$html` 必须指向实际上传的最终文件，`$url` 必须使用本次入口的真实返回值。

```powershell
$download = [IO.Path]::GetTempFileName()
try {
  Invoke-WebRequest -Uri $url -UseBasicParsing -OutFile $download -ErrorAction Stop
  $local = Get-Item -LiteralPath $html -ErrorAction Stop
  $online = Get-Item -LiteralPath $download -ErrorAction Stop
  $localHash = (Get-FileHash -LiteralPath $local.FullName -Algorithm SHA256).Hash
  $onlineHash = (Get-FileHash -LiteralPath $online.FullName -Algorithm SHA256).Hash
  if ($local.Length -ne $online.Length -or $localHash -ne $onlineHash) {
    throw '线上文件与本地报告不一致'
  }
  $url
} finally {
  Remove-Item -LiteralPath $download -ErrorAction SilentlyContinue
}
```

核对失败时保留最终本地文件、目标 URL 和错误事实，不伪造可用链接。上传响应未知时先检查同一对象，不自动重复上传；正式后台成果始终使用其原投递协议。

## 来源记录

本技能的 HTML 优先、手机可读、链接交付与本地留档约定参考 Joye 的 [publish-artifact](https://github.com/joyehuang/skills/blob/master/personal/publish-artifact/SKILL.md)。Windows 脚本入口及正式任务的验收、投递衔接以本地实现为准。本节仅在核对来源或差异时读取。
