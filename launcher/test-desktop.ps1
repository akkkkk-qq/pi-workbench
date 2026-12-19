$ErrorActionPreference='Stop'
. (Join-Path $PSScriptRoot 'desktop-actions.ps1')
function Assert-Desktop($Condition,[string]$Message) { if (-not $Condition) { throw $Message } }
# 按 Get-WorkbenchReadiness 实际返回的取值构造正反例，避免再用不会出现的 status='ready' 掩盖缺陷。
$held=@{status='extension_ready'; extension='ready'; sessionReady=$true; telegram=@{configured=$true; ownership='held'; transport='unverified'}}
$unknown=Get-DesktopView @{status='unknown'} $held
Assert-Desktop (-not $unknown.canStart -and -not $unknown.canStop -and $unknown.title -eq '需要检查') '未知身份不得启动或停止。'
$stopped=Get-DesktopView @{status='stopped'} $held
Assert-Desktop ($stopped.canStart -and -not $stopped.canStop -and $stopped.title -eq '助手未运行') '停止实例不得使用旧健康回执。'
$ready=Get-DesktopView @{status='running'} $held
Assert-Desktop ($ready.title -eq '助手已运行' -and -not $ready.canStart -and $ready.canStop) 'extension_ready 且 sessionReady=true 且 ownership=held 时必须展示助手已运行。'
Assert-Desktop ($ready.detail -match '确认可收发' -and $ready.detail -notmatch '已连接') '持有所有权不证明实际收发。'
# 扩展未就绪、回执过期或身份/结构未知时必须维持待确认，不得误报就绪。
foreach ($case in @(
  @{ name='initialized'; health=@{status='initialized'; extension='ready'; sessionReady=$false; telegram=@{ownership='held'}} },
  @{ name='stale'; health=@{status='stale'; extension='unknown'; telegram=@{ownership='held'}} },
  @{ name='unknown'; health=@{status='unknown'; extension='unknown'; telegram=@{ownership='unknown'}} },
  @{ name='unverified'; health=@{status='unverified'; extension='unknown'; telegram=@{ownership='unknown'}} },
  @{ name='extension_ready_session_false'; health=@{status='extension_ready'; extension='ready'; sessionReady=$false; telegram=@{ownership='held'}} },
  @{ name='extension_ready_session_missing'; health=@{status='extension_ready'; extension='ready'; telegram=@{ownership='held'}} },
  @{ name='extension_ready_ownership_not_held'; health=@{status='extension_ready'; extension='ready'; sessionReady=$true; telegram=@{ownership='not_held'}} },
  @{ name='extension_ready_ownership_unknown'; health=@{status='extension_ready'; extension='ready'; sessionReady=$true; telegram=@{ownership='unknown'}} }
)) {
  $view=Get-DesktopView @{status='running'} $case.health
  Assert-Desktop ($view.title -match '待确认' -and -not $view.canStart -and $view.canStop) "场景 $($case.name) 不得展示就绪，应保持待确认（实际：$($view.title)）。"
}
# 扩展失败（status/extension/lifecycle 为 failed）必须提示需要检查，不得误报就绪。
foreach ($failedHealth in @(
  @{status='failed'; extension='failed'; sessionReady=$true; telegram=@{ownership='held'}},
  @{status='extension_ready'; lifecycle='failed'; sessionReady=$true; telegram=@{ownership='held'}}
)) {
  $failedView=Get-DesktopView @{status='running'} $failedHealth
  Assert-Desktop ($failedView.title -eq '需要检查' -and -not $failedView.canStart -and $failedView.canStop) "failed 回执必须提示需要检查，不得误报就绪（实际：$($failedView.title)）。"
}

$WorkbenchRoot=Join-Path ([IO.Path]::GetTempPath()) ('desktop-test-' + [guid]::NewGuid())
New-Item -ItemType Directory -Path (Join-Path $WorkbenchRoot '.runtime') -Force | Out-Null
$script:killCount=0; $script:identityReads=0; $script:changeIdentity=$false
$fakeProcess=[pscustomobject]@{Id=123}
$fakeProcess | Add-Member ScriptMethod WaitForExit { param($Timeout) return $true }
function Get-WorkbenchInstance {
  $script:identityReads++
  $id=if ($script:changeIdentity -and $script:identityReads -gt 1) { 'replacement' } else { 'expected' }
  return @{status='running'; record=@{instanceId=$id}; process=$fakeProcess}
}
function taskkill.exe { $script:killCount++; $global:LASTEXITCODE=0 }
try {
  $refused=$false
  try { Stop-DesktopMain 'wrong' } catch { $refused=$true }
  Assert-Desktop ($refused -and $script:killCount -eq 0) '旧窗口不得停止新实例。'
  $script:identityReads=0; $script:changeIdentity=$true; $refused=$false
  try { Stop-DesktopMain 'expected' } catch { $refused=$true }
  Assert-Desktop ($refused -and $script:killCount -eq 0) '停止前身份变化必须拒绝终止。'
  $script:identityReads=0; $script:changeIdentity=$false
  $message=Stop-DesktopMain 'expected'
  $marker=Get-Content -LiteralPath (Join-Path $WorkbenchRoot '.runtime/workbench-stop.json') -Raw | ConvertFrom-Json
  Assert-Desktop ($script:killCount -eq 1 -and $marker.instanceId -eq 'expected' -and $marker.reason -eq 'explicit_agent_stop') '停止必须保存现有协议的主动停止标记。'
  Assert-Desktop ($message -match 'Herdr 保留') '停止范围必须明确。'
  # 运行窗口实际使用的后台 Job，验证跨进程参数、无客户端启动与异常回传。
  $tokens=$null; $parseErrors=$null
  $ast=[Management.Automation.Language.Parser]::ParseFile((Join-Path $PSScriptRoot 'desktop.ps1'),[ref]$tokens,[ref]$parseErrors)
  Assert-Desktop ($parseErrors.Count -eq 0) '窗口脚本语法错误。'
  $command=$ast.Find({param($Node) $Node -is [Management.Automation.Language.CommandAst] -and $Node.GetCommandName() -eq 'Start-Job'},$true)
  $worker=($command.CommandElements | Where-Object {$_ -is [Management.Automation.Language.ScriptBlockExpressionAst]}).ScriptBlock.GetScriptBlock()
  New-Item -ItemType Directory -Path (Join-Path $WorkbenchRoot 'launcher') -Force | Out-Null
  @'
$WorkbenchRoot=Split-Path -Parent $PSScriptRoot
function Initialize-WorkbenchEnvironment {}
function Get-WorkbenchInstance { return @{status='stopped'} }
'@ | Set-Content -LiteralPath (Join-Path $WorkbenchRoot 'launcher/common.ps1') -Encoding UTF8
  @'
function Get-WorkbenchReadiness($Instance) { return @{status='unverified'} }
function Get-WorkbenchHealth { return @{checks=@(@{id='fixture';status='ok';detail='isolated'})} }
'@ | Set-Content -LiteralPath (Join-Path $WorkbenchRoot 'launcher/health.ps1') -Encoding UTF8
  @'
function Enter-WorkbenchMainPane([switch]$NoAttach) {
  if (-not $NoAttach) { throw 'Client attachment forbidden in desktop startup test.' }
  'started' | Set-Content -LiteralPath (Join-Path $WorkbenchRoot 'started.txt')
}
'@ | Set-Content -LiteralPath (Join-Path $WorkbenchRoot 'launcher/main-pane.ps1') -Encoding UTF8
  foreach ($operation in @('status','start','doctor')) {
    $job=Start-Job -ScriptBlock $worker -ArgumentList $WorkbenchRoot,(Join-Path $PSScriptRoot 'desktop-actions.ps1'),$operation,''
    try {
      $null=Wait-Job $job -Timeout 20
      $result=@(Receive-Job $job) | Select-Object -Last 1
      Assert-Desktop ($result.ok -and $result.action -eq $operation) "后台操作失败：$operation"
    } finally { Remove-Job $job -Force }
  }
  Assert-Desktop (Test-Path -LiteralPath (Join-Path $WorkbenchRoot 'started.txt')) '后台启动未调用原主入口。'
  'throw "fixture failure"' | Set-Content -LiteralPath (Join-Path $WorkbenchRoot 'launcher/common.ps1') -Encoding UTF8
  $job=Start-Job -ScriptBlock $worker -ArgumentList $WorkbenchRoot,(Join-Path $PSScriptRoot 'desktop-actions.ps1'),'start',''
  try {
    $null=Wait-Job $job -Timeout 20
    $result=@(Receive-Job $job) | Select-Object -Last 1
    Assert-Desktop (-not $result.ok -and $result.message -eq 'fixture failure') '后台异常未回传窗口。'
  } finally { Remove-Job $job -Force }
  # 在隔离沙箱中验证 health.ps1 的 extensions 检查：仅存在有效外部绝对引用时为 ok，缺失本地引用时仍为 warn。
  $repoRoot=Split-Path -Parent $PSScriptRoot
  $healthSandbox=Join-Path $WorkbenchRoot 'health-sandbox'
  $externalPkg=Join-Path $WorkbenchRoot 'external-pkg'
  $fakeCliDir=Join-Path $healthSandbox 'runtimes/pi-1.0.0/node_modules/@earendil-works/pi-coding-agent/dist/bundle'
  New-Item -ItemType Directory -Path $externalPkg,(Join-Path $healthSandbox 'launcher'),(Join-Path $healthSandbox 'config'),(Join-Path $healthSandbox '.pi-agent-joye'),(Join-Path $healthSandbox '.runtime'),$fakeCliDir -Force | Out-Null
  Copy-Item -LiteralPath (Join-Path $repoRoot 'resolve-pi-runtime.ps1') -Destination $healthSandbox
  foreach ($file in @('common.ps1','health.ps1')) {
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot $file) -Destination (Join-Path $healthSandbox 'launcher')
  }
  '{"schemaVersion":1,"name":"Test","herdr":{"mode":"disabled"}}' | Set-Content -LiteralPath (Join-Path $healthSandbox 'config/workbench.json') -Encoding UTF8
  'if (process.argv.includes("--version")) { console.log("1.0.0"); process.exit(0); }' | Set-Content -LiteralPath (Join-Path $fakeCliDir 'cli.js') -Encoding UTF8
  $runHealthCheck={
    param($SandboxPath,$SettingsJson)
    $ErrorActionPreference='Stop'
    $SettingsJson | Set-Content -LiteralPath (Join-Path $SandboxPath '.pi-agent-joye/settings.json') -Encoding UTF8
    . (Join-Path $SandboxPath 'launcher/common.ps1')
    . (Join-Path $SandboxPath 'launcher/health.ps1')
    $selfProc=Get-Process -Id $PID
    $live=@{status='running'; process=$selfProc; record=@{instanceId='ext-check'; supervised=$false}}
    @{schemaVersion=1; instanceId='ext-check'; pid=$PID; generation='gen-1'; observedAt=[DateTime]::UtcNow.ToString('o');
      lifecycle='ready'; sessionReady=$true; activity='idle'; controlRuntime=$true; relayActive=$true;
      telegram=@{configured=$true; ownership='held'; transport='unverified'}} |
      ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $SandboxPath '.runtime/workbench-health.json') -Encoding UTF8
    Get-WorkbenchHealth $live -SkipNetworkProbe
  }
  $extOnlySettings=(@{packages=@(@{source=$externalPkg})} | ConvertTo-Json -Depth 4)
  $job=Start-Job -ScriptBlock $runHealthCheck -ArgumentList $healthSandbox,$extOnlySettings
  try {
    $null=Wait-Job $job -Timeout 20
    $extReport=@(Receive-Job $job) | Select-Object -Last 1
    $extCheck=@($extReport.checks | Where-Object { $_.id -eq 'extensions' })
    Assert-Desktop ($extCheck.Count -eq 1 -and $extCheck[0].status -eq 'ok' -and $extCheck[0].detail -match 'outside this checkout') '仅存在有效外部绝对引用时 extensions 检查应为 ok 并说明外部引用。'
    Assert-Desktop ($extReport.status -eq 'ok') "仅外部绝对引用不得导致 doctor 总状态变 warn（实际：$($extReport.status)）。"
  } finally { Remove-Job $job -Force }
  $missingLocal=Join-Path $healthSandbox 'missing-extension.ts'
  $missingSettings=(@{packages=@(@{source=$externalPkg}); extensions=@($missingLocal)} | ConvertTo-Json -Depth 4)
  $job=Start-Job -ScriptBlock $runHealthCheck -ArgumentList $healthSandbox,$missingSettings
  try {
    $null=Wait-Job $job -Timeout 20
    $missReport=@(Receive-Job $job) | Select-Object -Last 1
    $missCheck=@($missReport.checks | Where-Object { $_.id -eq 'extensions' })
    Assert-Desktop ($missCheck.Count -eq 1 -and $missCheck[0].status -eq 'warn' -and $missCheck[0].detail -match '^1 unavailable local references') '存在缺失本地引用时 extensions 检查必须保持 warn。'
    Assert-Desktop ($missReport.status -eq 'warn') "存在缺失本地引用时总状态必须为 warn（实际：$($missReport.status)）。"
  } finally { Remove-Job $job -Force }
  Write-Host 'PASS: desktop state uncertainty, readiness branches, extensions check, stale receipts, stop identity race and stop intent.'
} finally {
  $resolved=[IO.Path]::GetFullPath($WorkbenchRoot)
  $temporary=[IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\') + '\'
  if ($resolved.StartsWith($temporary,[StringComparison]::OrdinalIgnoreCase) -and (Split-Path -Leaf $resolved) -like 'desktop-test-*') {
    Remove-Item -LiteralPath $resolved -Recurse -Force
  }
}
