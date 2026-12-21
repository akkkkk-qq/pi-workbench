$ErrorActionPreference = 'Stop'
$fixtureRoot = Join-Path ([IO.Path]::GetTempPath()) ('work-pi-execution-policy-' + [guid]::NewGuid())
try {
  New-Item -ItemType Directory -Path (Join-Path $fixtureRoot 'launcher'),(Join-Path $fixtureRoot 'config') | Out-Null
  Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'common.ps1') -Destination (Join-Path $fixtureRoot 'launcher/common.ps1')
  Set-Content -LiteralPath (Join-Path $fixtureRoot 'resolve-pi-runtime.ps1') -Value ''
  . (Join-Path $fixtureRoot 'launcher/common.ps1')
  foreach ($execution in @(@{maxConcurrent=1},@{maxConcurrent=16},@{maxConcurrent=1;defaultDispatchMode='finite'},@{maxConcurrent=1;defaultDispatchMode='herdr-direct'},'absent')) {
    $config = @{schemaVersion=1;name='isolated fixture'}
    if ($execution -ne 'absent') { $config.execution = $execution }
    $config | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $fixtureRoot 'config/workbench.json')
    $null = Get-WorkbenchConfig
  }
  foreach ($number in @('1.0','1e0')) {
    '{"schemaVersion":1,"name":"isolated fixture","execution":{"maxConcurrent":NUMBER}}'.Replace('NUMBER',$number) | Set-Content -LiteralPath (Join-Path $fixtureRoot 'config/workbench.json')
    $null = Get-WorkbenchConfig
  }
  foreach ($execution in @($null,@(),@{},1,@{maxConcurrent=0},@{maxConcurrent=17},@{maxConcurrent=1.5},@{maxConcurrent='2'},@{maxConcurrent=2;unknown=3},@{maxConcurrent=2;defaultDispatchMode='unknown'})) {
    @{schemaVersion=1;name='isolated fixture';execution=$execution} | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $fixtureRoot 'config/workbench.json')
    $rejected = $false
    try { $null = Get-WorkbenchConfig } catch { $rejected = $true }
    if (-not $rejected) { throw 'Invalid execution policy was accepted.' }
  }
  Write-Output 'execution policy configuration PASS'
} finally {
  $fixtureResolved = [IO.Path]::GetFullPath($fixtureRoot)
  $fixtureTempRoot = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\')+'\'
  if (-not $fixtureResolved.StartsWith($fixtureTempRoot,[StringComparison]::OrdinalIgnoreCase) -or
      (Split-Path -Leaf $fixtureResolved) -notlike 'work-pi-execution-policy-*') { throw 'Refusing cleanup outside the execution-policy fixture directory.' }
  if (Test-Path -LiteralPath $fixtureResolved) { Remove-Item -LiteralPath $fixtureResolved -Recurse -Force }
}
