# Read-only observations; these checks do not launch services, send messages or mutate task state.
function Get-WorkbenchHerdrOptions {
  $config = Get-WorkbenchConfig
  $mode = 'auto'
  $timeout = 15000
  if ($config.herdr) {
    $mode = $config.herdr.mode
    if ($config.herdr.readyTimeoutMs) { $timeout = $config.herdr.readyTimeoutMs }
  }
  return @{ mode = $mode; readyTimeoutMs = $timeout }
}

function Get-WorkbenchHerdrObservation([int]$TimeoutMs = 5000) {
  $binary = Join-Path $WorkbenchRoot 'herdr/herdr.exe'
  if (-not (Test-Path -LiteralPath $binary -PathType Leaf)) { return @{ status = 'unavailable'; detail = 'Herdr not installed in this workspace.' } }
  try {
    $probe = Invoke-WorkbenchProbe $binary @('status', 'server') $TimeoutMs
    if ($probe.exitCode -ne 0) { throw 'Query failed.' }
    if ($probe.output -match '(?m)^status:\s*running\s*$') { return @{ status = 'running'; detail = 'Server reports running; worker readiness unverified.' } }
    if ($probe.output -match '(?m)^status:\s*not running\s*$') { return @{ status = 'stopped'; detail = 'Server reports not running.' } }
    throw 'Unknown response.'
  } catch { return @{ status = 'unknown'; detail = 'Herdr status query failed, timed out or returned an unknown response.' } }
}

function Invoke-WorkbenchProbe([string]$File, [string[]]$Arguments, [int]$TimeoutMs = 5000) {
  $probe = New-Object System.Diagnostics.Process
  $probe.StartInfo.FileName = $File
  $probe.StartInfo.Arguments = ($Arguments | ForEach-Object { ConvertTo-WorkbenchArgument $_ }) -join ' '
  $probe.StartInfo.UseShellExecute = $false
  $probe.StartInfo.CreateNoWindow = $true
  $probe.StartInfo.RedirectStandardOutput = $true
  $probe.StartInfo.RedirectStandardError = $true
  try {
    if (-not $probe.Start()) { throw 'Probe could not start.' }
    $stdout = $probe.StandardOutput.ReadToEndAsync()
    $stderr = $probe.StandardError.ReadToEndAsync()
    if (-not $probe.WaitForExit($TimeoutMs)) { $probe.Kill(); $probe.WaitForExit(); throw 'Probe timed out.' }
    $probe.WaitForExit()
    return @{ exitCode = $probe.ExitCode; output = $stdout.GetAwaiter().GetResult(); error = $stderr.GetAwaiter().GetResult() }
  } finally { $probe.Dispose() }
}

# Node is the process that owns Telegram transport, so this probe must run in Node rather
# than PowerShell: Invoke-WebRequest follows the Windows system proxy and would report a
# false success.
#
# Two transports are probed, because plain Node and the Pi process do not resolve proxies
# the same way. Plain Node reaches the Bot API directly and never reads the Windows system
# proxy. The Pi process installs an environment-proxy dispatcher at startup, so the same
# fetch goes through HTTPS_PROXY when one is configured. Probing only the first transport
# would report "unreachable" for a correctly configured proxy, so the direct probe is
# followed by a probe inside Pi's dispatcher.
#
# The target is getMe with a well-formed but nonexistent token: only the real Bot API
# answers it with an unauthorized envelope, while the site root returns an HTML page and a
# malformed bot id returns 404. A reachable host that is not the Bot API fails the probe.
# The exit code is set as the process exitCode instead of calling process.exit(), because
# exiting during a pending stdout write truncated the output on Windows.
function New-WorkbenchTelegramProbeSource([string]$Prefix = '') {
  return $Prefix + @'
fetch('https://api.telegram.org/bot123456:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/getMe', { signal: AbortSignal.timeout(5000) }).then(async (r) => {
  const body = await r.text()
  let parsed = null
  try { parsed = JSON.parse(body) } catch { /* A non-JSON body is not the Bot API. */ }
  const description = parsed ? `${parsed.error_code} ${parsed.description}` : body.replace(/\s+/g, ' ').slice(0, 60)
  console.log(`${r.status} ${description}`.trim())
  process.exitCode = (parsed && parsed.ok === false && parsed.error_code === 401) ? 0 : 5
}).catch((e) => {
  const code = e && e.cause && e.cause.code
  console.log(String(code || (e && e.message) || 'unknown'))
  process.exitCode = code === 'ENOTFOUND' ? 1 : (e && e.name === 'TimeoutError' ? 2 : 3)
})
'@
}

# Exit codes: 0 reachable, 1 DNS, 2 timeout or probe budget, 3 other network failure,
# 5 reachable but not the Bot API.
function Invoke-WorkbenchTelegramProbeRun([string]$Node, [string]$Source, [hashtable]$Environment, [int]$TimeoutMs) {
  $temporary = $null
  $process = New-Object System.Diagnostics.Process
  try {
    $process.StartInfo.FileName = $Node
    $process.StartInfo.UseShellExecute = $false
    $process.StartInfo.CreateNoWindow = $true
    $process.StartInfo.RedirectStandardOutput = $true
    $process.StartInfo.RedirectStandardError = $true
    if ($Environment) {
      # A module with a top-level await needs an .mjs entry, and Node rejects a BOM in it.
      $temporary = Join-Path ([IO.Path]::GetTempPath()) ("workbench-telegram-probe-" + [guid]::NewGuid().ToString('N') + '.mjs')
      [IO.File]::WriteAllText($temporary, $Source, (New-Object System.Text.UTF8Encoding($false)))
      $process.StartInfo.Arguments = ConvertTo-WorkbenchArgument $temporary
      foreach ($key in $Environment.Keys) { $process.StartInfo.Environment[$key] = $Environment[$key] }
    } else {
      $process.StartInfo.Arguments = (@('-e', $Source) | ForEach-Object { ConvertTo-WorkbenchArgument $_ }) -join ' '
    }
    if (-not $process.Start()) { return @{ exitCode = 2; detail = 'probe could not start' } }
    $stdout = $process.StandardOutput.ReadToEndAsync()
    $stderr = $process.StandardError.ReadToEndAsync()
    if (-not $process.WaitForExit($TimeoutMs)) {
      $process.Kill(); $process.WaitForExit()
      return @{ exitCode = 2; detail = 'probe process did not finish within its budget' }
    }
    $process.WaitForExit()
    $output = $stdout.GetAwaiter().GetResult()
    $errorText = $stderr.GetAwaiter().GetResult()
    $exitCode = $process.ExitCode
  } catch {
    $reason = if ($_.Exception) { [string]$_.Exception.Message } else { [string]$_ }
    if (-not $reason) { $reason = [string]$_ }
    return @{ exitCode = 2; detail = ('probe could not run: ' + $reason) }
  } finally {
    $process.Dispose()
    if ($temporary) { Remove-Item -LiteralPath $temporary -ErrorAction SilentlyContinue }
  }
  $lines = @($output -split "`r?`n" | Where-Object { $_.Trim() })
  $detail = if ($lines.Count -gt 1) { ($lines[0..($lines.Count - 2)] -join ' ').Trim() } elseif ($lines.Count -eq 1) { $lines[0].Trim() } else { '' }
  if (-not $detail) { $detail = @($errorText -split "`r?`n" | Where-Object { $_.Trim() }) | Select-Object -First 1 }
  if (-not $detail) { $detail = 'no probe output' }
  return @{ exitCode = $exitCode; detail = $detail.Trim() }
}

# The Pi process resolves its proxy from settings.httpProxy (applied to HTTP_PROXY/HTTPS_PROXY
# at startup). The probe prefers the same source so it checks the transport Pi will really use.
function Get-WorkbenchConfiguredHttpProxy {
  try {
    $settings = Get-Content -LiteralPath (Join-Path $WorkbenchRoot '.pi-agent-joye/settings.json') -Raw | ConvertFrom-Json
    $proxy = ([string]$settings.httpProxy).Trim()
    if ($proxy) {
      if ($proxy -notmatch '^[a-z][a-z0-9+.-]*://') { $proxy = "http://$proxy" }
      return $proxy
    }
  } catch { # A missing or invalid settings file is reported by the settings check.
  }
  return $null
}

function Invoke-WorkbenchTelegramNetworkProbe([string]$Node, [int]$TimeoutMs = 12000) {
  $direct = Invoke-WorkbenchTelegramProbeRun $Node (New-WorkbenchTelegramProbeSource) $null $TimeoutMs
  if ($direct.exitCode -eq 0) { return $direct }
  # Endpoint precedence mirrors the Pi process: configured settings.httpProxy first, then an
  # enabled local system proxy, then the local default for this workspace.
  $configured = Get-WorkbenchConfiguredHttpProxy
  $systemProxy = Get-WorkbenchSystemProxyObservation
  $endpoint = if ($configured) { $configured } elseif ($systemProxy.enabled -and $systemProxy.local) { "http://$($systemProxy.address)" } else { 'http://127.0.0.1:7897' }
  $dispatcher = Join-Path $WorkbenchRoot 'pi-current/node_modules/@earendil-works/pi-coding-agent/dist/core/http-dispatcher.js'
  if (-not (Test-Path -LiteralPath $dispatcher)) { return $direct }
  $prefix = "await import('file:///" + ($dispatcher -replace '\\', '/') + "').then((m) => m.configureHttpDispatcher(30000))`n"
  $viaProxy = Invoke-WorkbenchTelegramProbeRun $Node (New-WorkbenchTelegramProbeSource $prefix) @{ HTTPS_PROXY = $endpoint; HTTP_PROXY = $endpoint } $TimeoutMs
  if ($viaProxy.exitCode -eq 0) { return $viaProxy }
  # Neither transport reached the Bot API; report the direct failure and keep probing
  # diagnostics available to the caller through the returned reason.
  $direct['proxyAttempt'] = $viaProxy
  return $direct
}

function Get-WorkbenchSystemProxyObservation {
  try {
    $settings = Get-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings' -ErrorAction Stop
    if ($settings.ProxyEnable -ne 1 -or [string]::IsNullOrWhiteSpace($settings.ProxyServer)) { return @{ enabled = $false } }
    # Reduce to host:port; never echo a configured credential.
    $value = ($settings.ProxyServer -split ';')[0]
    $host_ = $value
    $port = ''
    if ($value -match '=') {
      $host_ = ($value -split '=', 2)[1]
    }
    if ($host_ -match '^(?<h>[^:]+):(?<p>\d+)$') { $host_ = $Matches.h; $port = $Matches.p }
    $host_ = $host_ -replace '^https?://', ''
    if ($host_ -match '^(?<h>[^:]+):(?<p>\d+)$') { $host_ = $Matches.h; $port = $Matches.p }
    if ($host_ -match '@') { $host_ = ($host_ -split '@')[-1] }
    return @{ enabled = $true; local = ($host_ -in @('127.0.0.1', 'localhost', '::1')); address = "${host_}:${port}" }
  } catch { return @{ enabled = $false } }
}

function Read-WorkbenchHealthReceipt([string]$Path) {
  $retryDelays = @(15, 30, 50)
  $share = [IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete
  for ($attempt = 0; ; $attempt++) {
    try {
      # 读取后立即释放句柄，允许发布端尽快原子替换回执。
      $stream = [IO.FileStream]::new($Path, [IO.FileMode]::Open, [IO.FileAccess]::Read, $share)
      try {
        $reader = [IO.StreamReader]::new($stream)
        try { return $reader.ReadToEnd() } finally { $reader.Dispose() }
      } finally { $stream.Dispose() }
    } catch {
      # PowerShell 5.1 会把 FileStream 构造函数异常包装为 MethodInvocationException，须按底层异常类型与 Win32 错误码判断。
      $base = $_.Exception.GetBaseException()
      $code = $base.HResult -band 0xFFFF
      if ($attempt -ge $retryDelays.Count -or ($base -isnot [IO.IOException] -and $base -isnot [UnauthorizedAccessException]) -or $code -notin @(5, 32, 33)) { throw }
      Start-Sleep -Milliseconds $retryDelays[$attempt]
    }
  }
}

function Get-WorkbenchReadiness($Instance = $null) {
  if (-not $Instance) { $Instance = Get-WorkbenchInstance }
  $view = @{ status = 'unverified'; detail = 'No current, instance-bound extension receipt.'; extension = 'unknown'; telegram = @{ ownership = 'unknown'; transport = 'unverified' } }
  if ($Instance.status -ne 'running') { $view.detail = 'No confirmed live main Pi; old health files are not trusted.'; return $view }
  try {
    $receipt = Read-WorkbenchHealthReceipt (Join-Path $WorkbenchRoot '.runtime/workbench-health.json') | ConvertFrom-Json
    if ($receipt.schemaVersion -ne 1 -or -not $Instance.record.instanceId -or
        $receipt.instanceId -ne $Instance.record.instanceId) { throw 'Identity mismatch.' }
    # 两个 PowerShell 版本的 JSON 整数类型不同；直接实例和子进程都只接受有效 Int32 范围的整数 PID。
    if (($receipt.pid -isnot [int] -and $receipt.pid -isnot [long]) -or $receipt.pid -le 0 -or $receipt.pid -gt [int]::MaxValue) { throw 'PID mismatch.' }
    if ($receipt.pid -ne $Instance.process.Id) {
      if ($Instance.record.supervised -ne $true) { throw 'PID mismatch.' }
      $piChild = Get-CimInstance Win32_Process -Filter "ProcessId = $($receipt.pid)" -ErrorAction Stop
      if (-not $piChild -or $piChild.ParentProcessId -ne $Instance.process.Id -or
          $piChild.ExecutablePath -ne $Instance.record.executable -or
          $piChild.CreationDate.ToUniversalTime() -lt $Instance.process.StartTime.ToUniversalTime()) { throw 'Supervisor child mismatch.' }
    }
    $observedAt = if ($receipt.observedAt -is [DateTime]) { [DateTimeOffset]$receipt.observedAt } else { [DateTimeOffset]::Parse($receipt.observedAt) }
    $age = ([DateTimeOffset]::UtcNow - $observedAt).TotalMilliseconds
    if ($age -lt -2000) { throw 'Future heartbeat.' }
    if ($age -gt 10000) { $view.status = 'stale'; $view.detail = 'Heartbeat expired; extension/Telegram readiness unknown.'; return $view }
    if ($receipt.lifecycle -notin @('initializing', 'ready', 'failed', 'stopped') -or
        $receipt.generation -isnot [string] -or [string]::IsNullOrWhiteSpace($receipt.generation) -or
        $receipt.sessionReady -isnot [bool] -or $receipt.controlRuntime -isnot [bool] -or $receipt.relayActive -isnot [bool] -or
        $receipt.activity -notin @('idle', 'busy', 'unknown') -or $receipt.telegram.configured -isnot [bool] -or
        $receipt.telegram.ownership -notin @('held', 'not_held', 'unknown') -or $receipt.telegram.transport -ne 'unverified') { throw 'Invalid observation.' }
    $view.extension = $receipt.lifecycle
    $view.sessionReady = $receipt.sessionReady
    $view.activity = $receipt.activity
    $view.controlRuntime = $receipt.controlRuntime
    $view.relayActive = $receipt.relayActive
    $view.telegram = @{ configured = $receipt.telegram.configured; ownership = $receipt.telegram.ownership; transport = 'unverified' }
    if ($receipt.PSObject.Properties.Name -contains 'channels' -and $null -ne $receipt.channels) {
      if ($receipt.channels -isnot [PSCustomObject]) { throw 'Invalid channels observation.' }
      $channelsView = @{}
      if ($receipt.channels.PSObject.Properties.Name -contains 'telegram' -and $null -ne $receipt.channels.telegram) {
        $tg = $receipt.channels.telegram
        if ($tg -isnot [PSCustomObject] -or $tg.configured -isnot [bool] -or
            $tg.ownership -notin @('held', 'not_held', 'unknown') -or $tg.transport -ne 'unverified') { throw 'Invalid telegram channel observation.' }
        $channelsView.telegram = @{ configured = $tg.configured; ownership = $tg.ownership; transport = 'unverified' }
      } else {
        $channelsView.telegram = $view.telegram
      }
      if ($receipt.channels.PSObject.Properties.Name -contains 'feishu' -and $null -ne $receipt.channels.feishu) {
        $fs = $receipt.channels.feishu
        if ($fs -isnot [PSCustomObject] -or $fs.configured -isnot [bool] -or
            $fs.mode -notin @('off', 'embedded') -or $fs.ownership -notin @('held', 'absent') -or
            $fs.transport -notin @('unverified', 'connected', 'disconnected')) { throw 'Invalid feishu channel observation.' }
        $channelsView.feishu = @{ configured = $fs.configured; mode = $fs.mode; ownership = $fs.ownership; transport = $fs.transport }
      }
      $view.channels = $channelsView
    }
    $view.observedAt = $receipt.observedAt
    $view.status = $receipt.lifecycle
    if ($receipt.lifecycle -eq 'ready') { $view.status = if ($receipt.sessionReady) { 'extension_ready' } else { 'initialized' } }
    $view.detail = 'Fresh, current-process extension observation; transport, task acceptance and delivery remain unverified.'
    return $view
  } catch { $view.status = 'unknown'; $view.detail = 'Receipt missing, malformed or not bound to this instance; readiness unknown.'; return $view }
}

function Get-WorkbenchHealth($MainInstance = $null, [switch]$SkipNetworkProbe) {
  $checks = New-Object 'System.Collections.Generic.List[object]'
  $config = $null
  try {
    $config = Get-WorkbenchConfig
    $checks.Add(@{ id = 'config'; status = 'ok'; detail = 'Configuration schema valid.' })
  } catch { $checks.Add(@{ id = 'config'; status = 'fail'; detail = $_.Exception.Message }) }
  $node = $null
  try {
    $node = (Get-Command node.exe -ErrorAction Stop).Source
    $probe = Invoke-WorkbenchProbe $node @('--version')
    $version = $probe.output.Trim().TrimStart('v') -as [version]
    if ($probe.exitCode -ne 0 -or -not $version -or $version -lt [version]'22.19.0') { throw 'Node >= 22.19 required.' }
    $checks.Add(@{ id = 'node'; status = 'ok'; detail = "Node $version" })
  } catch { $checks.Add(@{ id = 'node'; status = 'fail'; detail = 'Node unavailable, too old or version probe failed.' }) }
  try {
    $entry = Get-PiRuntimeEntry $WorkbenchRoot
    if (-not $node) { throw 'Node unavailable.' }
    $probe = Invoke-WorkbenchProbe $node @($entry, '--version')
    if ($probe.exitCode -ne 0 -or $probe.output.Trim() -notmatch '^\d+\.\d+\.\d+') { throw 'Pi version probe failed.' }
    $checks.Add(@{ id = 'pi'; status = 'ok'; detail = "Pi $($probe.output.Trim())" })
  } catch { $checks.Add(@{ id = 'pi'; status = 'fail'; detail = 'Pi runtime unavailable or version probe failed; resolve via resolve-pi-runtime.ps1.' }) }
  try {
    $settings = Get-Content -LiteralPath (Join-Path $WorkbenchRoot '.pi-agent-joye/settings.json') -Raw | ConvertFrom-Json
    if (-not $settings -or $settings -is [array] -or $settings -is [string]) { throw 'Invalid settings shape.' }
    if ($settings.shellPath -and -not (Test-Path -LiteralPath $settings.shellPath -PathType Leaf)) { throw 'Configured shellPath unavailable.' }
    $checks.Add(@{ id = 'settings'; status = 'ok'; detail = 'Pi settings parse and configured shell exists; extension loading unverified.' })
    $missing = 0
    $external = 0
    foreach ($reference in @($settings.packages) + @($settings.extensions)) {
      if ($reference -is [string]) { $path = $reference } else { $path = $reference.source }
      if (-not $path -or $path.StartsWith('npm:') -or $path.StartsWith('git:') -or $path -match '^https?://') { continue }
      if (-not [IO.Path]::IsPathRooted($path)) { continue }
      $path = [IO.Path]::GetFullPath($path)
      if (-not (Test-Path -LiteralPath $path)) { $missing++ }
      $rootPrefix = [IO.Path]::GetFullPath($WorkbenchRoot).TrimEnd([char[]]'\/') + [IO.Path]::DirectorySeparatorChar
      if (-not $path.StartsWith($rootPrefix, [StringComparison]::OrdinalIgnoreCase)) { $external++ }
    }
    # 存在本地引用缺失（包括不存在的外部绝对路径）时仍须 warn 告警；
    # 仅存在 checkout 外绝对引用（如当前并行开发布局中的外部源码目录）且路径均存在时标为 ok，并在 detail 说明需自行核对。
    if ($missing) {
      $checks.Add(@{ id = 'extensions'; status = 'warn'; detail = "$missing unavailable local references; $external absolute references outside this checkout. Verify the loaded workbench before starting." })
    } elseif ($external) {
      $checks.Add(@{ id = 'extensions'; status = 'ok'; detail = "0 unavailable local references; $external absolute references outside this checkout (external references; verify loaded workbench as needed)." })
    }
  } catch { $checks.Add(@{ id = 'settings'; status = 'fail'; detail = 'Pi settings invalid, unavailable or configured shell missing (contents omitted).' }) }
  # Doctor-only probe: a direct Node probe can wait out its full 5s budget here, and `status`
  # must stay inside the 10-second receipt-freshness window it reports against.
  if (-not $SkipNetworkProbe) {
    try {
      if (-not $node) { throw 'Node unavailable.' }
      $networkProbe = Invoke-WorkbenchTelegramNetworkProbe $node
      $systemProxy = Get-WorkbenchSystemProxyObservation
      if ($networkProbe.exitCode -eq 0) {
        $checks.Add(@{ id = 'telegram-network'; status = 'ok'; detail = "api.telegram.org reachable from Node ($($networkProbe.detail)); the Bot API not having answered yet stays unknown." })
      } else {
        $cause = switch ($networkProbe.exitCode) {
          1 { 'the name did not resolve (possible DNS pollution or no resolver)' }
          2 { 'the request timed out' }
          5 { 'the response did not come from the Bot API' }
          default { 'the connection failed' }
        }
        $hint = if ($systemProxy.enabled -and $systemProxy.local) {
          "Windows system proxy $($systemProxy.address) is enabled, but this probe (plain Node) does not read it. Pi itself installs an environment-proxy dispatcher, so setting httpProxy in .pi-agent-joye/settings.json, exporting HTTPS_PROXY before startup, or enabling TUN all reach the Bot API."
        } elseif ($systemProxy.enabled) {
          'A non-local Windows system proxy is configured, which plain Node does not read; set httpProxy or HTTPS_PROXY for the Pi process, or enable TUN.'
        } else {
          'No local Windows system proxy was observed. Where the Bot API is not directly reachable, set httpProxy in .pi-agent-joye/settings.json, export HTTPS_PROXY, or enable TUN.'
        }
        $checks.Add(@{ id = 'telegram-network'; status = 'warn'; detail = "api.telegram.org unreachable from Node: $cause ($($networkProbe.detail)). $hint" })
      }
    } catch { $checks.Add(@{ id = 'telegram-network'; status = 'warn'; detail = 'Telegram reachability probe unavailable; treat outbound transport as unknown.' }) }
  }
  # 仅 doctor 执行较慢的独立浏览器检查；status 保持健康回执的新鲜度，不启动或清理浏览器。
  $agentDirectory = Join-Path $WorkbenchRoot '.pi-agent-joye'
  if (-not $SkipNetworkProbe -and (Test-Path -LiteralPath (Join-Path $agentDirectory 'browser/browseros-neo.json'))) {
    try {
      if (-not $node) { throw 'Node unavailable.' }
      $browserScript = Join-Path $WorkbenchRoot 'agent-workspace/scripts/browser-doctor.mjs'
      $browserProbe = Invoke-WorkbenchProbe $node @($browserScript, '--json', '--configured', '--agent-dir', $agentDirectory) 30000
      if ($browserProbe.exitCode -ne 0) { throw 'Browser probe failed.' }
      $browserReport = $browserProbe.output | ConvertFrom-Json
      if ($browserReport.schemaVersion -ne 1 -or -not $browserReport.scopes) { throw 'Browser probe receipt unavailable.' }
      foreach ($scope in @($browserReport.scopes)) {
        $severity = if ($scope.readyForTask) { 'ok' } else { 'warn' }
        $checks.Add(@{ id = "browser-$($scope.scope)"; status = $severity; detail = $scope.verdict; readyForTask = $scope.readyForTask })
      }
    } catch { $checks.Add(@{ id = 'browser'; status = 'warn'; detail = 'Browser backend readiness unknown; no browser action, restart or task cleanup performed.' }) }
  }
  $options = @{ mode = 'auto' }
  try { $options = Get-WorkbenchHerdrOptions } catch { # Config failure already reported above.
  }
  $observation = Get-WorkbenchHerdrObservation
  $instance = Get-WorkbenchInstance 'herdr-instance.json'
  $ownership = 'none'
  if ($instance.status -eq 'running') { $ownership = 'managed' }
  elseif ($instance.status -eq 'unknown') { $ownership = 'unknown' }
  elseif ($observation.status -eq 'running') { $ownership = 'external' }
  $herdrView = @{ status = $observation.status; ownership = $ownership; processStatus = $instance.status; mode = $options.mode; readiness = 'unverified' }
  if ($instance.process) { $herdrView.pid = $instance.process.Id }
  $severity = 'ok'
  if ($observation.status -ne 'running' -or $ownership -eq 'unknown') { $severity = if ($options.mode -eq 'required') { 'fail' } else { 'warn' } }
  if ($options.mode -eq 'disabled') { $severity = 'ok' }
  $checks.Add(@{ id = 'herdr'; status = $severity; detail = "$($observation.detail) Ownership=$ownership; mode=$($options.mode); startup and task readiness are not inferred." })
  $readiness = Get-WorkbenchReadiness $MainInstance
  $severity = if ($readiness.status -eq 'extension_ready') { 'ok' } elseif ($readiness.status -eq 'failed') { 'fail' } else { 'warn' }
  $checks.Add(@{ id = 'workbench'; status = $severity; detail = "$($readiness.status): $($readiness.detail)" })
  $status = 'ok'
  if (@($checks | Where-Object { $_.status -eq 'warn' }).Count) { $status = 'warn' }
  if (@($checks | Where-Object { $_.status -eq 'fail' }).Count) { $status = 'fail' }
  return @{ schemaVersion = 1; observedAt = [DateTime]::UtcNow.ToString('o'); status = $status; checks = @($checks.ToArray()); herdr = $herdrView; readiness = $readiness.status; workbench = $readiness }
}

function Get-WorkbenchStatus {
  $instance = Get-WorkbenchInstance
  $view = @{ status = $instance.status; detail = $instance.detail; readiness = 'unverified' }
  if ($instance.process) { $view.pid = $instance.process.Id }
  # Status stays a quick process observation; the network probe belongs to doctor.
  $health = Get-WorkbenchHealth $instance -SkipNetworkProbe
  $view.readiness = $health.readiness
  $crash = @{ status = 'not_loaded'; detail = 'No bound crash-recovery receipt; enablement requires a new managed launch.' }
  $crashPath = Join-Path $WorkbenchRoot '.runtime/workbench-crash-recovery.json'
  if (Test-Path -LiteralPath $crashPath) {
    try {
      $receipt = Get-Content -LiteralPath $crashPath -Raw | ConvertFrom-Json
      $bound = $instance.status -eq 'running' -and $receipt.schemaVersion -eq 1 -and $receipt.supervisor.pid -eq $instance.record.pid -and
        ([DateTime]::Parse($receipt.supervisor.creationTime).ToUniversalTime() -eq [DateTime]::Parse($instance.record.creationTime).ToUniversalTime())
      $crash = @{ status = if ($bound) { $receipt.status } else { 'historical' }; attempts = $receipt.attempts; budget = $receipt.budget;
        stopped = $receipt.stopped; reason = $receipt.reason; bound = $bound; observedAt = $receipt.updatedAt }
    } catch { $crash = @{ status = 'unknown'; detail = 'Crash-recovery receipt cannot be verified.' } }
  }
  return @{ schemaVersion = 1; observedAt = [DateTime]::UtcNow.ToString('o'); instance = $view; herdr = $health.herdr; health = $health; crashRecovery = $crash; taskState = 'not_assessed' }
}

