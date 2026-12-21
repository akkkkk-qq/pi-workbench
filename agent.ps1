param(
  [ValidateSet('start', 'stop', 'restart', 'status', 'doctor')][string]$Command = 'status',
  [switch]$Force,
  [switch]$Json
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'launcher/common.ps1')
. (Join-Path $PSScriptRoot 'launcher/health.ps1')
. (Join-Path $PSScriptRoot 'launcher/runtime-manager.ps1')
try {
  if ($Json -and $Command -notin @('status', 'doctor')) { throw '-Json is supported only for status and doctor.' }
  if ($Command -eq 'doctor') {
    $report = Get-WorkbenchHealth
    if ($Json) { $report | ConvertTo-Json -Depth 8 }
    else {
      foreach ($check in $report.checks) { Write-Host "$($check.status.ToUpper()) $($check.id): $($check.detail)" }
      Write-Host 'Read-only preflight; model auth, Telegram and task acceptance unverified. Use in-session /doctor for additional checks.'
    }
    if ($report.status -eq 'fail') { exit 1 }; exit 0
  }
  if ($Command -eq 'status') {
    $report = Get-WorkbenchStatus
    if ($Json) { $report | ConvertTo-Json -Depth 8 }
    else {
      Write-Host "Workbench: $($report.instance.status)"
      Write-Host $report.instance.detail
      Write-Host "Workbench extension: $($report.health.readiness)"
      Write-Host "Telegram ownership: $($report.health.workbench.telegram.ownership); transport: unverified"
      Write-Host "Crash recovery: $($report.crashRecovery.status) $($report.crashRecovery.reason)"
      if ($report.instance.pid) { Write-Host "Pi PID: $($report.instance.pid)" }
      foreach ($check in $report.health.checks) { Write-Host "$($check.status.ToUpper()) $($check.id): $($check.detail)" }
      Write-Host 'Worker and delivery state: not assessed; use /workbench and /goalstatus in Pi.'
    }
    if ($report.instance.status -eq 'unknown') { exit 2 }; exit 0
  }
  if ($Command -in @('stop', 'restart')) {
    $instance = Get-WorkbenchInstance
    if ($instance.status -eq 'unknown') { throw $instance.detail }
    if (-not $Force -and $instance.status -eq 'running') {
      throw 'Managed Pi activity cannot be proven idle. Exit Pi in its terminal, or use -Force to interrupt the owned process tree. Detached workers may continue; reconcile receipts after restarting.'
    }
    if ($instance.status -eq 'running') {
      $instance = Get-WorkbenchInstance
      if ($instance.status -ne 'running') { throw 'Instance changed during stop; retry status.' }
      $stopPath = Join-Path $WorkbenchRoot '.runtime/workbench-stop.json'
      @{schemaVersion=1; instanceId=$instance.record.instanceId; supervisorPid=$instance.process.Id; reason='explicit_agent_stop'; requestedAt=[DateTime]::UtcNow.ToString('o')} | ConvertTo-Json | Set-Content -LiteralPath $stopPath -Encoding UTF8
      & taskkill.exe /PID $instance.process.Id /T /F | Out-Null
      if ($LASTEXITCODE -ne 0) { throw 'Failed to stop managed Pi.' }
      $instance.process.WaitForExit()
      Write-Host 'Managed Pi stopped. Worker outcomes remain unverified.'
    } else { Write-Host $instance.detail }
    if ($Command -eq 'stop') { exit 0 }
  }
  & powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File (Join-Path $WorkbenchRoot 'run-pi-main.ps1')
  exit $LASTEXITCODE
} catch { Write-Error $_ -ErrorAction Continue; exit 1 }
