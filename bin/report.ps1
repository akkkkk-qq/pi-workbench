# report.ps1 — 一条命令：Markdown/文本 → 手机友好 HTML → 上传 R2 → 打印可点击链接。
#
# 用法：
#   .\bin\report.ps1 我的报告.md
#   .\bin\report.ps1 我的报告.md --title "标题"
#   .\bin\report.ps1 我的报告.md -Style blog   # 博客风（主题切换 + 滚动动画）
#   .\bin\report.ps1 我的报告.md -Style deck   # 终端风幻灯片（键盘/触摸翻页）
#   .\bin\report.ps1 已有页面.html
#   .\bin\report.ps1 截图.png            # 非 HTML 当附件上传
#
# 约定（来自作者的用户固定偏好）：
# - 报告默认出 HTML，给可点击的 https 链接，不发 md 附件、不发裸路径。
# - 本地产物按日期留在 artifacts/YYYY-MM-DD/ 下，上传不替代本地留存。

param(
  [Parameter(Mandatory = $true)][string]$Path,
  [string]$Title,
  [string]$RemoteKey,
  [ValidateSet('report', 'blog', 'deck')][string]$Style = 'report',
  [string]$SiteName = 'Work Pi'
)

$ErrorActionPreference = 'Stop'

# 本文件必须保持 UTF-8 带 BOM：Windows PowerShell 5.1 会把无 BOM 的 UTF-8 当 ANSI 读，
# 中文注释被解码成乱码后可能破坏后续解析（实测会让变量取值为空）。
$workspace = [System.IO.Path]::GetDirectoryName($PSScriptRoot)
$source = Get-Item -LiteralPath $Path -ErrorAction SilentlyContinue
if (-not $source) { throw "文件不存在：$Path" }
if ($source.PSIsContainer) { throw "这是一个目录，不是文件：$Path" }

$extension = $source.Extension.TrimStart('.').ToLowerInvariant()
$stem = [System.IO.Path]::GetFileNameWithoutExtension($source.Name)
$temporary = $null

try {
  switch ($extension) {
    { $_ -in @('md', 'markdown', 'txt') } {
      $html = Join-Path ([System.IO.Path]::GetTempPath()) "report-$stem-$PID.html"
      $temporary = $html
      $converter = if ($Style -eq 'report') { Join-Path $workspace 'vendor\joye-publish-artifact\scripts\convert-md.js' } else { Join-Path $workspace 'agent-workspace\src\report-cli.mjs' }
      if (-not (Test-Path -LiteralPath $converter)) { throw "找不到转换器：$converter" }
      $node = (Get-Command node.exe -ErrorAction Stop).Source
      $titleArg = if ($Title) { $Title } else { $stem }
      & $node $converter $source.FullName $html $titleArg $Style $SiteName | Out-Null
      if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $html)) { throw 'Markdown 转 HTML 失败' }
      $uploadPath = $html
      if (-not $RemoteKey) { $RemoteKey = if ($Style -eq 'report') { "reports/$stem.html" } else { "reports/$stem-$Style.html" } }
    }
    { $_ -in @('html', 'htm') } {
      if ($Style -ne 'report') { throw "已经是 HTML 文件，-Style 只对 Markdown 源文件生效：$Path" }
      $uploadPath = $source.FullName
      if (-not $RemoteKey) { $RemoteKey = "reports/$($source.Name)" }
    }
    default {
      $uploadPath = $source.FullName
      if (-not $RemoteKey) { $RemoteKey = "artifacts/$($source.Name)" }
    }
  }

  $link = & (Join-Path $PSScriptRoot 'publish.ps1') -Path $uploadPath -RemoteKey $RemoteKey
  if (-not $link) { throw '上传没有返回链接' }

  # 本地留存：上传不等于替代本地副本。
  # 用原文件名存档，不要沿用临时文件名（临时名带进程号，事后很难认）。
  $dateDir = [System.IO.Path]::Combine($workspace, 'artifacts', (Get-Date -Format 'yyyy-MM-dd'))
  New-Item -ItemType Directory -Path $dateDir -Force | Out-Null
  if ($uploadPath -ne $source.FullName) {
    $archiveName = if ($extension -in @('md', 'markdown', 'txt')) { if ($Style -eq 'report') { "$stem.html" } else { "$stem-$Style.html" } } else { $source.Name }
    Copy-Item -LiteralPath $uploadPath -Destination (Join-Path $dateDir $archiveName) -Force
  } else {
    Copy-Item -LiteralPath $source.FullName -Destination (Join-Path $dateDir $source.Name) -Force
  }

  Write-Output $link
}
finally {
  if ($temporary -and (Test-Path -LiteralPath $temporary)) { Remove-Item -LiteralPath $temporary -Force -ErrorAction SilentlyContinue }
}
