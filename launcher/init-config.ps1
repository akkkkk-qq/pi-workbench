param(
  [switch]$Force
)
$ErrorActionPreference = 'Stop'

# 从 *.example.* 模板生成当前机器的本地配置文件，并自动填充仓库路径与 Git Bash 路径。
# 已存在的文件默认跳过，避免覆盖用户已改好的配置或密钥；传 -Force 可强制覆盖。
$workbenchRoot = (Split-Path -Parent $PSScriptRoot).Replace('\', '/')
$agentDir = Join-Path (Split-Path -Parent $PSScriptRoot) '.pi-agent-joye'

$bashCandidates = @(
  $env:WORK_PI_GIT_BASH,
  "$env:ProgramFiles/Git/bin/bash.exe",
  "$env:LOCALAPPDATA/Programs/Git/bin/bash.exe"
)
$gitCmd = Get-Command git.exe -ErrorAction SilentlyContinue
if ($gitCmd) {
  $bashCandidates += (Join-Path (Split-Path (Split-Path $gitCmd.Source -Parent) -Parent) 'bin/bash.exe')
}
$gitBash = ($bashCandidates | Where-Object { $_ -and (Test-Path -LiteralPath $_ -PathType Leaf) } | Select-Object -First 1)
if (-not $gitBash) { $gitBash = 'C:/Program Files/Git/bin/bash.exe' }
$gitBash = $gitBash.Replace('\', '/')

$templates = @(
  @{ Source = 'settings.example.json'; Target = 'settings.json' },
  @{ Source = 'memory-config.example.json'; Target = 'memory-config.json' },
  @{ Source = 'models.example.json'; Target = 'models.json' },
  @{ Source = 'mem0-config.example.json'; Target = 'mem0-config.json' },
  @{ Source = 'memory.example.md'; Target = 'memory.md' },
  @{ Source = 'user.example.md'; Target = 'user.md' },
  @{ Source = 'telegram.example.json'; Target = 'telegram.json' },
  @{ Source = 'local-secrets.example.env'; Target = 'local-secrets.env' }
)

foreach ($item in $templates) {
  $srcPath = Join-Path $agentDir $item.Source
  $dstPath = Join-Path $agentDir $item.Target
  if (-not (Test-Path -LiteralPath $srcPath -PathType Leaf)) {
    Write-Warning "Template missing, skipped: $srcPath"
    continue
  }
  if ((Test-Path -LiteralPath $dstPath -PathType Leaf) -and -not $Force) {
    Write-Host "SKIP  .pi-agent-joye/$($item.Target) (already exists; pass -Force to overwrite)"
    continue
  }
  $content = [System.IO.File]::ReadAllText($srcPath, [Text.Encoding]::UTF8)
  $content = $content.Replace('__WORKSPACE_ROOT__', $workbenchRoot).Replace('__GIT_BASH_PATH__', $gitBash)
  [System.IO.File]::WriteAllText($dstPath, $content, (New-Object System.Text.UTF8Encoding($false)))
  Write-Host "INIT  .pi-agent-joye/$($item.Target)"
}

Write-Host ''
Write-Host 'Next steps:'
Write-Host '  1. Fill your Telegram botToken and allowedUserId in .pi-agent-joye/telegram.json'
Write-Host '  2. Fill your model API key in .pi-agent-joye/local-secrets.env (or run Pi login)'
Write-Host '  3. Review .pi-agent-joye/settings.json (defaultProvider/defaultModel/httpProxy)'
Write-Host '  4. Run ./agent.ps1 doctor'
