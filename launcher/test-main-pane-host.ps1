$ErrorActionPreference = 'Stop'
$sandbox = Join-Path ([IO.Path]::GetTempPath()) ('work-pi-main-host-' + [guid]::NewGuid())
$savedEnvironment = @{}
$previousLocation = (Get-Location).Path
function Assert($Value, [string]$Message) { if (-not $Value) { throw $Message } }
try {
  New-Item -ItemType Directory -Path (Join-Path $sandbox 'launcher'),(Join-Path $sandbox '.runtime') -Force | Out-Null
  Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'main-pane-host.ps1') -Destination (Join-Path $sandbox 'launcher/main-pane-host.ps1')
  Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'main-pane-launch.ps1') -Destination (Join-Path $sandbox 'launcher/main-pane-launch.ps1')
  [IO.File]::WriteAllText((Join-Path $sandbox 'run-pi-joye.ps1'), '@{session=$env:WORK_PI_MAIN_SESSION;arguments=@($args)} | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $PSScriptRoot "started.json") -Encoding UTF8')
  foreach($key in @('HERDR_ENV','HERDR_PANE_ID','HERDR_TAB_ID','HERDR_WORKSPACE_ID')) {
    $savedEnvironment[$key]=[Environment]::GetEnvironmentVariable($key)
  }
  $env:HERDR_ENV='1'; $env:HERDR_PANE_ID='w2:p1'; $env:HERDR_TAB_ID='w2:t1'; $env:HERDR_WORKSPACE_ID='w2'
  $requestPath=Join-Path $sandbox '.runtime/main-pane-start.json'
  $request=@{schemaVersion=1;launchId=[guid]::NewGuid().ToString();session='work-pi-main';paneId='w2:p1';tabId='w2:t1';workspaceId='w2';arguments=@('--session','original-session.jsonl')}
  $request | ConvertTo-Json | Set-Content -LiteralPath $requestPath -Encoding UTF8
  $oldPreference=$ErrorActionPreference; $ErrorActionPreference='Continue'
  $null=& powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $sandbox 'launcher/main-pane-host.ps1') 2>&1
  $rejectedExit=$LASTEXITCODE; $ErrorActionPreference=$oldPreference
  Assert ($rejectedExit -ne 0 -and (Test-Path -LiteralPath $requestPath)) 'Legacy session was accepted or its request was consumed.'
  $request.session='default'
  $request | ConvertTo-Json | Set-Content -LiteralPath $requestPath -Encoding UTF8
  & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $sandbox 'launcher/main-pane-host.ps1')
  Assert ($LASTEXITCODE -eq 0) 'Default-session host failed.'
  $started=Get-Content -LiteralPath (Join-Path $sandbox 'started.json') -Raw | ConvertFrom-Json
  Assert ($started.session -eq 'default' -and $started.arguments[1] -eq 'original-session.jsonl') 'Default binding or exact session restore arguments were lost.'
  Assert (-not (Test-Path -LiteralPath $requestPath)) 'Accepted request was not consumed.'
  $receipt=Get-Content -LiteralPath (Join-Path $sandbox ".runtime/main-pane-launches/$($request.launchId).json") -Raw | ConvertFrom-Json
  Assert ($receipt.state -eq 'finished' -and $receipt.exitCode -eq 0 -and $receipt.host.pid -gt 0 -and $receipt.finishedAt) 'Host completion evidence was not recorded.'
  $request.launchId=[guid]::NewGuid().ToString()
  $request | ConvertTo-Json | Set-Content -LiteralPath $requestPath -Encoding UTF8
  [IO.File]::WriteAllText((Join-Path $sandbox 'run-pi-joye.ps1'), 'throw "fixture-start-failed"')
  $ErrorActionPreference='Continue'
  $null=& powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $sandbox 'launcher/main-pane-host.ps1') 2>&1
  $failedExit=$LASTEXITCODE; $ErrorActionPreference=$oldPreference
  $failedReceipt=Get-Content -LiteralPath (Join-Path $sandbox ".runtime/main-pane-launches/$($request.launchId).json") -Raw | ConvertFrom-Json
  Assert ($failedExit -ne 0 -and $failedReceipt.state -eq 'finished' -and $failedReceipt.exitCode -eq 1) 'Failed startup did not leave a terminal host receipt.'
  Assert (-not (Test-Path -LiteralPath $requestPath)) 'Failed startup left a replayable consumed request.'
  Assert ($receipt.launchId -ne $failedReceipt.launchId) 'A later failure reused the previous launch receipt.'
  Write-Output 'PASS: default-session host binding, literal session restoration and legacy-session rejection.'
} finally {
  Set-Location -LiteralPath $previousLocation
  foreach($key in $savedEnvironment.Keys) { [Environment]::SetEnvironmentVariable($key,$savedEnvironment[$key],'Process') }
  $resolved=[IO.Path]::GetFullPath($sandbox)
  $temporaryRoot=[IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\')+'\'
  if($resolved.StartsWith($temporaryRoot,[StringComparison]::OrdinalIgnoreCase) -and (Split-Path -Leaf $resolved) -like 'work-pi-main-host-*') {
    Remove-Item -LiteralPath $resolved -Recurse -Force
  }
}
