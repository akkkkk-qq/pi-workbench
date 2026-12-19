$ErrorActionPreference = 'Stop'
$source = Split-Path -Parent $PSScriptRoot
$sandbox = Join-Path ([IO.Path]::GetTempPath()) ('workbench-config-' + [guid]::NewGuid())
try {
  New-Item -ItemType Directory -Path (Join-Path $sandbox 'launcher') -Force | Out-Null
  New-Item -ItemType Directory -Path (Join-Path $sandbox 'config') | Out-Null
  Copy-Item -LiteralPath (Join-Path $source 'launcher/common.ps1') -Destination (Join-Path $sandbox 'launcher/common.ps1')
  Copy-Item -LiteralPath (Join-Path $source 'resolve-pi-runtime.ps1') -Destination $sandbox
  . (Join-Path $sandbox 'launcher/common.ps1')
  $configPath = Join-Path $sandbox 'config/workbench.json'
  $cases = @(
    @{ schema = '1'; timeout = '15000'; valid = $true },
    @{ schema = '1'; timeout = '1000'; valid = $true },
    @{ schema = '1'; timeout = '60000'; valid = $true },
    @{ schema = '"1"'; timeout = '15000'; valid = $false },
    @{ schema = 'true'; timeout = '15000'; valid = $false },
    @{ schema = '1.5'; timeout = '15000'; valid = $false },
    @{ schema = '2'; timeout = '15000'; valid = $false },
    @{ schema = '1'; timeout = '"15000"'; valid = $false },
    @{ schema = '1'; timeout = 'true'; valid = $false },
    @{ schema = '1'; timeout = '15000.5'; valid = $false },
    @{ schema = '1'; timeout = '999'; valid = $false },
    @{ schema = '1'; timeout = '60001'; valid = $false }
  )
  foreach ($case in $cases) {
    ('{"schemaVersion":' + $case.schema + ',"name":"Test","herdr":{"mode":"auto","readyTimeoutMs":' + $case.timeout + '}}') | Set-Content -LiteralPath $configPath
    $accepted = $true
    try { $null = Get-WorkbenchConfig } catch { $accepted = $false }
    if ($accepted -ne $case.valid) { throw "Unexpected configuration verdict: schema=$($case.schema), timeout=$($case.timeout), accepted=$accepted" }
  }
  $recoveryCases = @(
    @{ value = '{"enabled":true,"budget":3,"backoffMs":2000}'; valid = $true },
    @{ value = '{"enabled":false}'; valid = $true },
    @{ value = '{"enabled":"true"}'; valid = $false },
    @{ value = '{"enabled":true,"budget":0}'; valid = $false },
    @{ value = '{"enabled":true,"budget":6}'; valid = $false },
    @{ value = '{"enabled":true,"backoffMs":9}'; valid = $false },
    @{ value = '{"enabled":true,"backoffMs":60001}'; valid = $false }
  )
  foreach ($case in $recoveryCases) {
    ('{"schemaVersion":1,"name":"Test","crashRecovery":' + $case.value + '}') | Set-Content -LiteralPath $configPath
    $accepted = $true
    try { $null = Get-WorkbenchConfig } catch { $accepted = $false }
    if ($accepted -ne $case.valid) { throw 'Unexpected crash-recovery configuration verdict.' }
  }
  $feishuCases = @(
    @{ value = '{"mode":"off"}'; valid = $true },
    @{ value = '{"mode":"embedded","threadMode":"auto","configFile":".pi-agent-joye/feishu-agent/config.json","ownerOpenId":"ou_123","topicGroupChatId":"oc_456","defaultNotifyChannel":"telegram","cardMode":"cardkit","platform":"feishu","openBaseUrl":"https://open.feishu.cn"}'; valid = $true },
    @{ value = '{"mode":"embedded","threadMode":"reply","cardMode":"patch","platform":"lark"}'; valid = $true },
    @{ value = '{"mode":"embedded","threadMode":"topic-group"}'; valid = $true },
    @{ value = '{"mode":"standalone"}'; valid = $false },
    @{ value = '{}'; valid = $false },
    @{ value = '{"mode":"embedded","threadMode":"invalid"}'; valid = $false },
    @{ value = '{"mode":"embedded","cardMode":"legacy"}'; valid = $false },
    @{ value = '{"mode":"embedded","cardMode":true}'; valid = $false },
    @{ value = '{"mode":"embedded","platform":"wechat"}'; valid = $false },
    @{ value = '{"mode":"embedded","openBaseUrl":""}'; valid = $false },
    @{ value = '{"mode":"embedded","openBaseUrl":"   "}'; valid = $false },
    @{ value = '{"mode":"embedded","openBaseUrl":123}'; valid = $false },
    @{ value = '{"mode":"embedded","configFile":123}'; valid = $false },
    @{ value = '{"mode":"embedded","ownerOpenId":true}'; valid = $false },
    @{ value = '{"mode":"embedded","topicGroupChatId":[]}'; valid = $false },
    @{ value = '{"mode":"off","unknownField":1}'; valid = $false },
    @{ value = '"off"'; valid = $false }
  )
  foreach ($case in $feishuCases) {
    ('{"schemaVersion":1,"name":"Test","feishu":' + $case.value + '}') | Set-Content -LiteralPath $configPath
    $accepted = $true
    try { $null = Get-WorkbenchConfig } catch { $accepted = $false }
    if ($accepted -ne $case.valid) { throw "Unexpected feishu configuration verdict: $($case.value) accepted=$accepted" }
  }
  # 同时验证仓库真实 config/workbench.json 符合当前白名单校验。
  Copy-Item -LiteralPath (Join-Path $source 'config/workbench.json') -Destination $configPath -Force
  $realConfig = Get-WorkbenchConfig
  if ($realConfig.feishu.mode -notin @('off', 'embedded')) { throw 'Expected repository config/workbench.json feishu.mode to be off or embedded.' }
  "PASS: $($cases.Count + $recoveryCases.Count + $feishuCases.Count) isolated config cases on PowerShell $($PSVersionTable.PSVersion)."
} finally {
  $resolved = [IO.Path]::GetFullPath($sandbox)
  if (-not $resolved.StartsWith([IO.Path]::GetFullPath([IO.Path]::GetTempPath()), [StringComparison]::OrdinalIgnoreCase) -or
      (Split-Path -Leaf $resolved) -notmatch '^workbench-config-[0-9a-f-]{36}$') { throw 'Unsafe cleanup path.' }
  Remove-Item -LiteralPath $resolved -Recurse -Force
}
