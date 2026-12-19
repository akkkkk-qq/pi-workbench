param([switch]$Interactive)
$ErrorActionPreference = 'Stop'
$workspaceRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
. (Join-Path $workspaceRoot 'launcher/common.ps1')
. (Join-Path $workspaceRoot 'launcher/health.ps1')
. (Join-Path $workspaceRoot 'launcher/runtime-manager.ps1')
$mutex = $null
$owned = $false
$previousWorkspaceRole = $env:PI_AGENT_WORKSPACE_ROLE
$previousHealthPath = $env:PI_AGENT_WORKBENCH_HEALTH_PATH
$previousInstanceId = $env:PI_AGENT_WORKBENCH_INSTANCE_ID
$previousStopPath = $env:PI_AGENT_WORKBENCH_STOP_PATH
$previousCrashStatusPath = $env:PI_AGENT_CRASH_RECOVERY_STATUS_PATH
$recordPath = Join-Path $workspaceRoot '.runtime/workbench-instance.json'
$healthPath = Join-Path $workspaceRoot '.runtime/workbench-health.json'
try {
  if (-not $Interactive) {
    $mutex = New-Object System.Threading.Mutex($false, (Get-WorkbenchMutexName))
    try { $owned = $mutex.WaitOne(1000) } catch [System.Threading.AbandonedMutexException] { $owned = $true }
    if (-not $owned) { throw 'A managed main workbench is already running. Use agent.ps1 status or run-pi.ps1 -Interactive.' }
    $existing = Get-WorkbenchInstance
    if ($existing.status -in @('running', 'unknown')) { throw 'Previous main instance is alive or uncertain; inspect agent.ps1 status.' }
  }
  $entry = Get-PiRuntimeEntry $workspaceRoot
  $node = (Get-Command node.exe -ErrorAction Stop).Source
  Initialize-WorkbenchEnvironment
  $env:PI_AGENT_WORKSPACE_ROLE = if ($Interactive) { 'interactive' } else { 'main' }
  if (-not $Interactive) {
    $instanceId = [guid]::NewGuid().ToString()
    $env:PI_AGENT_WORKBENCH_INSTANCE_ID = $instanceId
    $env:PI_AGENT_WORKBENCH_HEALTH_PATH = $healthPath
    $env:PI_AGENT_WORKBENCH_STOP_PATH = Join-Path $workspaceRoot '.runtime/workbench-stop.json'
    $env:PI_AGENT_CRASH_RECOVERY_STATUS_PATH = Join-Path $workspaceRoot '.runtime/workbench-crash-recovery.json'
    # 仅经过单主实例门禁的显式启动清除旧停止意图；守护重启不经过这里。
    Remove-Item -LiteralPath $env:PI_AGENT_WORKBENCH_STOP_PATH -ErrorAction SilentlyContinue
  }
  Write-Host "$((Get-WorkbenchConfig).name): starting Pi (service readiness unverified)." -ForegroundColor Cyan
  if ($Interactive) { & $node $entry @args; $piExitCode = $LASTEXITCODE }
  else {
    $arguments = @($entry) + @($args)
    $supervisor = Join-Path $workspaceRoot 'agent-workspace/src/pi-supervisor.mjs'
    $useSupervisor = $env:PI_AGENT_PI_SUPERVISOR -ne 'off' -and (Test-Path -LiteralPath $supervisor) -and $args -notcontains '--version' -and $args -notcontains '--help' -and $args -notcontains '-h'
    if ($useSupervisor) {
      $recoveryArguments = @()
      $recoveryConfig = (Get-WorkbenchConfig).crashRecovery
      if ($recoveryConfig -and $recoveryConfig.enabled) {
        $recoveryBudget = if ($null -ne $recoveryConfig.budget) { $recoveryConfig.budget } else { 3 }
        $recoveryBackoff = if ($null -ne $recoveryConfig.backoffMs) { $recoveryConfig.backoffMs } else { 2000 }
        $recoveryArguments = @('--crash-recovery', '--recovery-reset', '--recovery-budget', [string]$recoveryBudget, '--recovery-backoff-ms', [string]$recoveryBackoff)
      }
      $arguments = @($supervisor, '--node', $node, '--pi-entry', $entry, '--cwd', $workspaceRoot) + $recoveryArguments + @('--') + @($args)
      Write-Host 'Supervised main instance (Telegram /new, /restart available when idle).'
    }
    $argumentLine = ($arguments | ForEach-Object { ConvertTo-WorkbenchArgument $_ }) -join ' '
    $child = Start-Process -FilePath $node -ArgumentList $argumentLine -WorkingDirectory $workspaceRoot -NoNewWindow -PassThru
    # Keep a process handle so the exit code remains available after a short-lived CLI exits.
    $null = $child.Handle
    try {
      $creationTime = $child.StartTime.ToUniversalTime().ToString('o')
      $info = Get-CimInstance Win32_Process -Filter "ProcessId = $($child.Id)"
      if (-not $info -and -not $child.HasExited) { throw 'Live Pi process identity could not be observed.' }
      if ($info -and -not $child.HasExited) {
        New-Item -ItemType Directory -Force -Path (Split-Path -Parent $recordPath) | Out-Null
        $temporary = "$recordPath.$PID.tmp"
        $identity = @{ schemaVersion = 1; instanceId = $instanceId; pid = $child.Id; supervised = $useSupervisor; creationTime = $creationTime; executable = $info.ExecutablePath; commandLineHash = (Get-WorkbenchHash $info.CommandLine) }
        if ($env:HERDR_ENV -eq '1' -and $env:WORK_PI_MAIN_SESSION -eq 'default' -and $env:HERDR_PANE_ID -and $env:HERDR_TAB_ID -and $env:HERDR_WORKSPACE_ID) {
          $identity.mainPane = @{session=$env:WORK_PI_MAIN_SESSION; paneId=$env:HERDR_PANE_ID; tabId=$env:HERDR_TAB_ID; workspaceId=$env:HERDR_WORKSPACE_ID}
        }
        $identity | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $temporary -Encoding UTF8
        Move-Item -LiteralPath $temporary -Destination $recordPath -Force
      }
      $child.WaitForExit()
      $piExitCode = $child.ExitCode
    } finally {
      if (-not $child.HasExited) { & taskkill.exe /PID $child.Id /T /F | Out-Null; $child.WaitForExit() }
      Remove-Item -LiteralPath $recordPath -ErrorAction SilentlyContinue
      if ($temporary) { Remove-Item -LiteralPath $temporary -ErrorAction SilentlyContinue }
      try {
        if ((Get-Content -LiteralPath $healthPath -Raw -ErrorAction Stop | ConvertFrom-Json).instanceId -eq $instanceId) { Remove-Item -LiteralPath $healthPath }
      } catch { # Missing or uncertain diagnostics never change the actual Pi exit code.
      }
      $child.Dispose()
    }
  }
} catch {
  # 启动失败时 $piExitCode 可能尚未赋值；未定义变量会让 exit 以 0 结束，
  # 上层 agent.ps1 与 .cmd 入口会把启动失败误判为成功，因此这里必须显式失败。
  Write-Error $_ -ErrorAction Continue
  if ($null -eq $piExitCode) { $piExitCode = 1 }
  exit $piExitCode
} finally {
  if ($null -eq $previousWorkspaceRole) { Remove-Item Env:PI_AGENT_WORKSPACE_ROLE -ErrorAction SilentlyContinue }
  else { $env:PI_AGENT_WORKSPACE_ROLE = $previousWorkspaceRole }
  if ($null -eq $previousHealthPath) { Remove-Item Env:PI_AGENT_WORKBENCH_HEALTH_PATH -ErrorAction SilentlyContinue }
  else { $env:PI_AGENT_WORKBENCH_HEALTH_PATH = $previousHealthPath }
  if ($null -eq $previousInstanceId) { Remove-Item Env:PI_AGENT_WORKBENCH_INSTANCE_ID -ErrorAction SilentlyContinue }
  else { $env:PI_AGENT_WORKBENCH_INSTANCE_ID = $previousInstanceId }
  if ($null -eq $previousStopPath) { Remove-Item Env:PI_AGENT_WORKBENCH_STOP_PATH -ErrorAction SilentlyContinue } else { $env:PI_AGENT_WORKBENCH_STOP_PATH = $previousStopPath }
  if ($null -eq $previousCrashStatusPath) { Remove-Item Env:PI_AGENT_CRASH_RECOVERY_STATUS_PATH -ErrorAction SilentlyContinue } else { $env:PI_AGENT_CRASH_RECOVERY_STATUS_PATH = $previousCrashStatusPath }
  if ($owned) { $mutex.ReleaseMutex() }
  if ($mutex) { $mutex.Dispose() }
}
exit $piExitCode
