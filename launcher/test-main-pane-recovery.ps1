$ErrorActionPreference = 'Stop'
$sandbox = Join-Path ([IO.Path]::GetTempPath()) ('work-pi-pane-recovery-' + [guid]::NewGuid())
function Assert-Recovery($Value, [string]$Message) { if (-not $Value) { throw $Message } }
try {
  New-Item -ItemType Directory -Path (Join-Path $sandbox '.runtime') -Force | Out-Null
  $WorkbenchRoot = $sandbox
  . (Join-Path $PSScriptRoot 'main-pane.ps1')
  function Get-WorkbenchMutexName { return ('Local\WorkPiPaneRecovery-' + (Split-Path -Leaf $sandbox)) }
  function Invoke-WorkbenchProbe { return @{exitCode=0;output="status: running`n"} }
  $script:boot = [DateTimeOffset]::Parse('2026-10-27T02:43:52Z').UtcDateTime
  function Get-MainPaneBootTime { return $script:boot }
  $script:processes = @{}
  function Get-MainPaneProcess([int]$ProcessId) { return $script:processes[$ProcessId] }
  function Get-MainPaneHostProcess([int]$ProcessId) {
    $process = $script:processes[$ProcessId]
    if ($process) { return @{StartTime=$process.CreationDate} }
    return $null
  }
  $intent = @{pid=2756;startedAt='2026-10-27T02:43:52Z'}
  Assert-Recovery (Test-MainPaneServerStartupEnded $intent) 'Exited server should allow restart'
  $script:processes[2756]=@{CreationDate=$script:boot.AddSeconds(-1)}
  Assert-Recovery (-not (Test-MainPaneServerStartupEnded $intent)) 'Original server must block duplicate startup'
  $script:processes[2756]=@{CreationDate=$script:boot.AddMinutes(1)}
  Assert-Recovery (Test-MainPaneServerStartupEnded $intent) 'Reused PID should allow restart'
  Assert-Recovery (-not (Test-MainPaneServerStartupEnded @{pid=2756})) 'Unknown start time must block startup'
  Assert-Recovery (-not (Test-MainPaneServerStartupEnded @{})) 'Missing PID must block startup'
  $script:processes.Remove(2756)
  $script:starts=0
  $script:foreground=1
  function Get-WorkbenchInstance { return $script:instance }
  function Get-WorkbenchReadiness { return @{status='extension_ready';sessionReady=$true;activity='idle';telegram=@{configured=$true;ownership='held'}} }
  function Invoke-MainPaneHerdr([string[]]$Arguments) {
    if ($Arguments[0] -eq 'pane' -and $Arguments[1] -eq 'get') { return @{pane=@{workspace_id='w1';tab_id='w1:t1'}} }
    if ($Arguments[0] -eq 'pane' -and $Arguments[1] -eq 'process-info') {
      if ($script:foregroundLag -gt 0 -and $script:instance.status -eq 'running') {
        $script:foregroundLag--
        return @{process_info=@{shell_pid=1;foreground_processes=@(@{pid=1})}}
      }
      return @{process_info=@{shell_pid=1;foreground_processes=@(@{pid=$script:foreground})}}
    }
    if ($Arguments[0] -eq 'pane' -and $Arguments[1] -eq 'run') {
      $script:starts++
      $request=Get-Content -LiteralPath (Join-Path $sandbox '.runtime/main-pane-start.json') -Raw | ConvertFrom-Json
      Assert-Recovery ($request.arguments[0] -eq '--model' -and $request.arguments[1] -eq 'fixture/model') '旧启动参数被重放，或当前参数丢失。'
      Remove-Item -LiteralPath (Join-Path $sandbox '.runtime/main-pane-start.json')
      $script:instance=@{status='running';record=@{pid=42;mainPane=$script:binding}}
      $script:foreground=42
    }
    return @{}
  }
  $script:binding=@{session='default';workspaceId='w1';tabId='w1:t1';paneId='w1:p1'}
  function Reset-RecoveryFixture {
    $script:starts=0;$script:foreground=1;$script:foregroundLag=0
    $script:instance=@{status='stopped'}
    $script:processes=@{1=@{CreationDate=$script:boot.AddMinutes(1);ExecutablePath='C:\fixture\powershell.exe'}}
    $script:old=@{schemaVersion=1;pid=99;instanceId='old-instance';creationTime=$script:boot.AddDays(-1).ToString('o');executable='C:\fixture\node.exe';commandLineHash='fixture';mainPane=$script:binding}
    $script:layout=[pscustomobject]@{schemaVersion=1;root=$sandbox;session='default';state='launching';workspaceId='w1';tabId='w1:t1';paneId='w1:p1'}
    Save-MainPaneLayout $script:layout
    [IO.File]::SetLastWriteTimeUtc((Join-Path $sandbox '.runtime/main-pane.json'),$script:boot.AddMinutes(-1))
    $script:old | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $sandbox '.runtime/workbench-instance.json') -Encoding UTF8
    Remove-Item -LiteralPath (Join-Path $sandbox '.runtime/main-pane-start.json') -ErrorAction SilentlyContinue
  }
  function Expect-RecoveryRejection {
    $rejected=$false
    try { Enter-WorkbenchMainPane -PiArguments @('--model','fixture/model') -NoAttach } catch { $rejected=$true }
    Assert-Recovery ($rejected -and $script:starts -eq 0) '未知或不安全状态允许了重新启动。'
  }
  Reset-RecoveryFixture
  # 实际故障路径：旧主进程在上次开机期间，当前窗格仅剩本次开机的 shell。
  Enter-WorkbenchMainPane -PiArguments @('--model','fixture/model') -NoAttach
  Assert-Recovery ($script:starts -eq 1) '重启后的确定结束状态仍被 launching 永久锁死。'
  Enter-WorkbenchMainPane -PiArguments @('--model','fixture/model') -NoAttach
  Assert-Recovery ($script:starts -eq 1) '重复进入发起了第二次启动。'
  Assert-Recovery (@(Get-ChildItem -LiteralPath (Join-Path $sandbox '.runtime/main-pane-recoveries') -File).Count -eq 1) '恢复没有保留原意图证据。'
  Reset-RecoveryFixture
  $script:old.creationTime=$script:boot.AddMinutes(2).ToString('o')
  $script:old | ConvertTo-Json -Depth 5 | Set-Content (Join-Path $sandbox '.runtime/workbench-instance.json')
  Expect-RecoveryRejection
  Reset-RecoveryFixture
  '{}' | Set-Content (Join-Path $sandbox '.runtime/main-pane-start.json')
  Expect-RecoveryRejection
  Reset-RecoveryFixture
  $script:foreground=77
  Expect-RecoveryRejection
  Reset-RecoveryFixture
  $script:old.mainPane=@{session='default';workspaceId='w2';tabId='w2:t1';paneId='w2:p1'}
  $script:old | ConvertTo-Json -Depth 5 | Set-Content (Join-Path $sandbox '.runtime/workbench-instance.json')
  Expect-RecoveryRejection
  Reset-RecoveryFixture
  $script:processes=@{}
  Expect-RecoveryRejection
  Reset-RecoveryFixture
  $id=[guid]::NewGuid().ToString()
  $script:layout | Add-Member -NotePropertyName launchId -NotePropertyValue $id
  Save-MainPaneLayout $script:layout
  # 同次开机：只有匹配的 host 结束回执、已退出的 host 和空闲 shell 才允许新启动。
  $script:old.creationTime=$script:boot.AddMinutes(2).ToString('o')
  $script:old | ConvertTo-Json -Depth 5 | Set-Content (Join-Path $sandbox '.runtime/workbench-instance.json')
  $receipt=@{schemaVersion=1;root=$sandbox;session='default';launchId=$id;workspaceId='w1';tabId='w1:t1';paneId='w1:p1';state='finished';host=@{pid=88;creationTime=$script:boot.AddMinutes(2).ToString('o')};finishedAt=$script:boot.AddMinutes(3).ToString('o');exitCode=0}
  New-Item -ItemType Directory -Path (Join-Path $sandbox '.runtime/main-pane-launches') -Force | Out-Null
  $receiptPath=Join-Path $sandbox ".runtime/main-pane-launches/$id.json"
  $receipt | ConvertTo-Json -Depth 5 | Set-Content $receiptPath
  $script:processes[88]=@{CreationDate=$script:boot.AddMinutes(2)}
  Expect-RecoveryRejection
  $script:processes.Remove(88)
  $receipt.paneId='wrong';$receipt | ConvertTo-Json -Depth 5 | Set-Content $receiptPath
  Expect-RecoveryRejection
  $receipt.paneId='w1:p1';$receipt | ConvertTo-Json -Depth 5 | Set-Content $receiptPath
  Enter-WorkbenchMainPane -PiArguments @('--model','fixture/model') -NoAttach
  Assert-Recovery ($script:starts -eq 1) '明确结束回执仍不能解除启动锁。'
  Reset-RecoveryFixture
  # 部署丢失 mainPane 字段：跨开机的同一 host 回执仍可证明启动已结束。
  $script:old.Remove('mainPane')
  $script:old | ConvertTo-Json -Depth 5 | Set-Content (Join-Path $sandbox '.runtime/workbench-instance.json')
  $script:layout | Add-Member -NotePropertyName launchId -NotePropertyValue $id
  $script:layout | Add-Member -NotePropertyName launchRequestedAt -NotePropertyValue ($script:boot.AddDays(-1).AddMinutes(-2).ToString('o'))
  Save-MainPaneLayout $script:layout
  $receipt.state='running'
  $receipt.host.creationTime=$script:boot.AddDays(-1).AddMinutes(-1).ToString('o')
  $receipt.startedAt=$script:boot.AddDays(-1).AddSeconds(-30).ToString('o')
  $receipt | ConvertTo-Json -Depth 5 | Set-Content $receiptPath
  Assert-Recovery ((Get-MainPaneLaunchRecovery $script:layout $script:instance @{shell_pid=1;foreground_processes=@(@{pid=1})}) -eq 'previous_boot_host') '匹配的跨开机 host 证据未恢复缺失绑定的旧部署。'
  $receipt.paneId='wrong';$receipt | ConvertTo-Json -Depth 5 | Set-Content $receiptPath
  Expect-RecoveryRejection
  $receipt.paneId='w1:p1';$receipt.host.creationTime=$script:boot.AddMinutes(1).ToString('o')
  $receipt | ConvertTo-Json -Depth 5 | Set-Content $receiptPath
  Expect-RecoveryRejection
  $receipt.host.creationTime=$script:boot.AddDays(-1).AddMinutes(-1).ToString('o')
  $receipt | ConvertTo-Json -Depth 5 | Set-Content $receiptPath
  '{}' | Set-Content (Join-Path $sandbox '.runtime/main-pane-start.json')
  Expect-RecoveryRejection
  Remove-Item -LiteralPath (Join-Path $sandbox '.runtime/main-pane-start.json')
  $script:foreground=77
  Expect-RecoveryRejection
  $script:foreground=1
  $script:old.mainPane=@{session='default';workspaceId='wrong';tabId='wrong';paneId='wrong'}
  $script:old | ConvertTo-Json -Depth 5 | Set-Content (Join-Path $sandbox '.runtime/workbench-instance.json')
  Expect-RecoveryRejection
  $script:old.Remove('mainPane')
  $script:old | ConvertTo-Json -Depth 5 | Set-Content (Join-Path $sandbox '.runtime/workbench-instance.json')
  Enter-WorkbenchMainPane -PiArguments @('--model','fixture/model') -NoAttach
  Assert-Recovery ($script:starts -eq 1) '跨开机 host 恢复未发起一次新启动。'
  Reset-RecoveryFixture
  $script:foregroundLag=2
  Enter-WorkbenchMainPane -PiArguments @('--model','fixture/model') -NoAttach
  Assert-Recovery ($script:starts -eq 1 -and $script:foregroundLag -eq 0) '监督器身份早于前台 Pi 出现时启动未完成。'
  Write-Output 'PASS: reboot recovery, exact host completion, no duplicate start, pending request/busy shell/mismatch/unknown rejection.'
} finally {
  $resolved=[IO.Path]::GetFullPath($sandbox)
  $temporary=[IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\')+'\'
  if(-not $resolved.StartsWith($temporary,[StringComparison]::OrdinalIgnoreCase) -or (Split-Path $resolved -Leaf) -notlike 'work-pi-pane-recovery-*'){throw '拒绝清理越界目录'}
  Remove-Item -LiteralPath $resolved -Recurse -Force -ErrorAction SilentlyContinue
}
