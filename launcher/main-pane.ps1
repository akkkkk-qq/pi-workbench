# Windows 固定主窗格适配；主 Pi 与日常窗口共用 default 会话，只操作已登记的窗格。
. (Join-Path $PSScriptRoot 'main-pane-launch.ps1')

function Get-MainPaneBootTime { return (Get-CimInstance Win32_OperatingSystem -ErrorAction Stop).LastBootUpTime.ToUniversalTime() }
function Get-MainPaneHostProcess([int]$ProcessId) { return Get-Process -Id $ProcessId -ErrorAction SilentlyContinue }

function Test-MainPaneServerStartupEnded($Intent) {
  if (-not $Intent.pid) { return $false }
  try {
    $candidate = Get-MainPaneHostProcess $Intent.pid
    if (-not $candidate) { return $true }
    # startedAt 在启动后写入。晚于记录才创建的进程复用了 PID，不能据此停止它。
    if (-not $Intent.startedAt -or -not $candidate.StartTime) { return $false }
    $recorded = [DateTimeOffset]$Intent.startedAt
    return $candidate.StartTime.ToUniversalTime() -gt $recorded.UtcDateTime.AddSeconds(2)
  } catch { return $false }
}

function Test-MainPaneSameBinding($Binding, $Layout) {
  return ($Binding -and $Binding.session -eq 'default' -and $Binding.paneId -eq $Layout.paneId -and
    $Binding.tabId -eq $Layout.tabId -and $Binding.workspaceId -eq $Layout.workspaceId)
}

function Get-MainPaneLaunchRecovery($Layout, $Instance, $ProcessInfo) {
  # 空闲 shell 和不存在的请求都不是单独的恢复证明；还须有明确结束或开机证据。
  if ($Instance.status -notin @('stopped','unmanaged') -or -not $ProcessInfo.shell_pid -or
      @($ProcessInfo.foreground_processes | Where-Object { $_.pid -ne $ProcessInfo.shell_pid }).Count -or
      (Test-Path -LiteralPath (Join-Path $WorkbenchRoot '.runtime/main-pane-start.json'))) { return $null }
  $receipt = $null
  try {
    if ($Layout.launchId) {
      $receiptPath = Get-MainPaneLaunchPath $WorkbenchRoot $Layout.launchId
      if (Test-Path -LiteralPath $receiptPath) {
        $receipt = Get-Content -LiteralPath $receiptPath -Raw | ConvertFrom-Json
        if ($receipt.schemaVersion -eq 1 -and $receipt.root -eq $WorkbenchRoot -and
            $receipt.launchId -eq $Layout.launchId -and (Test-MainPaneSameBinding $receipt $Layout) -and
            $receipt.state -eq 'finished' -and $receipt.host.pid -gt 0 -and $receipt.host.creationTime -and $receipt.finishedAt) {
          $created = Convert-MainPaneUtcDate $receipt.host.creationTime
          $finished = Convert-MainPaneUtcDate $receipt.finishedAt
          # 与回执一样使用 Get-Process 精度，避免 CIM 微秒截断把活 host 误判为 PID 复用。
          $hostProcess = Get-MainPaneHostProcess $receipt.host.pid
          if ($finished -ge $created -and $finished -le [DateTime]::UtcNow -and
              (-not $hostProcess -or ($hostProcess.StartTime -and $hostProcess.StartTime.ToUniversalTime().Ticks -ne $created.Ticks))) {
            return 'host_finished'
          }
        }
      }
    }
    if ($Instance.status -ne 'stopped') { return $null }
    $record = Get-Content -LiteralPath (Join-Path $WorkbenchRoot '.runtime/workbench-instance.json') -Raw | ConvertFrom-Json
    if ($record.schemaVersion -ne 1 -or -not $record.instanceId -or -not $record.creationTime) { return $null }
    $boot = Get-MainPaneBootTime
    $created = Convert-MainPaneUtcDate $record.creationTime
    $intentAt = if ($Layout.launchRequestedAt) { Convert-MainPaneUtcDate $Layout.launchRequestedAt }
      else { (Get-Item -LiteralPath (Join-Path $WorkbenchRoot '.runtime/main-pane.json')).LastWriteTimeUtc }
    $shell = Get-MainPaneProcess $ProcessInfo.shell_pid
    if ($boot -le [DateTime]::UtcNow -and $created -lt $boot -and $intentAt -lt $boot -and
        $shell -and $shell.CreationDate -and $shell.CreationDate.ToUniversalTime() -ge $boot) {
      if (Test-MainPaneSameBinding $record.mainPane $Layout) { return 'previous_boot' }
      # 旧部署可能漏写实例的 mainPane；只接受同一 launch 的真实 host 回执作为绑定证据。
      # 跨开机证明 host 已结束，不将遗留 running 回执改写成 finished 或业务成功。
      if (-not $record.mainPane -and $receipt -and $receipt.schemaVersion -eq 1 -and
          $receipt.root -eq $WorkbenchRoot -and $receipt.launchId -eq $Layout.launchId -and
          (Test-MainPaneSameBinding $receipt $Layout) -and $receipt.state -eq 'running' -and
          $receipt.host.pid -gt 0 -and $receipt.host.creationTime -and $receipt.startedAt) {
        $hostCreated = Convert-MainPaneUtcDate $receipt.host.creationTime
        $hostStarted = Convert-MainPaneUtcDate $receipt.startedAt
        if ($intentAt -le $hostCreated -and $hostCreated -le $hostStarted -and $hostStarted -le $created) {
          return 'previous_boot_host'
        }
      }
    }
  } catch {
    # 身份查询、日期或回执损坏时保留未知；不按超时推断成功或允许重发。
    return $null
  }
  return $null
}

function Resolve-MainPaneLaunch($Layout, $Instance, $ProcessInfo) {
  $reason = Get-MainPaneLaunchRecovery $Layout $Instance $ProcessInfo
  if (-not $reason) { throw 'Previous launch outcome is unknown. No automatic resubmission; inspect launcher/main-pane launch evidence.' }
  $audit = Join-Path $WorkbenchRoot ('.runtime/main-pane-recoveries/' + [guid]::NewGuid() + '.json')
  New-Item -ItemType Directory -Path (Split-Path -Parent $audit) -Force | Out-Null
  @{schemaVersion=1;observedAt=[DateTime]::UtcNow.ToString('o');reason=$reason;previousLayout=$Layout} |
    ConvertTo-Json -Depth 7 | Set-Content -LiteralPath $audit -Encoding UTF8
  $Layout.state = 'created'
  Save-MainPaneLayout $Layout
  Write-Host "Previous main launch ended ($reason); starting a new main with the current arguments."
}

function Invoke-MainPaneHerdr([string[]]$Arguments) {
  $probe = Invoke-WorkbenchProbe (Join-Path $WorkbenchRoot 'herdr/herdr.exe') (@('--session', 'default') + $Arguments) 10000
  if ($probe.exitCode -ne 0) { throw "Main workspace command failed: $($Arguments[0]). No automatic retry of writes." }
  return ($probe.output | ConvertFrom-Json).result
}

function Save-MainPaneLayout($Layout) {
  $path = Join-Path $WorkbenchRoot '.runtime/main-pane.json'
  New-Item -ItemType Directory -Path (Split-Path -Parent $path) -Force | Out-Null
  $temp = "$path.$PID.tmp"
  $Layout | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $temp -Encoding UTF8
  Move-Item -LiteralPath $temp -Destination $path -Force
}

function Get-MainPaneProcess([int]$ProcessId) { return Get-CimInstance Win32_Process -Filter "ProcessId = $ProcessId" -ErrorAction Stop }

function Assert-MainPaneBinding($Instance, $Layout, $ProcessInfo) {
  $binding = $Instance.record.mainPane
  if (-not $binding -or $binding.session -ne 'default' -or $binding.paneId -ne $Layout.paneId -or
      $binding.tabId -ne $Layout.tabId -or $binding.workspaceId -ne $Layout.workspaceId) {
    throw 'The live main is not bound to this workspace. Preserve it; a deliberate idle-session handoff is required.'
  }
  $pids = @($ProcessInfo.foreground_processes | ForEach-Object { $_.pid })
  $matched = $pids -contains $Instance.record.pid
  if (-not $matched -and $Instance.record.supervised -eq $true) {
    # Herdr 报告前台 Pi，管理记录绑定其监督器；同时核对真实父子关系与创建时间。
    foreach ($processId in $pids) {
      $candidateId = $processId
      $seen = @{}
      for ($depth=0; $depth -lt 32 -and $candidateId -gt 0 -and -not $seen.ContainsKey($candidateId); $depth++) {
        $seen[$candidateId] = $true
        $child = Get-MainPaneProcess $candidateId
        if (-not $child -or $child.CreationDate.ToUniversalTime() -lt (Convert-MainPaneUtcDate $Instance.record.creationTime)) { break }
        if ($child.ParentProcessId -eq $Instance.record.pid -and $child.ExecutablePath -eq $Instance.record.executable) { $matched = $true; break }
        $candidateId = $child.ParentProcessId
      }
      if ($matched) { break }
    }
  }
  if (-not $matched) { throw 'The recorded main process is not in its registered pane. No input sent.' }
}

function Wait-MainPaneBinding($Instance, $Layout, [int]$TimeoutMs = 10000) {
  # 监督器先发布身份，前台 Pi 稍后才出现；这里只重复查询，绝不重复发送启动命令。
  $deadline = [DateTime]::UtcNow.AddMilliseconds($TimeoutMs)
  do {
    $current = Get-WorkbenchInstance
    if ($current.status -ne 'running' -or $current.record.pid -ne $Instance.record.pid -or
        $current.record.instanceId -ne $Instance.record.instanceId) { throw 'Main launch identity changed while waiting for its pane; no retry submitted.' }
    $info = (Invoke-MainPaneHerdr @('pane', 'process-info', '--pane', $Layout.paneId)).process_info
    try { Assert-MainPaneBinding $current $Layout $info; return } catch {
      if ($_.Exception.Message -ne 'The recorded main process is not in its registered pane. No input sent.') { throw }
    }
    Start-Sleep -Milliseconds 100
  } while ([DateTime]::UtcNow -lt $deadline)
  throw 'Main is running but pane binding is not confirmed yet. Launch intent retained; retry pi to recheck without resubmitting.'
}

function Connect-NewMainPane($Layout) {
  $deadline = [DateTime]::UtcNow.AddSeconds(30)
  do {
    $health = Get-WorkbenchReadiness
    if ($health.status -eq 'extension_ready' -and $health.sessionReady -eq $true -and $health.activity -eq 'idle') { break }
    Start-Sleep -Milliseconds 200
  } while ([DateTime]::UtcNow -lt $deadline)
  if ($health.status -ne 'extension_ready' -or $health.activity -ne 'idle' -or -not $health.telegram.configured) {
    Write-Warning 'Main started; Telegram readiness is not confirmed. Inspect the main workspace.'
    return
  }
  if ($health.telegram.ownership -eq 'held') { return }
  # 仅新启动且已空闲的 Pi 接收一次原生连接命令；重新进入时绝不向运行中的 Pi 注入输入。
  $null = Invoke-MainPaneHerdr @('pane', 'run', $Layout.paneId, '/telegram-connect')
  $deadline = [DateTime]::UtcNow.AddSeconds(20)
  do {
    $health = Get-WorkbenchReadiness
    if ($health.telegram.ownership -eq 'held') { return }
    Start-Sleep -Milliseconds 200
  } while ([DateTime]::UtcNow -lt $deadline)
  Write-Warning 'Main is running; Telegram connection is not confirmed. No forced takeover was attempted.'
}

function Enter-WorkbenchMainPane([string[]]$PiArguments = @(), [switch]$NoAttach) {
  $mutex = New-Object System.Threading.Mutex($false, ((Get-WorkbenchMutexName) + '-MainPane'))
  $owned = $false
  try {
    try { $owned = $mutex.WaitOne(1000) } catch [System.Threading.AbandonedMutexException] { $owned = $true }
    if (-not $owned) { throw 'Another command is preparing the main workspace; no duplicate start.' }
    $instance = Get-WorkbenchInstance
    if ($instance.status -eq 'unknown') { throw 'Main process identity is uncertain; no workspace takeover.' }
    if ($instance.status -eq 'running' -and -not $instance.record.mainPane) {
      throw 'The current main still lives in an external terminal. Preserve it until its idle-session handoff is complete.'
    }
    $binary = Join-Path $WorkbenchRoot 'herdr/herdr.exe'
    $server = Invoke-WorkbenchProbe $binary @('--session', 'default', 'status', 'server') 5000
    if ($server.output -match '(?m)^status:\s*not running\s*$') {
      # 复用当前窗口的 default server；超时后保留现场，不杀进程、不重复创建。
      $serverIntent = Join-Path $WorkbenchRoot '.runtime/main-pane-default-server.json'
      if (Test-Path -LiteralPath $serverIntent) {
        $previous = Get-Content -LiteralPath $serverIntent -Raw | ConvertFrom-Json
        if (-not (Test-MainPaneServerStartupEnded $previous)) {
          throw 'Previous main-workspace server startup is alive or uncertain. No duplicate server started.'
        }
      }
      New-Item -ItemType Directory -Path (Split-Path -Parent $serverIntent) -Force | Out-Null
      @{state='starting';root=$WorkbenchRoot;session='default'} | ConvertTo-Json | Set-Content -LiteralPath $serverIntent -Encoding UTF8
      $newServer = Start-Process -FilePath $binary -ArgumentList @('--session', 'default', 'server') -WorkingDirectory $WorkbenchRoot -WindowStyle Hidden -PassThru
      @{state='starting';root=$WorkbenchRoot;session='default';pid=$newServer.Id;startedAt=[DateTime]::UtcNow.ToString('o')} | ConvertTo-Json | Set-Content -LiteralPath $serverIntent -Encoding UTF8
      $deadline = [DateTime]::UtcNow.AddSeconds(15)
      do {
        $server = Invoke-WorkbenchProbe $binary @('--session', 'default', 'status', 'server') 2000
        if ($server.output -match '(?m)^status:\s*running\s*$') { break }
        Start-Sleep -Milliseconds 100
      } while ([DateTime]::UtcNow -lt $deadline)
    }
    if ($server.exitCode -ne 0 -or $server.output -notmatch '(?m)^status:\s*running\s*$') { throw 'Main workspace server readiness is unknown.' }
    $path = Join-Path $WorkbenchRoot '.runtime/main-pane.json'
    if (Test-Path -LiteralPath $path) {
      $layout = Get-Content -LiteralPath $path -Raw | ConvertFrom-Json
      if ($layout.schemaVersion -ne 1 -or $layout.root -ne $WorkbenchRoot -or $layout.session -ne 'default' -or
          -not $layout.paneId -or -not $layout.tabId -or -not $layout.workspaceId) {
        throw 'Main workspace layout is incomplete or belongs to another root; inspect it before retrying.'
      }
    } else {
      # 先持久化创建意图：响应丢失不能被当成没有创建过。
      Save-MainPaneLayout @{schemaVersion=1; root=$WorkbenchRoot; session='default'; state='creating'}
      $created = Invoke-MainPaneHerdr @('workspace', 'create', '--cwd', $WorkbenchRoot, '--label', 'Main Pi', '--no-focus')
      $layout = [pscustomobject]@{schemaVersion=1; root=$WorkbenchRoot; session='default'; state='created';
        workspaceId=$created.workspace.workspace_id; tabId=$created.tab.tab_id; paneId=$created.root_pane.pane_id}
      Save-MainPaneLayout $layout
    }
    $pane = (Invoke-MainPaneHerdr @('pane', 'get', $layout.paneId)).pane
    if ($pane.tab_id -ne $layout.tabId -or $pane.workspace_id -ne $layout.workspaceId) { throw 'Main pane moved; do not use stale layout.' }
    $processInfo = (Invoke-MainPaneHerdr @('pane', 'process-info', '--pane', $layout.paneId)).process_info
    if ($instance.status -eq 'running') {
      if ($layout.state -eq 'launching') { Wait-MainPaneBinding $instance $layout }
      else { Assert-MainPaneBinding $instance $layout $processInfo }
      if ($layout.state -ne 'bound') { $layout.state = 'bound'; Save-MainPaneLayout $layout }
      if ($PiArguments.Count) {
        Write-Host 'Existing main preserved; startup arguments were not applied.'
        Write-Host '如需独立恢复指定会话，请使用 pi -Interactive --session <会话ID或文件路径>；已有主 Pi 的会话不会被替换。'
      }
    } else {
      if ($layout.state -eq 'launching') { Resolve-MainPaneLaunch $layout $instance $processInfo }
      if (-not $processInfo.shell_pid -or @($processInfo.foreground_processes | Where-Object {$_.pid -ne $processInfo.shell_pid}).Count) {
        throw 'Main pane is not at an available shell; no input sent.'
      }
      $requestPath = Join-Path $WorkbenchRoot '.runtime/main-pane-start.json'
      $launchId = [guid]::NewGuid().ToString()
      @{schemaVersion=1; paneId=$layout.paneId; tabId=$layout.tabId; workspaceId=$layout.workspaceId;
        session='default'; launchId=$launchId; arguments=@($PiArguments)} | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $requestPath -Encoding UTF8
      $layout | Add-Member -NotePropertyName launchId -NotePropertyValue $launchId -Force
      $layout | Add-Member -NotePropertyName launchRequestedAt -NotePropertyValue ([DateTime]::UtcNow.ToString('o')) -Force
      $layout.state = 'launching'
      Save-MainPaneLayout $layout
      # 参数通过 JSON 传递，避免模型名、路径或用户参数被当成 shell 代码展开。
      $hostPath = (Join-Path $WorkbenchRoot 'launcher/main-pane-host.ps1').Replace("'", "''")
      $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes("& '$hostPath'"))
      $null = Invoke-MainPaneHerdr @('pane', 'run', $layout.paneId, "powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -EncodedCommand $encoded")
      $deadline = [DateTime]::UtcNow.AddSeconds(45)
      do {
        $instance = Get-WorkbenchInstance
        if ($instance.status -eq 'running' -and $instance.record.mainPane) { break }
        if ($instance.status -eq 'unknown') { throw 'Main launch identity is unknown. Do not retry startup.' }
        Start-Sleep -Milliseconds 100
      } while ([DateTime]::UtcNow -lt $deadline)
      if ($instance.status -ne 'running') { throw 'Main did not publish its identity; launch intent retained.' }
      Wait-MainPaneBinding $instance $layout
      $layout.state = 'bound'
      Save-MainPaneLayout $layout
      Connect-NewMainPane $layout
    }
    $null = Invoke-MainPaneHerdr @('workspace', 'focus', $layout.workspaceId)
    $null = Invoke-MainPaneHerdr @('tab', 'focus', $layout.tabId)
  } finally {
    if ($owned) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
  }
  if (-not $NoAttach) {
    # Herdr 内只核对和聚焦登记窗格；再附着客户端会触发嵌套保护，不能为此开启嵌套。
    if ($env:HERDR_ENV -eq '1') {
      Write-Host '主 Pi 已定位到默认 Herdr 的 Main Pi 工作区。'
    } else {
      & $binary --session default
    }
  }
}
