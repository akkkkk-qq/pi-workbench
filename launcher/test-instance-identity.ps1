$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'common.ps1')
. (Join-Path $PSScriptRoot 'health.ps1')
$originalRoot = $WorkbenchRoot
$fixtureRoot = Join-Path ([IO.Path]::GetTempPath()) ('work-pi-identity-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path (Join-Path $fixtureRoot '.runtime') -Force | Out-Null
$WorkbenchRoot = $fixtureRoot
$script:identityStart = [DateTime]::UtcNow.AddMinutes(-1)
$script:identityCommand = 'node fixture-main.js'
$script:childParent = 123
function Get-Process { [CmdletBinding()] param([int]$Id) return [pscustomobject]@{Id=$Id;StartTime=$script:identityStart} }
function Get-CimInstance {
  [CmdletBinding()] param([string]$ClassName,[string]$Filter)
  if ($Filter -match '456') { return [pscustomobject]@{ProcessId=456;ParentProcessId=$script:childParent;ExecutablePath='C:\fixture\node.exe';CreationDate=$script:identityStart.AddSeconds(1)} }
  return [pscustomobject]@{ExecutablePath='C:\fixture\node.exe';CommandLine=$script:identityCommand}
}
function Assert-Identity($Condition,[string]$Message) { if (-not $Condition) { throw $Message } }
try {
  $record = @{schemaVersion=1;pid=123;instanceId='fixture';supervised=$true;creationTime=$script:identityStart.ToString('o');executable='C:\fixture\node.exe';commandLineHash=(Get-WorkbenchHash $script:identityCommand)}
  function Save-Identity { $record | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $fixtureRoot '.runtime/workbench-instance.json') -Encoding UTF8 }
  Save-Identity
  $initial=Get-WorkbenchInstance
  if ($initial.status -ne 'running') { Write-Output "Fixture identity error: $($Error[0].Exception.Message)" }
  Assert-Identity ($initial.status -eq 'running') '准确进程身份必须在当前PowerShell版本识别为running'
  $savedTime=$record.creationTime;$record.creationTime=$script:identityStart.AddTicks(1).ToString('o');Save-Identity
  Assert-Identity ((Get-WorkbenchInstance).status -eq 'unknown') '出生时间差一个tick也不能认成原进程'
  $record.creationTime=$savedTime;Save-Identity
  $script:identityCommand='node another.js'
  Assert-Identity ((Get-WorkbenchInstance).status -eq 'unknown') '命令变化必须保留unknown'
  $script:identityCommand='node fixture-main.js'
  $health=@{schemaVersion=1;instanceId='fixture';generation='generation';pid=456;observedAt=[DateTime]::UtcNow.ToString('o');lifecycle='ready';sessionReady=$true;controlRuntime=$true;relayActive=$true;activity='idle';telegram=@{configured=$true;ownership='held';transport='unverified'}}
  $health | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $fixtureRoot '.runtime/workbench-health.json') -Encoding UTF8
  Assert-Identity ((Get-WorkbenchReadiness (Get-WorkbenchInstance)).status -eq 'extension_ready') '监督器子进程的整型PID和日期必须跨版本验证'
  $script:childParent=999
  Assert-Identity ((Get-WorkbenchReadiness (Get-WorkbenchInstance)).status -eq 'unknown') '错误父进程不能通过健康核对'
  $script:childParent=123
  foreach($invalidPid in @([long]2147483648,123.5,'456','123',0)) {
    $health.pid=$invalidPid
    $health | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $fixtureRoot '.runtime/workbench-health.json') -Encoding UTF8
    Assert-Identity ((Get-WorkbenchReadiness (Get-WorkbenchInstance)).status -eq 'unknown') '非法PID类型或范围不能通过健康核对'
  }
  $health.pid=456;$health.observedAt=[DateTime]::UtcNow.AddMinutes(1).ToString('o')
  $health | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $fixtureRoot '.runtime/workbench-health.json') -Encoding UTF8
  Assert-Identity ((Get-WorkbenchReadiness (Get-WorkbenchInstance)).status -eq 'unknown') '未来心跳不能通过健康核对'
  $health.observedAt=[DateTime]::UtcNow.AddMinutes(-1).ToString('o')
  $health | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $fixtureRoot '.runtime/workbench-health.json') -Encoding UTF8
  Assert-Identity ((Get-WorkbenchReadiness (Get-WorkbenchInstance)).status -eq 'stale') '过期心跳必须保留stale'
  # 可选 channels 字段（含飞书观测）必须通过健康核对并按白名单投影，非法值降级 unknown。
  $health.observedAt=[DateTime]::UtcNow.ToString('o')
  $health.channels=@{telegram=@{configured=$true;ownership='not_held';transport='unverified'};feishu=@{configured=$true;mode='embedded';ownership='held';transport='connected'}}
  $health | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $fixtureRoot '.runtime/workbench-health.json') -Encoding UTF8
  $multiReadiness = Get-WorkbenchReadiness (Get-WorkbenchInstance)
  Assert-Identity ($multiReadiness.status -eq 'extension_ready' -and $multiReadiness.channels.feishu.ownership -eq 'held' -and $multiReadiness.channels.feishu.transport -eq 'connected') '包含合法 channels.feishu 的健康回执必须识别为 extension_ready'
  $health.channels.feishu.mode='invalid'
  $health | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $fixtureRoot '.runtime/workbench-health.json') -Encoding UTF8
  Assert-Identity ((Get-WorkbenchReadiness (Get-WorkbenchInstance)).status -eq 'unknown') '非法 channels.feishu.mode 不能通过健康核对'
  # 模拟 Windows 短暂独占锁冲突，验证 PowerShell 5.1 下能够解包 MethodInvocationException 并重试读回执。
  $health.channels.feishu.mode='embedded'
  $health.observedAt=[DateTime]::UtcNow.ToString('o')
  $healthPath = Join-Path $fixtureRoot '.runtime/workbench-health.json'
  $health | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $healthPath -Encoding UTF8
  $lockStream = [IO.File]::Open($healthPath, [IO.FileMode]::Open, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
  $readySignal = [Threading.ManualResetEventSlim]::new($false)
  $releaser = [powershell]::Create()
  [void]$releaser.AddScript('param($s,$ready); $ready.Set(); Start-Sleep -Milliseconds 20; $s.Dispose()').AddArgument($lockStream).AddArgument($readySignal)
  $releaseHandle = $releaser.BeginInvoke()
  try {
    [void]$readySignal.Wait(2000)
    Assert-Identity ((Get-WorkbenchReadiness (Get-WorkbenchInstance)).status -eq 'extension_ready') '短暂文件独占锁释放后必须重试读通健康回执'
  } finally {
    try { $releaser.EndInvoke($releaseHandle) } catch {}
    $releaser.Dispose()
    $readySignal.Dispose()
    try { $lockStream.Dispose() } catch {}
  }
  Write-Output "PASS: instance identity and child health, PowerShell $($PSVersionTable.PSVersion)"
} finally {
  $WorkbenchRoot=$originalRoot
  $resolved=[IO.Path]::GetFullPath($fixtureRoot);$temporary=[IO.Path]::GetFullPath([IO.Path]::GetTempPath())
  if (-not $resolved.StartsWith($temporary,[StringComparison]::OrdinalIgnoreCase) -or (Split-Path $resolved -Leaf) -notlike 'work-pi-identity-*') { throw '临时目录越界，拒绝清理' }
  Remove-Item -LiteralPath $resolved -Recurse -Force
}
