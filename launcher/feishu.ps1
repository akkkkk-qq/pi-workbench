# 独立飞书入口：使用同一运行时与凭据初始化，不启动 Telegram 主工作台。
# 支持前台运行（start）与 Windows 后台监督守护（daemon / stop / restart / status / logs）。
param(
  [ValidateSet('help','init','start','daemon','start-daemon','stop','restart','status','logs','doctor','pairing-code')]
  [string]$Action = 'help',
  [int]$Lines = 60,
  [ValidateSet('','auto','cardkit','patch','post')]
  [string]$CardMode = '',
  [switch]$Force
)
$ErrorActionPreference = 'Stop'
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)
try { [Console]::OutputEncoding = $OutputEncoding } catch {}
. (Join-Path $PSScriptRoot 'common.ps1')
Initialize-WorkbenchEnvironment

# 使用 worker 角色隔离 @llblab/pi-telegram，避免飞书会话输出泄漏到 Telegram 主入口。
$env:PI_AGENT_WORKSPACE_ROLE = 'worker'
if (-not $env:PI_FEISHU_AGENT_HOME) {
  $env:PI_FEISHU_AGENT_HOME = Join-Path $WorkbenchRoot '.pi-agent-joye/feishu-agent'
}
if (-not $env:FEISHU_PI_CWD) {
  $env:FEISHU_PI_CWD = $WorkbenchRoot
}
if ($CardMode) {
  $env:FEISHU_CARD_MODE = $CardMode
}

$FeishuHome = $env:PI_FEISHU_AGENT_HOME
$BridgeEntry = if ($env:PI_FEISHU_AGENT_ENTRY) { $env:PI_FEISHU_AGENT_ENTRY } else { Join-Path $WorkbenchRoot 'vendor/pi-feishu-agent/ws-standalone.mjs' }
$SupervisorEntry = Join-Path $WorkbenchRoot 'launcher/feishu-supervisor.mjs'
$IdentityPath = Join-Path $FeishuHome 'daemon-identity.json'
$StatePath = Join-Path $FeishuHome 'supervisor-state.json'
$StopPath = Join-Path $FeishuHome 'stop.request'
$ConfigPath = Join-Path $FeishuHome 'config.json'
$ServiceLogPath = Join-Path $FeishuHome 'service.log'
$SupervisorLogPath = Join-Path $FeishuHome 'supervisor.log'

function Write-JsonAtomic([string]$Path, [object]$Data) {
  $dir = Split-Path -Parent $Path
  if ($dir) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
  $tmp = "$Path.$PID.tmp"
  $Data | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $tmp -Encoding UTF8
  Move-Item -LiteralPath $tmp -Destination $Path -Force
}

function Get-FeishuDaemonInstance {
  if (-not (Test-Path -LiteralPath $IdentityPath)) {
    return @{ status = 'stopped'; detail = '尚未启动受管飞书后台守护进程。' }
  }
  try {
    $record = Get-Content -LiteralPath $IdentityPath -Raw | ConvertFrom-Json
    if ($record.schemaVersion -ne 1 -or -not $record.pid -or -not $record.creationTime -or -not $record.executable -or -not $record.commandLineHash) {
      throw 'Invalid daemon identity'
    }
    $proc = Get-Process -Id $record.pid -ErrorAction SilentlyContinue
    if (-not $proc) {
      return @{ status = 'stopped'; detail = '上次记录的飞书守护进程已退出。'; record = $record }
    }
    $recordStart = if ($record.creationTime -is [DateTime]) { $record.creationTime.ToUniversalTime() } else { [DateTimeOffset]::Parse($record.creationTime).UtcDateTime }
    if ($proc.StartTime.ToUniversalTime().Ticks -ne $recordStart.Ticks) {
      throw 'PID identity mismatch (PID reused)'
    }
    $info = Get-CimInstance Win32_Process -Filter "ProcessId = $($record.pid)"
    if (-not $info -or $info.ExecutablePath -ne $record.executable -or (Get-WorkbenchHash $info.CommandLine) -ne $record.commandLineHash) {
      throw 'CommandLine identity mismatch'
    }
    return @{ status = 'running'; detail = '飞书后台守护进程运行中。'; process = $proc; record = $record }
  } catch {
    return @{ status = 'unknown'; detail = "无法核验飞书守护进程身份（$($_.Exception.Message)），不会自动强杀或重复启动。" }
  }
}

function Read-SupervisorState {
  if (-not (Test-Path -LiteralPath $StatePath)) { return $null }
  try { return Get-Content -LiteralPath $StatePath -Raw | ConvertFrom-Json } catch { return $null }
}

function Read-FeishuConfigSummary {
  if (-not (Test-Path -LiteralPath $ConfigPath)) {
    return @{ exists = $false; configured = $false; authorizedCount = 0; allowAll = $false }
  }
  try {
    $c = Get-Content -LiteralPath $ConfigPath -Raw | ConvertFrom-Json
    $chats = @($c.allowed_chat_ids | Where-Object { $_ }).Count
    $opens = @($c.allowed_open_ids | Where-Object { $_ }).Count
    return @{
      exists = $true
      configured = ([bool]$c.app_id -and [bool]$c.app_secret)
      appId = $c.app_id
      authorizedCount = ($chats + $opens)
      allowAll = ($c.allow_all -eq $true)
    }
  } catch {
    return @{ exists = $true; configured = $false; authorizedCount = 0; allowAll = $false }
  }
}

function Start-FeishuDaemon {
  $cfg = Read-FeishuConfigSummary
  if (-not $cfg.configured) {
    throw "缺少飞书配置（app_id / app_secret），请先执行：powershell -File launcher/feishu.ps1 init"
  }
  $current = Get-FeishuDaemonInstance
  if ($current.status -eq 'running') {
    Write-Host "飞书后台守护已在运行（Supervisor PID $($current.record.pid)），无需重复启动。"
    return
  }
  if ($current.status -eq 'unknown') {
    throw $current.detail
  }

  New-Item -ItemType Directory -Path $FeishuHome -Force | Out-Null
  $nodeExe = (Get-Command node -CommandType Application -ErrorAction Stop).Source
  $instanceId = [guid]::NewGuid().ToString()
  $argList = @(
    $SupervisorEntry,
    '--home', $FeishuHome,
    '--entry', $BridgeEntry,
    '--cwd', $env:FEISHU_PI_CWD,
    '--instance-id', $instanceId
  )

  # 启动前写入过渡身份记录，防止并发重复拉起
  Write-JsonAtomic $IdentityPath @{ schemaVersion = 1; state = 'starting'; instanceId = $instanceId; startedAt = [DateTime]::UtcNow.ToString('o') }

  $proc = Start-Process -FilePath $nodeExe -ArgumentList $argList -WorkingDirectory $WorkbenchRoot -WindowStyle Hidden -PassThru
  $null = $proc.Handle
  try {
    Start-Sleep -Milliseconds 300
    $info = Get-CimInstance Win32_Process -Filter "ProcessId = $($proc.Id)"
    if (-not $info -or $proc.HasExited) {
      throw "飞书后台监督器启动后立即退出，请检查日志：$SupervisorLogPath"
    }
    $creationTime = $proc.StartTime.ToUniversalTime().ToString('o')
    Write-JsonAtomic $IdentityPath @{
      schemaVersion = 1
      instanceId = $instanceId
      pid = $proc.Id
      creationTime = $creationTime
      executable = $info.ExecutablePath
      commandLineHash = (Get-WorkbenchHash $info.CommandLine)
      startedAt = [DateTime]::UtcNow.ToString('o')
    }

    # 等待子进程在状态文件中上报 running（最多 4 秒）
    $deadline = [DateTime]::UtcNow.AddSeconds(4)
    $state = $null
    while ([DateTime]::UtcNow -lt $deadline) {
      if ($proc.HasExited) { break }
      $state = Read-SupervisorState
      if ($state -and $state.instanceId -eq $instanceId -and $state.status -eq 'running' -and $state.childPid) { break }
      Start-Sleep -Milliseconds 150
    }

    if ($proc.HasExited) {
      throw "飞书后台守护提前退出（ExitCode=$($proc.ExitCode)），请查看日志：$ServiceLogPath"
    }
    Write-Host "飞书后台守护已启动：Supervisor PID=$($proc.Id)，Bridge PID=$($state.childPid)"
    Write-Host "日志：$ServiceLogPath"
    if (-not $cfg.allowAll -and $cfg.authorizedCount -eq 0) {
      Write-Host "提示：当前会话白名单为空，请运行 pairing-code 获取配对码并在飞书私聊发送 /pair <配对码>。"
    }
  } finally {
    $proc.Dispose()
  }
}

function Stop-FeishuDaemon {
  $current = Get-FeishuDaemonInstance
  if ($current.status -eq 'unknown') {
    throw $current.detail
  }
  if ($current.status -ne 'running') {
    Write-Host $current.detail
    return
  }

  $pidToStop = $current.process.Id
  $instanceId = $current.record.instanceId
  Write-JsonAtomic $StopPath @{ instanceId = $instanceId; reason = 'launcher_stop'; requestedAt = [DateTime]::UtcNow.ToString('o') }

  $exited = $current.process.WaitForExit(7000)
  if (-not $exited) {
    if ($Force) {
      Write-Host "优雅停机超时，使用已核验身份强制清理进程树 PID=$pidToStop..."
      & taskkill.exe /PID $pidToStop /T /F | Out-Null
      $exited = $current.process.WaitForExit(5000)
    } else {
      throw "优雅停机等待超时（7s），进程 PID=$pidToStop 仍在运行；可加 -Force 强制清理进程树。"
    }
  }
  if (-not $exited) { throw "未能确认飞书守护进程 PID=$pidToStop 退出。" }
  Remove-Item -LiteralPath $StopPath -Force -ErrorAction SilentlyContinue
  Write-Host "已停止飞书后台守护进程（PID=$pidToStop）。"
}

function Show-FeishuStatus {
  $inst = Get-FeishuDaemonInstance
  $state = Read-SupervisorState
  $cfg = Read-FeishuConfigSummary
  $modeDisplay = if ($env:FEISHU_CARD_MODE) { $env:FEISHU_CARD_MODE } else { 'auto (CardKit -> Card 2.0 PATCH)' }

  Write-Host "Feishu Daemon: $($inst.status) — $($inst.detail)"
  if ($inst.record.pid) { Write-Host "Supervisor PID: $($inst.record.pid)" }
  if ($state) {
    if ($inst.status -eq 'running') {
      Write-Host "Supervisor State: $($state.status) (Child PID: $($state.childPid), Restarts: $($state.restarts))"
    } else {
      Write-Host "Last Recorded State: $($state.status) (已过期/进程未运行, Restarts: $($state.restarts))"
    }
    if ($state.lastError) { Write-Host "Last Error: $($state.lastError)" }
  }
  Write-Host "Config: $(if ($cfg.configured) { "ready ($($cfg.appId))" } else { 'missing' })"
  Write-Host "Authorized Chats/Users: $(if ($cfg.allowAll) { 'allow_all=true' } else { $cfg.authorizedCount })"
  Write-Host "Card Mode: $modeDisplay"
  Write-Host "Service Log: $ServiceLogPath"
  Write-Host "Supervisor Log: $SupervisorLogPath"
}

function Show-FeishuLogs {
  if (Test-Path -LiteralPath $ServiceLogPath) {
    Write-Host "=== service.log (last $Lines lines) ==="
    Get-Content -LiteralPath $ServiceLogPath -Encoding UTF8 -Tail $Lines
  } else {
    Write-Host "暂无 service.log：$ServiceLogPath"
  }
  if (Test-Path -LiteralPath $SupervisorLogPath) {
    Write-Host "`n=== supervisor.log (last 20 lines) ==="
    Get-Content -LiteralPath $SupervisorLogPath -Encoding UTF8 -Tail 20
  }
}

function Show-LauncherHelp {
  Write-Host @"
飞书 Bot Windows 入口（launcher/feishu.ps1）

用法：
  powershell -NoProfile -ExecutionPolicy Bypass -File launcher/feishu.ps1 <action>

常用命令：
  daemon / start-daemon   后台隐藏启动飞书守护（支持崩溃自动拉起与日志轮转）
  stop [-Force]           优雅停止后台守护并清理常驻 Pi RPC 子进程
  restart                 重启后台守护
  status                  查看守护状态、子进程 PID、重启次数与配对状态
  logs [-Lines 60]        查看最近运行日志
  start                   前台运行（Ctrl+C 停止，适合临时调试）
  doctor                  检查配置、模型、飞书 Token 与 CardKit 流式卡片权限
  pairing-code            显示当前一次性配对码（在飞书私聊发 /pair <码>）
  init                    交互填写飞书 App ID / App Secret

可选参数：
  -CardMode auto|cardkit|patch|post   指定卡片渲染模式（默认 auto）
"@
}

try {
  switch ($Action) {
    'help'         { Show-LauncherHelp; exit 0 }
    'daemon'       { Start-FeishuDaemon; exit 0 }
    'start-daemon' { Start-FeishuDaemon; exit 0 }
    'stop'         { Stop-FeishuDaemon; exit 0 }
    'restart'      { Stop-FeishuDaemon; Start-FeishuDaemon; exit 0 }
    'status'       { Show-FeishuStatus; exit 0 }
    'logs'         { Show-FeishuLogs; exit 0 }
    default {
      & node $BridgeEntry $Action
      exit $LASTEXITCODE
    }
  }
} catch {
  Write-Error $_ -ErrorAction Continue
  exit 1
}
