function Initialize-WorkbenchHerdrEnvironment {
  $piBin = Get-PiRuntimeBinDir $WorkbenchRoot
  # Retain the established Windows shim fix; never install a second runtime.
  & (Join-Path $WorkbenchRoot 'agent-workspace/scripts/normalize-pi-launchers.ps1') -WorkbenchCommands | Out-Null
  $env:Path = "$(Join-Path $WorkbenchRoot 'launcher/bin');$(Join-Path $WorkbenchRoot 'claude-runtime/node_modules/.bin');$piBin;D:\Git\bin;$env:Path"
}

function Start-WorkbenchHerdr {
  $options = Get-WorkbenchHerdrOptions
  if ($options.mode -eq 'disabled') { return @{ status = 'disabled'; ownership = 'none'; detail = 'Herdr startup disabled by configuration.' } }
  # The default Herdr socket is shared by checkouts; serialize our starters per Windows session.
  $mutex = New-Object System.Threading.Mutex($false, 'Local\AgentWorkbench-Herdr-Startup')
  $owned = $false
  try {
    try { $owned = $mutex.WaitOne(1000) } catch [System.Threading.AbandonedMutexException] { $owned = $true }
    if (-not $owned) { throw 'Another launcher is preparing Herdr; retry after checking status.' }
    $instance = Get-WorkbenchInstance 'herdr-instance.json'
    if ($instance.status -eq 'unknown') { throw 'Herdr process ownership is unknown; inspect its record before starting.' }
    $observation = Get-WorkbenchHerdrObservation
    if ($observation.status -eq 'running') {
      return @{ status = 'running'; ownership = $(if ($instance.status -eq 'running') { 'managed' } else { 'external' }); detail = 'Existing Herdr reused; no server created or adopted.' }
    }
    if ($observation.status -ne 'stopped') { throw $observation.detail }
    if ($instance.status -eq 'running') { throw 'Recorded Herdr process is alive but server is not ready; no duplicate server started.' }
    Initialize-WorkbenchHerdrEnvironment
    $binary = Join-Path $WorkbenchRoot 'herdr/herdr.exe'
    $recordPath = Join-Path $WorkbenchRoot '.runtime/herdr-instance.json'
    New-Item -ItemType Directory -Path (Split-Path -Parent $recordPath) -Force | Out-Null
    # Persist uncertainty before the external side effect. A crash or failed identity
    # publication must not make an already-created server look safe to launch again.
    $temporary = "$recordPath.$PID.tmp"
    @{ schemaVersion = 1; state = 'starting'; startedAt = [DateTime]::UtcNow.ToString('o') } | ConvertTo-Json | Set-Content -LiteralPath $temporary -Encoding UTF8
    Move-Item -LiteralPath $temporary -Destination $recordPath -Force
    $previousRole = $env:PI_AGENT_WORKSPACE_ROLE
    try {
      $env:PI_AGENT_WORKSPACE_ROLE = 'interactive'
      $server = Start-Process -FilePath $binary -ArgumentList 'server' -WorkingDirectory $WorkbenchRoot -WindowStyle Hidden -PassThru
      $null = $server.Handle
    } finally {
      if ($null -eq $previousRole) { Remove-Item Env:PI_AGENT_WORKSPACE_ROLE -ErrorAction SilentlyContinue }
      else { $env:PI_AGENT_WORKSPACE_ROLE = $previousRole }
    }
    try {
      $creationTime = $server.StartTime.ToUniversalTime().ToString('o')
      $info = Get-CimInstance Win32_Process -Filter "ProcessId = $($server.Id)"
      if (-not $info -or $server.HasExited) { throw 'Herdr exited before its headless server identity was recorded.' }
      $temporary = "$recordPath.$PID.tmp"
      @{ schemaVersion = 1; pid = $server.Id; creationTime = $creationTime; executable = $info.ExecutablePath; commandLineHash = (Get-WorkbenchHash $info.CommandLine) } | ConvertTo-Json | Set-Content -LiteralPath $temporary -Encoding UTF8
      Move-Item -LiteralPath $temporary -Destination $recordPath -Force
      $deadline = [DateTime]::UtcNow.AddMilliseconds($options.readyTimeoutMs)
      do {
        if ($server.HasExited) { throw 'Managed Herdr server exited before readiness.' }
        $remaining = [int][Math]::Max(1, ($deadline - [DateTime]::UtcNow).TotalMilliseconds)
        $observation = Get-WorkbenchHerdrObservation ([Math]::Min(1000, $remaining))
        if ($observation.status -eq 'running') { return @{ status = 'running'; ownership = 'managed'; detail = 'Managed headless Herdr reports ready; worker readiness unverified.' } }
        Start-Sleep -Milliseconds 100
      } while ([DateTime]::UtcNow -lt $deadline)
      throw 'Herdr did not report readiness before the deadline. Identity retained; no automatic kill or duplicate retry.'
    } finally {
      if ($temporary) { Remove-Item -LiteralPath $temporary -ErrorAction SilentlyContinue }
      $server.Dispose()
    }
  } catch {
    if ($options.mode -eq 'required') { throw }
    return @{ status = 'degraded'; ownership = 'unverified'; detail = $_.Exception.Message }
  } finally {
    if ($owned) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
  }
}

function Stop-WorkbenchHerdr {
  $instance = Get-WorkbenchInstance 'herdr-instance.json'
  if ($instance.status -eq 'unknown') { throw 'Herdr identity is unknown; no process stopped.' }
  if ($instance.status -ne 'running') { return 'No live owned Herdr process; external servers were not stopped.' }
  & taskkill.exe /PID $instance.process.Id /T /F | Out-Null
  if ($LASTEXITCODE -ne 0 -or -not $instance.process.WaitForExit(5000)) { throw 'Managed Herdr stop could not be confirmed.' }
  # Retain the receipt as stopped rather than deleting another starter's new record.
  return 'Owned Herdr process tree stopped; pane/worker outcomes require reconciliation.'
}
