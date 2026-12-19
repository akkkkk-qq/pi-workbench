$ErrorActionPreference = 'Stop'
$WorkbenchRoot = Split-Path -Parent $PSScriptRoot
. (Join-Path $WorkbenchRoot 'resolve-pi-runtime.ps1')

function Get-WorkbenchConfig {
  try { $config = Get-Content -LiteralPath (Join-Path $WorkbenchRoot 'config/workbench.json') -Raw | ConvertFrom-Json }
  catch { throw 'Cannot read workbench configuration; expected valid JSON (contents omitted).' }
  if (($config.schemaVersion -isnot [int] -and $config.schemaVersion -isnot [long]) -or $config.schemaVersion -ne 1 -or
      $config.name -isnot [string] -or [string]::IsNullOrWhiteSpace($config.name)) { throw 'Invalid workbench configuration: schemaVersion=1 and a nonempty name are required.' }
  foreach ($key in @('openaiBaseUrl', 'commandCodeAuthFile')) {
    if ($null -ne $config.$key -and $config.$key -isnot [string]) { throw "Invalid workbench configuration: $key must be a string." }
  }
  foreach ($key in $config.PSObject.Properties.Name) {
    if ($key -notin @('schemaVersion', 'name', 'openaiBaseUrl', 'commandCodeAuthFile', 'herdr', 'crashRecovery', 'execution', 'dispatch', 'feishu')) { throw 'Unknown workbench configuration field; check the documented schema.' }
  }
  if ($null -ne $config.herdr) {
    if ($config.herdr -isnot [PSCustomObject] -or $config.herdr.mode -notin @('auto', 'required', 'disabled')) { throw 'herdr.mode must be auto, required or disabled.' }
    if ($null -ne $config.herdr.readyTimeoutMs -and (($config.herdr.readyTimeoutMs -isnot [int] -and $config.herdr.readyTimeoutMs -isnot [long]) -or $config.herdr.readyTimeoutMs -lt 1000 -or $config.herdr.readyTimeoutMs -gt 60000)) { throw 'herdr.readyTimeoutMs must be an integer between 1000 and 60000.' }
    foreach ($key in $config.herdr.PSObject.Properties.Name) {
      if ($key -notin @('mode', 'readyTimeoutMs')) { throw 'Unknown Herdr configuration field.' }
    }
  }
  if ($null -ne $config.crashRecovery) {
    if ($config.crashRecovery -isnot [PSCustomObject] -or $config.crashRecovery.enabled -isnot [bool]) { throw 'crashRecovery.enabled must be a boolean.' }
    foreach ($key in $config.crashRecovery.PSObject.Properties.Name) { if ($key -notin @('enabled', 'budget', 'backoffMs')) { throw 'Unknown crashRecovery configuration field.' } }
    foreach ($key in @('budget', 'backoffMs')) {
      $value = $config.crashRecovery.$key
      if ($null -eq $value) { continue }
      $minimum = if ($key -eq 'budget') { 1 } else { 10 }
      $maximum = if ($key -eq 'budget') { 5 } else { 60000 }
      if (($value -isnot [int] -and $value -isnot [long]) -or $value -lt $minimum -or $value -gt $maximum) { throw "Invalid crashRecovery.$key." }
    }
  }
  if ($config.PSObject.Properties.Name -contains 'execution') {
    if ($config.execution -isnot [PSCustomObject]) { throw 'execution must be an object.' }
    foreach ($key in $config.execution.PSObject.Properties.Name) { if ($key -notin @('maxConcurrent', 'defaultDispatchMode')) { throw 'Unknown execution configuration field.' } }
    $value = $config.execution.maxConcurrent
    $numeric = $value -is [int] -or $value -is [long] -or $value -is [double] -or $value -is [decimal]
    if (-not $numeric -or $value -lt 1 -or $value -gt 16 -or [Math]::Truncate([double]$value) -ne $value) { throw 'execution.maxConcurrent must be an integer between 1 and 16.' }
    if ($null -ne $config.execution.defaultDispatchMode -and $config.execution.defaultDispatchMode -notin @('finite', 'herdr-direct')) {
      throw 'execution.defaultDispatchMode must be finite or herdr-direct.'
    }
  }
  if ($config.PSObject.Properties.Name -contains 'dispatch') {
    if ($config.dispatch -isnot [PSCustomObject]) { throw 'dispatch must be an object.' }
    foreach ($key in $config.dispatch.PSObject.Properties.Name) {
      if ($key -notin @('mode', 'legacyTools', 'workers', 'fallback', 'defaultWorktree', 'defaultMode', 'headlessTimeoutMs', 'pollMs', 'maxConcurrent', 'watchMode', 'reconcileMs', 'leaseRenewMs', 'waitTimeoutMs')) { throw 'Unknown dispatch configuration field.' }
    }
    if ($null -ne $config.dispatch.mode -and $config.dispatch.mode -notin @('simple', 'legacy')) { throw 'dispatch.mode must be simple or legacy.' }
    if ($null -ne $config.dispatch.legacyTools -and $config.dispatch.legacyTools -notin @('all', 'readonly', 'none')) { throw 'dispatch.legacyTools must be all, readonly or none.' }
    if ($null -ne $config.dispatch.defaultWorktree -and $config.dispatch.defaultWorktree -isnot [bool]) { throw 'dispatch.defaultWorktree must be a boolean.' }
    if ($null -ne $config.dispatch.defaultMode -and $config.dispatch.defaultMode -notin @('interactive', 'headless')) { throw 'dispatch.defaultMode must be interactive or headless.' }
    if ($null -ne $config.dispatch.headlessTimeoutMs -and (($config.dispatch.headlessTimeoutMs -isnot [int] -and $config.dispatch.headlessTimeoutMs -isnot [long]) -or $config.dispatch.headlessTimeoutMs -lt 5000 -or $config.dispatch.headlessTimeoutMs -gt 3600000)) {
      throw 'dispatch.headlessTimeoutMs must be an integer between 5000 and 3600000.'
    }
    $validKinds = @('claude', 'codex', 'agy', 'pi')
    if ($null -ne $config.dispatch.workers) {
      if ($config.dispatch.workers -isnot [PSCustomObject]) { throw 'dispatch.workers must be an object.' }
      foreach ($key in $config.dispatch.workers.PSObject.Properties.Name) {
        if ($key -notin @('coding', 'general')) { throw 'Unknown dispatch.workers field.' }
        if ($config.dispatch.workers.$key -notin $validKinds) { throw "Invalid dispatch.workers.$key." }
      }
    }
    if ($null -ne $config.dispatch.fallback) {
      foreach ($item in @($config.dispatch.fallback)) {
        if ($item -notin $validKinds) { throw 'Invalid dispatch.fallback worker kind.' }
      }
    }
    if ($null -ne $config.dispatch.pollMs -and (($config.dispatch.pollMs -isnot [int] -and $config.dispatch.pollMs -isnot [long]) -or $config.dispatch.pollMs -lt 1000 -or $config.dispatch.pollMs -gt 60000)) {
      throw 'dispatch.pollMs must be an integer between 1000 and 60000.'
    }
    if ($null -ne $config.dispatch.maxConcurrent -and (($config.dispatch.maxConcurrent -isnot [int] -and $config.dispatch.maxConcurrent -isnot [long]) -or $config.dispatch.maxConcurrent -lt 1 -or $config.dispatch.maxConcurrent -gt 16)) {
      throw 'dispatch.maxConcurrent must be an integer between 1 and 16.'
    }
    if ($null -ne $config.dispatch.watchMode -and $config.dispatch.watchMode -notin @('wait', 'poll')) { throw 'dispatch.watchMode must be wait or poll.' }
    if ($null -ne $config.dispatch.reconcileMs -and (($config.dispatch.reconcileMs -isnot [int] -and $config.dispatch.reconcileMs -isnot [long]) -or $config.dispatch.reconcileMs -lt 5000 -or $config.dispatch.reconcileMs -gt 300000)) {
      throw 'dispatch.reconcileMs must be an integer between 5000 and 300000.'
    }
    if ($null -ne $config.dispatch.leaseRenewMs -and (($config.dispatch.leaseRenewMs -isnot [int] -and $config.dispatch.leaseRenewMs -isnot [long]) -or $config.dispatch.leaseRenewMs -lt 1000 -or $config.dispatch.leaseRenewMs -gt 60000)) {
      throw 'dispatch.leaseRenewMs must be an integer between 1000 and 60000.'
    }
    if ($null -ne $config.dispatch.waitTimeoutMs -and (($config.dispatch.waitTimeoutMs -isnot [int] -and $config.dispatch.waitTimeoutMs -isnot [long]) -or $config.dispatch.waitTimeoutMs -lt 5000 -or $config.dispatch.waitTimeoutMs -gt 300000)) {
      throw 'dispatch.waitTimeoutMs must be an integer between 5000 and 300000.'
    }
  }
  if ($config.PSObject.Properties.Name -contains 'feishu') {
    if ($config.feishu -isnot [PSCustomObject]) { throw 'feishu must be an object.' }
    foreach ($key in $config.feishu.PSObject.Properties.Name) {
      if ($key -notin @('mode', 'threadMode', 'configFile', 'ownerOpenId', 'topicGroupChatId', 'defaultNotifyChannel', 'cardMode', 'platform', 'openBaseUrl')) { throw 'Unknown feishu configuration field.' }
    }
    if ($config.feishu.mode -isnot [string] -or $config.feishu.mode -notin @('off', 'embedded')) {
      throw 'feishu.mode must be off or embedded.'
    }
    if ($config.feishu.PSObject.Properties.Name -contains 'threadMode' -and ($config.feishu.threadMode -isnot [string] -or $config.feishu.threadMode -notin @('auto', 'reply', 'topic-group'))) {
      throw 'feishu.threadMode must be auto, reply or topic-group.'
    }
    if ($config.feishu.PSObject.Properties.Name -contains 'defaultNotifyChannel' -and ($config.feishu.defaultNotifyChannel -isnot [string] -or $config.feishu.defaultNotifyChannel -notin @('telegram', 'feishu'))) {
      throw 'feishu.defaultNotifyChannel must be telegram or feishu.'
    }
    if ($config.feishu.PSObject.Properties.Name -contains 'cardMode' -and ($config.feishu.cardMode -isnot [string] -or $config.feishu.cardMode -notin @('cardkit', 'patch'))) {
      throw 'feishu.cardMode must be cardkit or patch.'
    }
    if ($config.feishu.PSObject.Properties.Name -contains 'platform' -and ($config.feishu.platform -isnot [string] -or $config.feishu.platform -notin @('feishu', 'lark'))) {
      throw 'feishu.platform must be feishu or lark.'
    }
    if ($config.feishu.PSObject.Properties.Name -contains 'openBaseUrl' -and ($config.feishu.openBaseUrl -isnot [string] -or [string]::IsNullOrWhiteSpace($config.feishu.openBaseUrl))) {
      throw 'feishu.openBaseUrl must be a nonempty string.'
    }
    foreach ($key in @('configFile', 'ownerOpenId', 'topicGroupChatId')) {
      if ($null -ne $config.feishu.$key -and $config.feishu.$key -isnot [string]) {
        throw "Invalid workbench configuration: feishu.$key must be a string."
      }
    }
  }
  return $config
}

# CommandLineToArgvW-compatible quoting, including quotes and trailing backslashes.
function ConvertTo-WorkbenchArgument([string]$Value) {
  return '"' + (($Value -replace '(\\*)"', '$1$1\"') -replace '(\\+)$', '$1$1') + '"'
}

function Initialize-WorkbenchEgoBrowserPath([string]$UserProfilePath = $env:USERPROFILE) {
  if (Get-Command ego-browser -CommandType Application -ErrorAction SilentlyContinue) { return }
  if ([string]::IsNullOrWhiteSpace($UserProfilePath)) { return }
  $egoDirectory = Join-Path $UserProfilePath '.local/share/ego/active_version_dir'
  if (-not (Test-Path -LiteralPath (Join-Path $egoDirectory 'ego-browser.exe') -PathType Leaf)) { return }
  $normalizedDirectory = $egoDirectory.Replace('/', '\').TrimEnd('\')
  $pathDirectories = @($env:Path -split ';' | ForEach-Object { $_.Trim().Trim('"').Replace('/', '\').TrimEnd('\') })
  if ($pathDirectories -notcontains $normalizedDirectory) {
    if ([string]::IsNullOrEmpty($env:Path)) { $env:Path = $egoDirectory }
    else { $env:Path = "$env:Path;$egoDirectory" }
  }
}

function Initialize-WorkbenchEnvironment {
  $config = Get-WorkbenchConfig
  $env:PI_CODING_AGENT_DIR = Join-Path $WorkbenchRoot '.pi-agent-joye'
  $env:npm_config_cache = Join-Path $WorkbenchRoot '.npm-cache'
  $env:Path = "$(Join-Path $WorkbenchRoot 'herdr');$env:Path"
  Initialize-WorkbenchEgoBrowserPath
  $secrets = Join-Path $env:PI_CODING_AGENT_DIR 'local-secrets.env'
  if (Test-Path -LiteralPath $secrets) {
    foreach ($line in Get-Content -LiteralPath $secrets) {
      $entry = $line.Trim()
      if (-not $entry -or $entry.StartsWith('#')) { continue }
      $separator = $entry.IndexOf('=')
      if ($separator -lt 1) { continue }
      $key = $entry.Substring(0, $separator).Trim()
      if ($key -notmatch '^[A-Za-z_][A-Za-z0-9_]*$') { throw 'Invalid local secret variable name.' }
      if (-not [Environment]::GetEnvironmentVariable($key)) {
        $value = $entry.Substring($separator + 1).Trim().Trim('"').Trim("'")
        if ($value) { Set-Item -LiteralPath "env:$key" -Value $value }
      }
    }
  }
  if (-not $env:OPENAI_BASE_URL -and $config.openaiBaseUrl) { $env:OPENAI_BASE_URL = $config.openaiBaseUrl }
  # The CommandCode CLI login file is the source of truth for this provider.
  # Always refresh it after local-secrets.env so a rotated login cannot leave
  # Herdr using a stale COMMANDCODE_API_KEY from the local secrets file.
  if ($config.commandCodeAuthFile) {
    $authPath = $config.commandCodeAuthFile -replace '^~[/\\]', "$env:USERPROFILE/"
    if (Test-Path -LiteralPath $authPath) {
      try {
        $commandCodeKey = (Get-Content -LiteralPath $authPath -Raw | ConvertFrom-Json).apiKey
        if ($commandCodeKey -isnot [string] -or [string]::IsNullOrWhiteSpace($commandCodeKey)) { throw 'Missing apiKey' }
        $env:COMMANDCODE_API_KEY = $commandCodeKey
      } catch { throw 'Invalid CommandCode auth file (contents omitted).' }
    }
  }
}

function Get-WorkbenchHash([string]$Value) {
  $hash = [System.Security.Cryptography.SHA256]::Create()
  try { return [BitConverter]::ToString($hash.ComputeHash([Text.Encoding]::UTF8.GetBytes($Value))).Replace('-', '') }
  finally { $hash.Dispose() }
}

function Get-WorkbenchMutexName {
  return "Local\AgentWorkbench-$(Get-WorkbenchHash $WorkbenchRoot.ToLowerInvariant())"
}

function Get-WorkbenchInstance([string]$RecordName = 'workbench-instance.json') {
  if ($RecordName -notin @('workbench-instance.json', 'herdr-instance.json')) { throw 'Unknown managed component.' }
  $path = Join-Path $WorkbenchRoot ".runtime/$RecordName"
  if (-not (Test-Path -LiteralPath $path)) { return @{ status = 'unmanaged'; detail = 'No managed record; external Pi instances are not detected.' } }
  try {
    $record = Get-Content -LiteralPath $path -Raw | ConvertFrom-Json
    if ($record.schemaVersion -ne 1 -or -not $record.pid -or -not $record.creationTime -or -not $record.executable -or -not $record.commandLineHash) { throw 'Invalid identity' }
    $process = Get-Process -Id $record.pid -ErrorAction SilentlyContinue
    if (-not $process) { return @{ status = 'stopped'; detail = 'Recorded process has exited.' } }
    # PowerShell 7 会把 JSON 日期解析为 DateTime；5 保留字符串。比较 UTC tick，不依赖隐式字符串转换。
    $recordStart = if ($record.creationTime -is [DateTime]) { $record.creationTime.ToUniversalTime() } else { [DateTimeOffset]::Parse($record.creationTime).UtcDateTime }
    if ($process.StartTime.ToUniversalTime().Ticks -ne $recordStart.Ticks) { throw 'PID identity mismatch' }
    $info = Get-CimInstance Win32_Process -Filter "ProcessId = $($record.pid)"
    if (-not $info -or $info.ExecutablePath -ne $record.executable -or (Get-WorkbenchHash $info.CommandLine) -ne $record.commandLineHash) { throw 'Command identity mismatch' }
    return @{ status = 'running'; detail = 'Process alive; consult bound health receipt for extension readiness. Business progress is not inferred.'; process = $process; record = $record }
  } catch { return @{ status = 'unknown'; detail = 'Identity cannot be confirmed; no process will be stopped.' } }
}
