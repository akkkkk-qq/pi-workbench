param([string]$RealPiEntry)
$ErrorActionPreference = 'Stop'
$source = Split-Path -Parent $PSScriptRoot
$sandbox = Join-Path ([IO.Path]::GetTempPath()) ('workbench-bootstrap-' + [guid]::NewGuid())
$hostProcess = $null
$restartProcess = $null
$worker = $null
function Assert($condition, [string]$message) { if (-not $condition) { throw $message } }
function Invoke-TestCommand([string[]]$Arguments) {
  $line = (@('-NoProfile', '-File') + $Arguments | ForEach-Object { ConvertTo-WorkbenchArgument $_ }) -join ' '
  $testProcess = Start-Process powershell.exe -ArgumentList $line -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $sandbox 'command-out.txt') -RedirectStandardError (Join-Path $sandbox 'command-err.txt')
  # Cache the native handle before waiting: Windows PowerShell otherwise may lose ExitCode.
  $null = $testProcess.Handle
  try {
    Assert ($testProcess.WaitForExit(20000)) 'Test command timed out.'
    $testProcess.WaitForExit()
    return @{ exitCode = $testProcess.ExitCode; output = (Get-Content (Join-Path $sandbox 'command-out.txt') -Raw) }
  } finally {
    if (-not $testProcess.HasExited) { $testProcess.Kill() }
    $testProcess.Dispose()
  }
}
try {
  New-Item -ItemType Directory -Path $sandbox | Out-Null
  foreach ($name in @('launcher', 'config')) { Copy-Item -LiteralPath (Join-Path $source $name) -Destination $sandbox -Recurse }
  foreach ($name in @('agent.ps1', 'run-pi-joye.ps1', 'resolve-pi-runtime.ps1')) { Copy-Item -LiteralPath (Join-Path $source $name) -Destination $sandbox }
  $cliDir = Join-Path $sandbox 'runtimes/pi-1.0.0/node_modules/@earendil-works/pi-coding-agent/dist/bundle'
  New-Item -ItemType Directory -Path $cliDir -Force | Out-Null
  New-Item -ItemType Directory -Path (Join-Path $sandbox '.pi-agent-joye') | Out-Null
  '{}' | Set-Content (Join-Path $sandbox '.pi-agent-joye/settings.json')
  '{"schemaVersion":1,"name":"Test"}' | Set-Content (Join-Path $sandbox 'config/workbench.json')
  @'
const fs = require('fs');
if (process.argv.includes('--version')) { console.log('1.0.0'); process.exit(0); }
fs.writeFileSync('worker-observation.json', JSON.stringify({pid: process.pid, args: process.argv.slice(2), role: process.env.PI_AGENT_WORKSPACE_ROLE, model: process.env.PI_AGENT_RUNNER_MODEL}));
setTimeout(() => {}, 60000);
'@ | Set-Content (Join-Path $cliDir 'cli.js')
  . (Join-Path $sandbox 'launcher/common.ps1')
  . (Join-Path $sandbox 'launcher/health.ps1')
  $health = Invoke-TestCommand @((Join-Path $sandbox 'agent.ps1'), 'doctor', '-Json')
  Assert ($health.exitCode -eq 0) "Valid preflight failed (exit=$($health.exitCode)): $($health.output)"
  $healthReport = $health.output | ConvertFrom-Json
  Assert ($healthReport.status -eq 'warn' -and $healthReport.readiness -eq 'unverified') 'Optional missing Herdr should warn, not prove readiness.'
  # 在临时工作区验证独立浏览器体检分支，不连接真实账号或启动浏览器。
  $browserFixture = Join-Path $sandbox '.pi-agent-joye/browser'
  $browserScripts = Join-Path $sandbox 'agent-workspace/scripts'
  New-Item -ItemType Directory -Path $browserFixture, $browserScripts -Force | Out-Null
  '{}' | Set-Content (Join-Path $browserFixture 'browseros-neo.json')
  @'
if (!process.argv.includes('--configured') || !process.argv.includes('--json') || !process.argv.includes('--agent-dir')) process.exit(2);
console.log(JSON.stringify({schemaVersion:1,scopes:[{scope:'work',readyForTask:false,verdict:'fixture backend unavailable'}]}));
'@ | Set-Content (Join-Path $browserScripts 'browser-doctor.mjs')
  $browserHealth = Invoke-TestCommand @((Join-Path $sandbox 'agent.ps1'), 'doctor', '-Json')
  $browserCheck = @(($browserHealth.output | ConvertFrom-Json).checks | Where-Object { $_.id -eq 'browser-work' })
  Assert ($browserCheck.Count -eq 1 -and $browserCheck[0].status -eq 'warn' -and -not $browserCheck[0].readyForTask) 'Unavailable browser incorrectly reported ready.'
  Move-Item -LiteralPath (Join-Path $browserFixture 'browseros-neo.json') -Destination (Join-Path $browserFixture 'fixture-disabled.json')
  $configPath = Join-Path $sandbox 'config/workbench.json'
  $originalConfig = Get-Content $configPath -Raw
  '{"schemaVersion":1,"name":"Test","workerModel":"legacy/model"}' | Set-Content $configPath
  $health = Invoke-TestCommand @((Join-Path $sandbox 'agent.ps1'), 'doctor', '-Json')
  Assert ($health.exitCode -eq 1 -and ($health.output | ConvertFrom-Json).status -eq 'fail') 'Invalid configuration accepted.'
  Set-Content $configPath $originalConfig
  $previousRunnerModel = $env:PI_AGENT_RUNNER_MODEL
  Remove-Item Env:PI_AGENT_RUNNER_MODEL -ErrorAction SilentlyContinue
  Initialize-WorkbenchEnvironment
  Assert (-not $env:PI_AGENT_RUNNER_MODEL) 'Launcher injected a role model instead of leaving selection to Pi.'
  if ($null -ne $previousRunnerModel) {$env:PI_AGENT_RUNNER_MODEL = $previousRunnerModel}
  $env:PI_AGENT_RUNNER_MODEL = 'test/override'
  $argument = 'space "quote" trailing\'
  $line = (@('-NoProfile', '-File', (Join-Path $sandbox 'run-pi-joye.ps1'), '--test', $argument) | ForEach-Object { ConvertTo-WorkbenchArgument $_ }) -join ' '
  $hostProcess = Start-Process powershell.exe -ArgumentList $line -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $sandbox 'out.txt') -RedirectStandardError (Join-Path $sandbox 'err.txt')
  $record = Join-Path $sandbox '.runtime/workbench-instance.json'
  $deadline = [DateTime]::UtcNow.AddSeconds(15)
  while (-not (Test-Path $record) -and [DateTime]::UtcNow -lt $deadline -and -not $hostProcess.HasExited) { Start-Sleep -Milliseconds 100 }
  Assert (Test-Path $record) 'Main did not publish identity.'
  $state = Get-WorkbenchInstance
  Assert ($state.status -eq 'running') 'Live identity not recognized.'
  $worker = $state.process
  Assert ((Get-Content $record -Raw) -notmatch 'trailing|quote|--test') 'Startup arguments leaked into identity record.'
  $observation = Get-Content (Join-Path $sandbox 'worker-observation.json') -Raw | ConvertFrom-Json
  Assert ($observation.role -eq 'main' -and $observation.model -eq 'test/override') 'Role or environment precedence wrong.'
  Assert ($observation.args[1] -eq $argument) 'Argument quoting failed.'
  $status = Invoke-TestCommand @((Join-Path $sandbox 'agent.ps1'), 'status', '-Json')
  $statusReport = $status.output | ConvertFrom-Json
  Assert ($statusReport.instance.status -eq 'running' -and $statusReport.instance.readiness -eq 'unknown') 'A live process without a heartbeat was treated as ready.'
  $identityForHealth = Get-Content $record -Raw | ConvertFrom-Json
  $healthPath = Join-Path $sandbox '.runtime/workbench-health.json'
  $heartbeat = @{ schemaVersion = 1; instanceId = $identityForHealth.instanceId; pid = $worker.Id;
    generation = [guid]::NewGuid().ToString(); observedAt = [DateTime]::UtcNow.ToString('o'); lifecycle = 'ready';
    sessionReady = $true; activity = 'idle'; controlRuntime = $false; relayActive = $false;
    telegram = @{ configured = $true; ownership = 'unknown'; transport = 'unverified' } }
  $heartbeat | ConvertTo-Json | Set-Content $healthPath
  Assert ((Get-WorkbenchReadiness).status -eq 'extension_ready') 'Current bound heartbeat was not recognized.'
  $status = Invoke-TestCommand @((Join-Path $sandbox 'agent.ps1'), 'status', '-Json')
  $statusReport = $status.output | ConvertFrom-Json
  Assert ($statusReport.instance.readiness -eq 'extension_ready' -and $statusReport.taskState -eq 'not_assessed' -and $statusReport.health.workbench.telegram.transport -eq 'unverified') 'Extension readiness promoted transport or task success.'
  $heartbeat.instanceId = [guid]::NewGuid().ToString()
  $heartbeat | ConvertTo-Json | Set-Content $healthPath
  Assert ((Get-WorkbenchReadiness).status -eq 'unknown') 'Old boot heartbeat was trusted.'
  $heartbeat.instanceId = $identityForHealth.instanceId
  $heartbeat.pid = $worker.Id + 1
  $heartbeat | ConvertTo-Json | Set-Content $healthPath
  Assert ((Get-WorkbenchReadiness).status -eq 'unknown') 'Another process heartbeat was trusted.'
  $heartbeat.pid = $worker.Id
  $heartbeat.observedAt = [DateTime]::UtcNow.AddSeconds(-20).ToString('o')
  $heartbeat | ConvertTo-Json | Set-Content $healthPath
  $expired = Get-WorkbenchReadiness
  Assert ($expired.status -eq 'stale' -and $expired.telegram.ownership -eq 'unknown') 'Expired heartbeat retained ownership readiness.'
  $heartbeat.observedAt = [DateTime]::UtcNow.AddMinutes(1).ToString('o')
  $heartbeat | ConvertTo-Json | Set-Content $healthPath
  Assert ((Get-WorkbenchReadiness).status -eq 'unknown') 'Future heartbeat was trusted.'
  '{broken' | Set-Content $healthPath
  Assert ((Get-WorkbenchReadiness).status -eq 'unknown') 'Malformed heartbeat was trusted.'
  $heartbeat.observedAt = [DateTime]::UtcNow.ToString('o')
  $heartbeat.lifecycle = 'failed'
  $heartbeat | ConvertTo-Json | Set-Content $healthPath
  Assert ((Get-WorkbenchReadiness).status -eq 'failed') 'Extension failure was hidden.'
  $heartbeat.lifecycle = 'ready'
  $heartbeat.sessionReady = $false
  $heartbeat | ConvertTo-Json | Set-Content $healthPath
  Assert ((Get-WorkbenchReadiness).status -eq 'initialized') 'Factory initialization was confused with session readiness.'
  $heartbeat.sessionReady = 'true'
  $heartbeat | ConvertTo-Json | Set-Content $healthPath
  Assert ((Get-WorkbenchReadiness).status -eq 'unknown') 'Malformed heartbeat booleans were accepted.'
  $heartbeat.sessionReady = $true
  $heartbeat | ConvertTo-Json | Set-Content $healthPath
  $ErrorActionPreference = 'Continue'
  & powershell.exe -NoProfile -File (Join-Path $sandbox 'run-pi-joye.ps1') 2>$null
  $ErrorActionPreference = 'Stop'
  Assert ($LASTEXITCODE -ne 0) 'Duplicate main accepted.'
  $ErrorActionPreference = 'Continue'
  & powershell.exe -NoProfile -File (Join-Path $sandbox 'agent.ps1') stop 2>$null
  $ErrorActionPreference = 'Stop'
  Assert ($LASTEXITCODE -ne 0 -and -not $worker.HasExited) 'Default stop interrupted worker.'
  $original = Get-Content $record -Raw
  $identity = $original | ConvertFrom-Json
  $identity.creationTime = 'invalid'
  $identity | ConvertTo-Json | Set-Content $record
  Assert ((Get-WorkbenchInstance).status -eq 'unknown') 'Mismatched identity accepted.'
  $ErrorActionPreference = 'Continue'
  & powershell.exe -NoProfile -File (Join-Path $sandbox 'agent.ps1') stop -Force 2>$null
  $ErrorActionPreference = 'Stop'
  Assert ($LASTEXITCODE -ne 0 -and -not $worker.HasExited) 'Force stopped mismatched PID.'
  Set-Content $record $original
  $ErrorActionPreference = 'Continue'
  & powershell.exe -NoProfile -File (Join-Path $sandbox 'agent.ps1') stop -Force
  $ErrorActionPreference = 'Stop'
  Assert ($LASTEXITCODE -eq 0) 'Owned force stop failed.'
  Assert ($hostProcess.WaitForExit(10000)) 'Launcher did not release after stop.'
  Assert (-not (Test-Path $record)) 'Record not cleaned after exit.'
  Assert (-not (Test-Path $healthPath)) 'Own heartbeat not cleaned after exit.'
  # Active forced restart must release the old mutex and publish a different Pi identity.
  $hostProcess = Start-Process powershell.exe -ArgumentList $line -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $sandbox 'restart-old-out.txt') -RedirectStandardError (Join-Path $sandbox 'restart-old-err.txt')
  $deadline = [DateTime]::UtcNow.AddSeconds(10)
  while (-not (Test-Path $record) -and [DateTime]::UtcNow -lt $deadline -and -not $hostProcess.HasExited) { Start-Sleep -Milliseconds 100 }
  $state = Get-WorkbenchInstance
  Assert ($state.status -eq 'running') 'Restart fixture did not start.'
  $worker = $state.process
  $oldWorkerId = $worker.Id
  $restartLine = (@('-NoProfile', '-File', (Join-Path $sandbox 'agent.ps1'), 'restart', '-Force') | ForEach-Object { ConvertTo-WorkbenchArgument $_ }) -join ' '
  $restartProcess = Start-Process powershell.exe -ArgumentList $restartLine -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $sandbox 'restart-out.txt') -RedirectStandardError (Join-Path $sandbox 'restart-err.txt')
  $deadline = [DateTime]::UtcNow.AddSeconds(15)
  do {
    Start-Sleep -Milliseconds 100
    $state = Get-WorkbenchInstance
  } while (($state.status -ne 'running' -or $state.process.Id -eq $oldWorkerId) -and [DateTime]::UtcNow -lt $deadline -and -not $restartProcess.HasExited)
  Assert ($state.status -eq 'running' -and $state.process.Id -ne $oldWorkerId) 'Active forced restart did not publish a fresh instance.'
  $worker = $state.process
  $stop = Invoke-TestCommand @((Join-Path $sandbox 'agent.ps1'), 'stop', '-Force')
  Assert ($stop.exitCode -eq 0 -and $restartProcess.WaitForExit(10000)) 'Restarted instance failed to stop.'
  Assert (-not (Test-Path $record)) 'Restart left a stale identity.'
  # A supervisor is the owned root; only its live direct Pi child may report readiness.
  $supervisorDir = Join-Path $sandbox 'agent-workspace/src'
  New-Item -ItemType Directory -Path $supervisorDir -Force | Out-Null
  @'
import { spawn } from 'node:child_process';
const args = process.argv.slice(2);
const child = spawn(process.execPath, [args[args.indexOf('--pi-entry') + 1], ...args.slice(args.indexOf('--') + 1)], { stdio: 'inherit' });
child.on('exit', code => process.exit(code ?? 1));
'@ | Set-Content (Join-Path $supervisorDir 'pi-supervisor.mjs')
  $hostProcess = Start-Process powershell.exe -ArgumentList $line -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $sandbox 'supervised-out.txt') -RedirectStandardError (Join-Path $sandbox 'supervised-err.txt')
  $deadline = [DateTime]::UtcNow.AddSeconds(15)
  do {
    Start-Sleep -Milliseconds 100
    $state = Get-WorkbenchInstance
    $observation = Get-Content (Join-Path $sandbox 'worker-observation.json') -Raw | ConvertFrom-Json
    $piChild = Get-CimInstance Win32_Process -Filter "ProcessId = $($observation.pid)"
  } while (($state.status -ne 'running' -or -not $piChild -or $piChild.ParentProcessId -ne $state.process.Id) -and [DateTime]::UtcNow -lt $deadline)
  Assert ($state.status -eq 'running' -and $state.record.supervised -eq $true -and $piChild.ParentProcessId -eq $state.process.Id) 'Supervised entry did not own its child.'
  $worker = $state.process
  $heartbeat.instanceId = $state.record.instanceId
  $heartbeat.pid = [int]$observation.pid
  $heartbeat.observedAt = [DateTime]::UtcNow.ToString('o')
  $heartbeat | ConvertTo-Json | Set-Content $healthPath
  Assert ((Get-WorkbenchReadiness).status -eq 'extension_ready') 'Live supervised child heartbeat was rejected.'
  $heartbeat.pid = $PID
  $heartbeat | ConvertTo-Json | Set-Content $healthPath
  Assert ((Get-WorkbenchReadiness).status -eq 'unknown') 'Unrelated live process was accepted as supervised Pi.'
  $stop = Invoke-TestCommand @((Join-Path $sandbox 'agent.ps1'), 'stop', '-Force')
  Assert ($stop.exitCode -eq 0 -and $hostProcess.WaitForExit(10000)) 'Supervised main failed to stop.'
  Assert (-not (Get-Process -Id $observation.pid -ErrorAction SilentlyContinue)) 'Supervised Pi child survived forced stop.'
  'process.exit(7);' | Set-Content (Join-Path $cliDir 'cli.js')
  $quick = Invoke-TestCommand @((Join-Path $sandbox 'run-pi-joye.ps1'))
  Assert ($quick.exitCode -eq 7) "Fast worker exit code was not preserved (exit=$($quick.exitCode)): $($quick.output)"
  Assert (-not (Test-Path $record)) 'Fast exit left a record.'
  $restart = Invoke-TestCommand @((Join-Path $sandbox 'agent.ps1'), 'restart')
  Assert ($restart.exitCode -eq 7) 'Restart did not start fresh worker and preserve exit code.'
  $timeoutDetected = $false
  try { $null = Invoke-WorkbenchProbe ((Get-Command node.exe).Source) @('-e', 'setTimeout(() => {}, 10000)') 100 }
  catch { $timeoutDetected = $_.Exception.Message -eq 'Probe timed out.' }
  Assert $timeoutDetected 'Hung health probe did not time out.'
  if ($RealPiEntry) {
    Assert (Test-Path -LiteralPath $RealPiEntry -PathType Leaf) 'Real Pi entry missing.'
    $uri = (New-Object System.Uri([IO.Path]::GetFullPath($RealPiEntry))).AbsoluteUri | ConvertTo-Json -Compress
    "import($uri);" | Set-Content (Join-Path $cliDir 'cli.js')
    $real = Invoke-TestCommand @((Join-Path $sandbox 'run-pi-joye.ps1'), '--version')
    Assert ($real.exitCode -eq 0 -and $real.output -match '(?m)^\d+\.\d+\.\d+\s*$') 'Real Pi bootstrap version smoke failed.'
    Assert (-not (Test-Path $record)) 'Real Pi version smoke left an instance.'
    'PASS: Real installed Pi --version through bootstrap with isolated agent directory (no model/Telegram).'
  }
  'PASS: Windows lifecycle, quoting, precedence, duplicate start, PID mismatch, guarded/forced stop, fast exit, restart and JSON health/config validation.'
} finally {
  if ($worker -and -not $worker.HasExited) { $worker.Kill() }
  if ($hostProcess -and -not $hostProcess.HasExited) { $hostProcess.Kill() }
  if ($restartProcess -and -not $restartProcess.HasExited) { $restartProcess.Kill() }
  # This test owns only its GUID-named temporary directory.
  $resolved = [IO.Path]::GetFullPath($sandbox)
  Assert ($resolved.StartsWith([IO.Path]::GetFullPath([IO.Path]::GetTempPath()), [StringComparison]::OrdinalIgnoreCase)) 'Unsafe cleanup path.'
  Remove-Item -LiteralPath $resolved -Recurse -Force
}

