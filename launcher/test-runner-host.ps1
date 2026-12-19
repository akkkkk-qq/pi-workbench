$ErrorActionPreference = 'Stop'
$fixtureRoot = Join-Path ([IO.Path]::GetTempPath()) ('work-pi-runner-host-' + [guid]::NewGuid())
$fixtureSource = Split-Path -Parent $PSScriptRoot
$fixtureSavedEnvironment = @{}
$fixturePreviousLocation = (Get-Location).Path
function Assert($Value, [string]$Message) { if (-not $Value) { throw $Message } }
try {
  New-Item -ItemType Directory -Path $fixtureRoot | Out-Null
  foreach ($name in @('launcher', 'config')) { Copy-Item -LiteralPath (Join-Path $fixtureSource $name) -Destination $fixtureRoot -Recurse }
  foreach ($name in @('run-pi-joye.ps1', 'resolve-pi-runtime.ps1')) { Copy-Item -LiteralPath (Join-Path $fixtureSource $name) -Destination $fixtureRoot }
  $fixtureCliDir = Join-Path $fixtureRoot 'runtimes/pi-1.0.0/node_modules/@earendil-works/pi-coding-agent/dist/bundle'
  New-Item -ItemType Directory -Path $fixtureCliDir,(Join-Path $fixtureRoot '.pi-agent-joye') -Force | Out-Null
  '{"schemaVersion":1,"name":"Isolated host policy","herdr":{"mode":"disabled"}}' | Set-Content -LiteralPath (Join-Path $fixtureRoot 'config/workbench.json')
  @'
const fs = require('fs');
fs.writeFileSync('host-observation.json', JSON.stringify({host:process.env.PI_AGENT_RUNNER_HOST ?? null,role:process.env.PI_AGENT_WORKSPACE_ROLE,instance:process.env.PI_AGENT_WORKBENCH_INSTANCE_ID,health:process.env.PI_AGENT_WORKBENCH_HEALTH_PATH,stop:process.env.PI_AGENT_WORKBENCH_STOP_PATH,crash:process.env.PI_AGENT_CRASH_RECOVERY_STATUS_PATH}));
setTimeout(() => {}, 1000);
'@ | Set-Content -LiteralPath (Join-Path $fixtureCliDir 'cli.js')
  $fixtureKeys = @('PI_AGENT_RUNNER_HOST','PI_AGENT_WORKSPACE_ROLE','PI_AGENT_WORKBENCH_HEALTH_PATH','PI_AGENT_WORKBENCH_INSTANCE_ID','PI_AGENT_WORKBENCH_STOP_PATH','PI_AGENT_CRASH_RECOVERY_STATUS_PATH','PI_AGENT_PI_SUPERVISOR','PI_CODING_AGENT_DIR','npm_config_cache','Path')
  foreach ($key in $fixtureKeys) { $fixtureSavedEnvironment[$key] = [Environment]::GetEnvironmentVariable($key) }
  $env:PI_AGENT_PI_SUPERVISOR='off'
  foreach ($fixtureHost in @($null,'herdr','detached')) {
    [Environment]::SetEnvironmentVariable('PI_AGENT_RUNNER_HOST',$fixtureHost,'Process')
    foreach ($key in $fixtureKeys[1..5]) { [Environment]::SetEnvironmentVariable($key,"before-$key",'Process') }
    & (Join-Path $fixtureRoot 'run-pi-joye.ps1')
    Assert ($LASTEXITCODE -eq 0) 'Sandbox main entry failed.'
    $fixtureObservation = Get-Content -LiteralPath (Join-Path $fixtureRoot 'host-observation.json') -Raw | ConvertFrom-Json
    Assert ($fixtureObservation.host -eq $fixtureHost) 'Main entry overwrote the caller host policy.'
    Assert ($fixtureObservation.role -eq 'main') 'Fake runtime did not run as the managed main instance.'
    Assert ($fixtureObservation.instance -and $fixtureObservation.instance -ne 'before-PI_AGENT_WORKBENCH_INSTANCE_ID') 'Main instance identity was not scoped to this invocation.'
    Assert ($fixtureObservation.health -eq (Join-Path $fixtureRoot '.runtime/workbench-health.json')) 'Main health environment was not sandbox bound.'
    Assert ($fixtureObservation.stop -eq (Join-Path $fixtureRoot '.runtime/workbench-stop.json')) 'Stop path was not sandbox bound.'
    Assert ($fixtureObservation.crash -eq (Join-Path $fixtureRoot '.runtime/workbench-crash-recovery.json')) 'Crash recovery path was not sandbox bound.'
    Assert ([Environment]::GetEnvironmentVariable('PI_AGENT_RUNNER_HOST') -eq $fixtureHost) 'Caller host policy changed after return.'
    foreach ($key in $fixtureKeys[1..5]) { Assert ([Environment]::GetEnvironmentVariable($key) -eq "before-$key") "Temporary environment was not restored: $key" }
    Assert (-not (Test-Path -LiteralPath (Join-Path $fixtureRoot '.runtime/workbench-instance.json'))) 'Completed main left an active instance record.'
  }
  Write-Output 'PASS: real main entry preserves absent/herdr/detached host policy and restores scoped main environment.'
} finally {
  Set-Location -LiteralPath $fixturePreviousLocation
  foreach ($key in $fixtureSavedEnvironment.Keys) { [Environment]::SetEnvironmentVariable($key,$fixtureSavedEnvironment[$key],'Process') }
  $fixtureResolved = [IO.Path]::GetFullPath($fixtureRoot)
  $fixtureTempRoot = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\')+'\'
  if ($fixtureResolved.StartsWith($fixtureTempRoot,[StringComparison]::OrdinalIgnoreCase) -and (Split-Path -Leaf $fixtureResolved) -like 'work-pi-runner-host-*') {
    Remove-Item -LiteralPath $fixtureResolved -Recurse -Force
  }
}
