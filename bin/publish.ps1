# publish.ps1 — 上传一个文件到 Cloudflare R2，打印可点击的公开链接。
#
# 凭据从 .pi-agent-joye/local-secrets.env 读取（该文件已被 git 忽略）：
#   R2_ACCOUNT_ID=...
#   R2_ACCESS_KEY_ID=...
#   R2_SECRET_ACCESS_KEY=...
#   R2_BUCKET=...
#   R2_PUBLIC_BASE=https://pub-xxxx.r2.dev
#
# 设计要点：
# - 用 rclone 的环境变量方式配置远端，不落 rclone.conf，凭据不留在磁盘第二处。
# - 上传前校验五个凭据齐全；缺一个就直接失败，不发出半截链接。
# - 只在 rclone 成功后打印链接；公开地址可读性需另行核对。

param(
  [Parameter(Mandatory = $true)][string]$Path,
  [string]$RemoteKey
)

$ErrorActionPreference = 'Stop'

function Read-EnvFile {
  param([string]$File)
  $map = @{}
  if (-not (Test-Path -LiteralPath $File)) { return $map }
  foreach ($line in Get-Content -LiteralPath $File -Encoding UTF8) {
    $trimmed = $line.Trim()
    if (-not $trimmed -or $trimmed.StartsWith('#')) { continue }
    $eq = $trimmed.IndexOf('=')
    if ($eq -lt 1) { continue }
    $key = $trimmed.Substring(0, $eq).Trim()
    $value = $trimmed.Substring($eq + 1).Trim()
    # 去掉可能存在的成对引号
    if ($value.Length -ge 2 -and (($value.StartsWith('"') -and $value.EndsWith('"')) -or ($value.StartsWith("'") -and $value.EndsWith("'")))) {
      $value = $value.Substring(1, $value.Length - 2)
    }
    $map[$key] = $value
  }
  return $map
}

$workspace = Split-Path -Parent $PSScriptRoot
# 专用凭据文件优先；没填时回落到 local-secrets.env（保持与既有密钥文件兼容）。
$r2File = Join-Path $workspace '.pi-agent-joye\r2-upload.env'
$envFile = Join-Path $workspace '.pi-agent-joye\local-secrets.env'
$env = Read-EnvFile -File $r2File
$fallback = Read-EnvFile -File $envFile
foreach ($key in $fallback.Keys) { if (-not $env[$key]) { $env[$key] = $fallback[$key] } }

$required = @('R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET', 'R2_PUBLIC_BASE')
$missing = @()
foreach ($name in $required) {
  $fromEnv = [Environment]::GetEnvironmentVariable($name)
  if ($fromEnv) { $env[$name] = $fromEnv; continue }
  if (-not $env[$name]) { $missing += $name }
}
if ($missing.Count -gt 0) {
  throw "缺少 R2 凭据：$($missing -join ', ')。请填写 $r2File（文件里有逐项说明）"
}

if (-not (Test-Path -LiteralPath $Path)) { throw "文件不存在：$Path" }
$file = Get-Item -LiteralPath $Path
if ($file.PSIsContainer) { throw "这是一个目录，不是文件：$Path" }

if (-not $RemoteKey) { $RemoteKey = "artifacts/$($file.Name)" }
# 统一成正斜杠，避免 Windows 反斜杠进入对象键。
$RemoteKey = $RemoteKey -replace '\\', '/'
$RemoteKey = $RemoteKey.TrimStart('/')

$rclone = Get-Command rclone -ErrorAction SilentlyContinue
if (-not $rclone) { throw '找不到 rclone。请先运行：winget install Rclone.Rclone' }

# 只选 Git Bash，不能误用 System32 下的 WSL bash.exe。
$bashCandidates = @($env:WORK_PI_GIT_BASH, "$env:ProgramFiles/Git/bin/bash.exe", "$env:LOCALAPPDATA/Programs/Git/bin/bash.exe")
$git = Get-Command git.exe -ErrorAction SilentlyContinue
if ($git) { $bashCandidates += Join-Path (Split-Path (Split-Path $git.Source -Parent) -Parent) 'bin/bash.exe' }
$bash = $bashCandidates | Where-Object { $_ -and (Test-Path -LiteralPath $_) } | Select-Object -First 1
if (-not $bash) { throw '找不到 Git Bash；请安装 Git for Windows。' }
$publisher = (Join-Path $workspace 'vendor/joye-publish-artifact/scripts/publish.sh') -replace '\\', '/'

# 参数通过 argv 传递，不拼 shell 命令；临时注入凭据，结束后恢复父进程环境。
$previous = @{}
try {
  foreach ($name in $required) {
    $previous[$name] = [Environment]::GetEnvironmentVariable($name, 'Process')
    [Environment]::SetEnvironmentVariable($name, $env[$name], 'Process')
  }
  & $bash $publisher ($file.FullName -replace '\\', '/') $RemoteKey
  if ($LASTEXITCODE -ne 0) { throw "Joye 发布脚本失败（退出码 $LASTEXITCODE）" }
}
finally {
  foreach ($name in $previous.Keys) { [Environment]::SetEnvironmentVariable($name, $previous[$name], 'Process') }
}
