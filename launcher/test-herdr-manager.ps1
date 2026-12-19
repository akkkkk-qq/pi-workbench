$ErrorActionPreference = 'Stop'
$source = Split-Path -Parent $PSScriptRoot
$sandbox = Join-Path ([IO.Path]::GetTempPath()) ('workbench-herdr-' + [guid]::NewGuid())
$servers = New-Object 'System.Collections.Generic.List[object]'
$mainHost = $null
function Assert($condition, [string]$message) { if (-not $condition) { throw $message } }
function Wait-Instance([string]$Name) {
  $deadline = [DateTime]::UtcNow.AddSeconds(10)
  do { $instance = Get-WorkbenchInstance $Name; if ($instance.status -eq 'running') { return $instance }; Start-Sleep -Milliseconds 100 } while ([DateTime]::UtcNow -lt $deadline)
  throw 'Managed instance did not become observable.'
}
try {
  New-Item -ItemType Directory -Path $sandbox | Out-Null
  foreach ($name in @('launcher', 'config')) { Copy-Item -LiteralPath (Join-Path $source $name) -Destination $sandbox -Recurse }
  foreach ($name in @('agent.ps1', 'run-pi-joye.ps1', 'resolve-pi-runtime.ps1')) { Copy-Item -LiteralPath (Join-Path $source $name) -Destination $sandbox }
  $shimDirectory = Join-Path $sandbox 'agent-workspace/scripts'
  New-Item -ItemType Directory -Path $shimDirectory -Force | Out-Null
  Copy-Item -LiteralPath (Join-Path $source 'agent-workspace/scripts/normalize-pi-launchers.ps1') -Destination $shimDirectory
  $piRoot = Join-Path $sandbox 'runtimes/pi-1.0.0/node_modules'
  New-Item -ItemType Directory -Path (Join-Path $piRoot '.bin') -Force | Out-Null
  New-Item -ItemType Directory -Path (Join-Path $piRoot '@earendil-works/pi-coding-agent/dist/bundle') -Force | Out-Null
  '"$basedir/../@earendil-works/pi-coding-agent/dist/bundle/cli.js"' | Set-Content (Join-Path $piRoot '.bin/pi.ps1')
  '"%dp0%\..\@earendil-works\pi-coding-agent\dist\bundle\cli.js"' | Set-Content (Join-Path $piRoot '.bin/pi.cmd')
  'if(process.argv.includes("--version")){console.log("1.0.0");process.exit(0)};setTimeout(()=>{},60000);' | Set-Content (Join-Path $piRoot '@earendil-works/pi-coding-agent/dist/bundle/cli.js')
  New-Item -ItemType Directory -Path (Join-Path $sandbox '.pi-agent-joye') | Out-Null
  '{}' | Set-Content (Join-Path $sandbox '.pi-agent-joye/settings.json')
  $configPath = Join-Path $sandbox 'config/workbench.json'
  '{"schemaVersion":1,"name":"Test","herdr":{"mode":"required","readyTimeoutMs":1000}}' | Set-Content $configPath
  $herdrRoot = Join-Path $sandbox 'herdr'
  New-Item -ItemType Directory -Path $herdrRoot | Out-Null
  $fakeBinary = Join-Path $herdrRoot 'herdr.exe'
  # A local console fixture only: no socket, model, Telegram, real session or real Herdr data.
  Add-Type -OutputAssembly $fakeBinary -OutputType ConsoleApplication -TypeDefinition @'
using System;
using System.IO;
using System.Diagnostics;
using System.Threading;
public class FakeHerdr {
  public static int Main(string[] args) {
    string root = AppDomain.CurrentDomain.BaseDirectory;
    string modeFile = Path.Combine(root, "mode.txt");
    string mode = File.Exists(modeFile) ? File.ReadAllText(modeFile).Trim() : "normal";
    string pidFile = Path.Combine(root, "server.pid");
    if (args.Length == 2 && args[0] == "status" && args[1] == "server") {
      if (mode == "unknown") { Console.WriteLine("unrecognized"); return 0; }
      bool running = false;
      try { running = !Process.GetProcessById(Int32.Parse(File.ReadAllText(pidFile))).HasExited; } catch {}
      Console.WriteLine("status: " + ((running && mode != "never-ready") ? "running" : "not running"));
      return 0;
    }
    if (args.Length == 1 && args[0] == "server") {
      string countFile = Path.Combine(root, "launch-count.txt");
      int count = File.Exists(countFile) ? Int32.Parse(File.ReadAllText(countFile)) : 0;
      File.WriteAllText(countFile, (count + 1).ToString());
      File.WriteAllText(pidFile, Process.GetCurrentProcess().Id.ToString());
      File.WriteAllText(Path.Combine(root, "role.txt"), Environment.GetEnvironmentVariable("PI_AGENT_WORKSPACE_ROLE") ?? "");
      Thread.Sleep(60000); return 0;
    }
    return 1;
  }
}
'@
  . (Join-Path $sandbox 'launcher/common.ps1')
  . (Join-Path $sandbox 'launcher/health.ps1')
  . (Join-Path $sandbox 'launcher/runtime-manager.ps1')
  Initialize-WorkbenchEnvironment
  $env:PI_AGENT_WORKSPACE_ROLE = 'main'
  $result = Start-WorkbenchHerdr
  Assert ($result.status -eq 'running' -and $result.ownership -eq 'managed') 'Managed Herdr failed to start.'
  Assert ((Get-Content (Join-Path $herdrRoot 'role.txt')) -eq 'interactive' -and $env:PI_AGENT_WORKSPACE_ROLE -eq 'main') 'Herdr inherited coordinator role or caller role was not restored.'
  $instance = Wait-Instance 'herdr-instance.json'
  $servers.Add($instance.process)
  $result = Start-WorkbenchHerdr
  Assert ($result.ownership -eq 'managed' -and (Get-Content (Join-Path $herdrRoot 'launch-count.txt')) -eq '1') 'Repeated start duplicated server.'
  $probe = Invoke-WorkbenchProbe ((Get-Command powershell.exe).Source) @('-NoProfile', '-File', (Join-Path $sandbox 'agent.ps1'), 'stop')
  Assert ($probe.exitCode -eq 0) "Stop without Pi failed: $($probe.exitCode) $($probe.output)"
  Assert (-not $instance.process.HasExited) 'Default stop interrupted Herdr.'
  $record = Join-Path $sandbox '.runtime/herdr-instance.json'
  $original = Get-Content $record -Raw
  $identity = $original | ConvertFrom-Json
  $identity.creationTime = 'wrong'
  $identity | ConvertTo-Json | Set-Content $record
  $rejected = $false
  try { $null = Stop-WorkbenchHerdr } catch { $rejected = $true }
  Assert ($rejected -and -not $instance.process.HasExited) 'Invalid Herdr identity was stopped.'
  Set-Content $record $original
  $null = Stop-WorkbenchHerdr
  Assert ((Get-WorkbenchInstance 'herdr-instance.json').status -eq 'stopped') 'Owned stop unconfirmed.'
  Remove-Item -LiteralPath $record
  $external = Start-Process $fakeBinary -ArgumentList 'server' -WindowStyle Hidden -PassThru
  $servers.Add($external)
  $deadline = [DateTime]::UtcNow.AddSeconds(5)
  do { Start-Sleep -Milliseconds 100; $observation = Get-WorkbenchHerdrObservation } while ($observation.status -ne 'running' -and [DateTime]::UtcNow -lt $deadline)
  $result = Start-WorkbenchHerdr
  Assert ($result.ownership -eq 'external' -and -not (Test-Path $record)) 'External server was adopted.'
  $null = Stop-WorkbenchHerdr
  Assert (-not $external.HasExited) 'External server was stopped.'
  $external.Kill(); $external.WaitForExit()
  'unknown' | Set-Content (Join-Path $herdrRoot 'mode.txt')
  $rejected = $false
  try { $null = Start-WorkbenchHerdr } catch { $rejected = $true }
  Assert ($rejected -and (Get-Content (Join-Path $herdrRoot 'launch-count.txt')) -eq '2') 'Unknown status caused duplicate launch.'
  $requiredConfig = Get-Content $configPath -Raw
  '{"schemaVersion":1,"name":"Test","herdr":{"mode":"auto"}}' | Set-Content $configPath
  $result = Start-WorkbenchHerdr
  Assert ($result.status -eq 'degraded') 'Auto mode did not preserve unknown service status as degraded.'
  '{"schemaVersion":1,"name":"Test","herdr":{"mode":"disabled"}}' | Set-Content $configPath
  $result = Start-WorkbenchHerdr
  Assert ($result.status -eq 'disabled' -and (Get-Content (Join-Path $herdrRoot 'launch-count.txt')) -eq '2') 'Disabled mode launched a server.'
  '{"schemaVersion":1,"name":"Test","herdr":{"mode":"invalid"}}' | Set-Content $configPath
  $rejected = $false
  try { $null = Get-WorkbenchConfig } catch { $rejected = $true }
  Assert $rejected 'Invalid Herdr mode accepted.'
  Set-Content $configPath $requiredConfig
  'never-ready' | Set-Content (Join-Path $herdrRoot 'mode.txt')
  $rejected = $false
  try { $null = Start-WorkbenchHerdr } catch { $rejected = $true }
  $instance = Wait-Instance 'herdr-instance.json'
  $servers.Add($instance.process)
  Assert $rejected 'Required server readiness timeout was accepted.'
  Assert ((Get-WorkbenchHealth).status -eq 'fail') 'Required server failed readiness but doctor passed.'
  try { $null = Start-WorkbenchHerdr } catch {}
  Assert ((Get-Content (Join-Path $herdrRoot 'launch-count.txt')) -eq '3') 'Timeout retry launched another live server.'
  $null = Stop-WorkbenchHerdr
  'normal' | Set-Content (Join-Path $herdrRoot 'mode.txt')
  # Pi 与 Herdr 独立启停，先显式启动受管服务。
  $null = Start-WorkbenchHerdr
  $instance = Wait-Instance 'herdr-instance.json'
  $servers.Add($instance.process)
  $mainLine = (@('-NoProfile', '-File', (Join-Path $sandbox 'agent.ps1'), 'start') | ForEach-Object { ConvertTo-WorkbenchArgument $_ }) -join ' '
  $mainHost = Start-Process powershell.exe -ArgumentList $mainLine -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $sandbox 'main-out.txt') -RedirectStandardError (Join-Path $sandbox 'main-err.txt')
  $pi = Wait-Instance 'workbench-instance.json'
  $probe = Invoke-WorkbenchProbe ((Get-Command powershell.exe).Source) @('-NoProfile', '-File', (Join-Path $sandbox 'agent.ps1'), 'stop')
  Assert ($probe.exitCode -eq 1 -and -not $pi.process.HasExited) 'Default stop must refuse to interrupt managed Pi.'
  Assert (-not $instance.process.HasExited) 'Default stop interrupted Herdr while Pi was running.'
  $probe = Invoke-WorkbenchProbe ((Get-Command powershell.exe).Source) @('-NoProfile', '-File', (Join-Path $sandbox 'agent.ps1'), 'stop', '-Force')
  Assert ($probe.exitCode -eq 0) "Forced Pi stop failed: $($probe.exitCode) $($probe.output)"
  Assert ($mainHost.WaitForExit(5000) -and $pi.process.HasExited) 'Managed Pi did not exit.'
  Assert (-not $instance.process.HasExited) 'Forced Pi stop interrupted Herdr.'
  $null = Stop-WorkbenchHerdr
  # Inject failed identity observation after spawning. The durable intent must
  # prevent retrying the unknown external side effect, not create a second server.
  function Get-CimInstance { throw 'Injected identity observation failure.' }
  $rejected = $false
  try { $null = Start-WorkbenchHerdr } catch { $rejected = $true }
  Remove-Item Function:Get-CimInstance
  Assert ($rejected -and (Get-WorkbenchInstance 'herdr-instance.json').status -eq 'unknown') 'Failed publication lost durable startup uncertainty.'
  $deadline = [DateTime]::UtcNow.AddSeconds(5)
  do { Start-Sleep -Milliseconds 100; $fixturePid = [int](Get-Content (Join-Path $herdrRoot 'server.pid')) } while ($fixturePid -eq $instance.process.Id -and [DateTime]::UtcNow -lt $deadline)
  $unconfirmed = Get-Process -Id $fixturePid
  $servers.Add($unconfirmed)
  $count = Get-Content (Join-Path $herdrRoot 'launch-count.txt')
  try { $null = Start-WorkbenchHerdr } catch {}
  Assert ((Get-Content (Join-Path $herdrRoot 'launch-count.txt')) -eq $count) 'Unknown startup intent allowed duplicate launch.'
  'PASS: Herdr managed startup/reuse, external ownership, guarded stop, identity mismatch, readiness timeout, duplicate prevention and independent Pi and Herdr lifecycle.'
} finally {
  foreach ($server in $servers) { if (-not $server.HasExited) { $server.Kill(); $server.WaitForExit() } }
  if ($mainHost -and -not $mainHost.HasExited) { $mainHost.Kill() }
  if ($pi -and -not $pi.process.HasExited) { $pi.process.Kill() }
  $resolved = [IO.Path]::GetFullPath($sandbox)
  Assert ($resolved.StartsWith([IO.Path]::GetFullPath([IO.Path]::GetTempPath()), [StringComparison]::OrdinalIgnoreCase)) 'Unsafe cleanup path.'
  Remove-Item -LiteralPath $resolved -Recurse -Force
}
