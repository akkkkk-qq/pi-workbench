$ErrorActionPreference = 'Stop'
$sandbox = Join-Path ([IO.Path]::GetTempPath()) ('work-pi-main-pane-' + [guid]::NewGuid())
$previousHerdrEnv=$env:HERDR_ENV
function Assert($Value, [string]$Message) { if (-not $Value) { throw $Message } }
function Expect-Rejection([scriptblock]$Action) { $rejected=$false; try { & $Action } catch { $rejected=$true }; Assert $rejected 'Uncertain or mismatched state was accepted.' }
try {
  New-Item -ItemType Directory -Path (Join-Path $sandbox '.runtime') -Force | Out-Null
  $WorkbenchRoot = $sandbox
  . (Join-Path $PSScriptRoot 'main-pane.ps1')
  $script:probeArguments=@()
  function Invoke-WorkbenchProbe([string]$File, [string[]]$Arguments, [int]$TimeoutMs) {
    $script:probeArguments=@($Arguments)
    return @{exitCode=0;output='{"result":{}}'}
  }
  $null=Invoke-MainPaneHerdr @('pane','get','w1:p1')
  Assert ($script:probeArguments[0] -eq '--session' -and $script:probeArguments[1] -eq 'default') 'Main Pi was hidden in another Herdr session.'
  function Get-WorkbenchMutexName { return ('Local\WorkPiMainPaneTest-' + (Split-Path -Leaf $sandbox)) }
  $script:serverStopped=$false
  function Invoke-WorkbenchProbe { return @{exitCode=0; output=$(if($script:serverStopped){"status: not running`n"}else{"status: running`n"})} }
  $script:binding = @{session='default';workspaceId='w1';tabId='w1:t1';paneId='w1:p1'}
  $script:instance = @{status='running';record=@{pid=42;mainPane=$script:binding}}
  $script:foreground = 42
  $script:calls = New-Object Collections.Generic.List[string]
  $script:capturedArguments = $null
  function Get-WorkbenchInstance { return $script:instance }
  $script:ownership='held'
  function Get-WorkbenchReadiness { return @{status='extension_ready';sessionReady=$true;activity='idle';telegram=@{configured=$true;ownership=$script:ownership}} }
  function Invoke-MainPaneHerdr([string[]]$Arguments) {
    $script:calls.Add(($Arguments -join ' '))
    if ($Arguments[0] -eq 'pane' -and $Arguments[1] -eq 'get') { return @{pane=@{workspace_id='w1';tab_id='w1:t1'}} }
    if ($Arguments[0] -eq 'pane' -and $Arguments[1] -eq 'process-info') { return @{process_info=@{shell_pid=1;foreground_processes=@(@{pid=$script:foreground})}} }
    if ($Arguments[0] -eq 'pane' -and $Arguments[1] -eq 'run') {
      if ($Arguments[3] -eq '/telegram-connect') { $script:ownership='held'; return @{} }
      $request=Get-Content -LiteralPath (Join-Path $sandbox '.runtime/main-pane-start.json') -Raw | ConvertFrom-Json
      $script:capturedArguments=@($request.arguments)
      $script:instance=@{status='running';record=@{pid=42;mainPane=$script:binding}}
      $script:foreground=42
    }
    return @{}
  }
  $layout=[pscustomobject]@{schemaVersion=1;root=$sandbox;session='default';state='bound';workspaceId='w1';tabId='w1:t1';paneId='w1:p1'}
  Save-MainPaneLayout $layout
  $layout.session='work-pi-main'; Save-MainPaneLayout $layout
  Expect-Rejection { Enter-WorkbenchMainPane -NoAttach }
  $layout.session='default'; Save-MainPaneLayout $layout
  $script:clientStarts=0
  $fakeClient=Join-Path $sandbox 'herdr/herdr.exe'
  Set-Item -LiteralPath ('Function:\'+$fakeClient) -Value {
    $script:clientStarts++
    $script:clientArguments=@($args)
    if($env:HERDR_ENV -eq '1'){throw 'nested herdr is disabled by default'}
  }
  $env:HERDR_ENV='1'
  Enter-WorkbenchMainPane -PiArguments @('--session','existing-session')
  Assert ($script:clientStarts -eq 0) 'Herdr pane entry attempted a nested client.'
  $env:HERDR_ENV='0'
  Enter-WorkbenchMainPane
  Assert ($script:clientStarts -eq 1) 'External terminal entry did not attach the main client.'
  Assert ($script:clientArguments[0] -eq '--session' -and $script:clientArguments[1] -eq 'default') 'External client attached to another session.'
  $script:calls.Clear()
  Enter-WorkbenchMainPane -NoAttach
  Enter-WorkbenchMainPane -NoAttach
  Assert (@($script:calls | Where-Object {$_ -like 'pane run*' -or $_ -like '*create*'}).Count -eq 0) 'Re-entry started work or created another pane.'
  Assert (@($script:calls | Where-Object {$_ -eq 'tab focus w1:t1'}).Count -eq 2) 'Re-entry did not return to the bound tab.'
  $script:instance.record.supervised=$true
  $script:instance.record.executable='node.exe'
  $script:instance.record.creationTime='2026-10-18T01:00:00Z'
  $script:mockChild=@{ParentProcessId=42;ExecutablePath='node.exe';CreationDate=[DateTime]::Parse('2026-10-18T01:00:01Z').ToUniversalTime()}
  function Get-MainPaneProcess { return $script:mockChild }
  $script:foreground=77
  Enter-WorkbenchMainPane -NoAttach
  $script:mockChild.ParentProcessId=999
  Expect-Rejection { Enter-WorkbenchMainPane -NoAttach }
  $script:mockChild.ParentProcessId=42
  $script:mockChild.CreationDate=[DateTime]::Parse('2026-10-18T00:59:00Z').ToUniversalTime()
  Expect-Rejection { Enter-WorkbenchMainPane -NoAttach }
  $script:instance.record.supervised=$false
  $script:foreground=999
  Expect-Rejection { Enter-WorkbenchMainPane -NoAttach }
  $script:foreground=42
  $script:instance.record.mainPane=@{session='default';paneId='w2:p1'}
  Expect-Rejection { Enter-WorkbenchMainPane -NoAttach }
  $script:instance=@{status='unknown'}
  Expect-Rejection { Enter-WorkbenchMainPane -NoAttach }
  $script:instance=@{status='stopped'}
  $layout.state='launching'; Save-MainPaneLayout $layout
  Expect-Rejection { Enter-WorkbenchMainPane -NoAttach }
  $layout.state='bound'; Save-MainPaneLayout $layout
  $script:foreground=999
  Expect-Rejection { Enter-WorkbenchMainPane -NoAttach }
  $script:foreground=1
  $argument='space "quoted" $(must-not-execute) trailing\'
  Enter-WorkbenchMainPane -PiArguments @('--model',$argument) -NoAttach
  Assert ($script:capturedArguments[1] -eq $argument) 'Arguments were expanded or corrupted across the shell boundary.'
  Assert (@($script:calls | Where-Object {$_ -like 'pane run*'}).Count -eq 1) 'Fresh startup was not submitted exactly once.'
  $final=Get-Content -LiteralPath (Join-Path $sandbox '.runtime/main-pane.json') -Raw | ConvertFrom-Json
  Assert ($final.state -eq 'bound') 'Verified startup did not bind the pane.'
  $script:ownership='not_held'
  Connect-NewMainPane $layout
  Assert ($script:ownership -eq 'held' -and @($script:calls | Where-Object {$_ -eq 'pane run w1:p1 /telegram-connect'}).Count -eq 1) 'Fresh startup did not use a single native Telegram connect command.'
  $script:serverStopped=$true
  @{state='starting'} | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $sandbox '.runtime/main-pane-server.json')
  Expect-Rejection { Enter-WorkbenchMainPane -NoAttach }
  Assert ($script:clientStarts -eq 1) 'NoAttach or rejected entry launched another client.'
  Write-Host 'PASS: repeat entry, identity mismatch, busy shell, unknown launch and literal argument handoff.'
} finally {
  if($null -eq $previousHerdrEnv){Remove-Item Env:HERDR_ENV -ErrorAction SilentlyContinue}else{$env:HERDR_ENV=$previousHerdrEnv}
  if($fakeClient){Remove-Item -LiteralPath ('Function:\'+$fakeClient) -ErrorAction SilentlyContinue}
  $resolved=[IO.Path]::GetFullPath($sandbox)
  $tempRoot=[IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\')+'\'
  if ($resolved.StartsWith($tempRoot,[StringComparison]::OrdinalIgnoreCase) -and (Split-Path -Leaf $resolved) -like 'work-pi-main-pane-*') {
    Remove-Item -LiteralPath $resolved -Recurse -Force -ErrorAction SilentlyContinue
  }
}
