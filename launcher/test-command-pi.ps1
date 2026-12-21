$ErrorActionPreference = 'Stop'
$sandbox = Join-Path ([IO.Path]::GetTempPath()) ('workbench-command-pi-' + [guid]::NewGuid())
function Assert($condition, [string]$message) { if (-not $condition) { throw $message } }
function Invoke-Entry([string[]]$EntryArguments) {
  $output = & powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File (Join-Path $sandbox 'launcher/command-pi.ps1') @EntryArguments 2>&1
  return @{ exitCode = $LASTEXITCODE; output = ($output | Out-String) }
}
try {
  New-Item -ItemType Directory -Path (Join-Path $sandbox 'launcher') -Force | Out-Null
  Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'command-pi.ps1') -Destination (Join-Path $sandbox 'launcher/command-pi.ps1')
  '' | Set-Content -LiteralPath (Join-Path $sandbox 'launcher/health.ps1')
  @'
function Enter-WorkbenchMainPane([string[]]$PiArguments) {
  @{arguments=@($PiArguments)} | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $WorkbenchRoot 'entered.json') -Encoding UTF8
}
'@ | Set-Content -LiteralPath (Join-Path $sandbox 'launcher/main-pane.ps1') -Encoding UTF8
  @'
$WorkbenchRoot = Split-Path -Parent $PSScriptRoot
function Initialize-WorkbenchEnvironment {}
function Get-WorkbenchInstance { return @{status = (Get-Content -LiteralPath (Join-Path $WorkbenchRoot 'state.txt') -Raw).Trim(); pid = 12345} }
function Get-PiRuntimeEntry { return (Join-Path $WorkbenchRoot 'fake-cli.cjs') }
'@ | Set-Content -LiteralPath (Join-Path $sandbox 'launcher/common.ps1') -Encoding UTF8
  @'
param([switch]$Interactive)
@{interactive=$Interactive.IsPresent;args=@($args)} | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $PSScriptRoot 'started.json') -Encoding UTF8
exit 0
'@ | Set-Content -LiteralPath (Join-Path $sandbox 'run-pi-main.ps1') -Encoding UTF8
  @'
require('node:fs').writeFileSync(require('node:path').join(__dirname,'direct.json'),JSON.stringify({role:process.env.PI_AGENT_WORKSPACE_ROLE,args:process.argv.slice(2)}));
'@ | Set-Content -LiteralPath (Join-Path $sandbox 'fake-cli.cjs') -Encoding UTF8
  'running' | Set-Content -LiteralPath (Join-Path $sandbox 'state.txt')
  $result = Invoke-Entry @()
  Assert ($result.exitCode -eq 0) 'An existing main should be reported successfully.'
  Assert (-not (Test-Path -LiteralPath (Join-Path $sandbox 'started.json'))) 'Plain pi silently started an auxiliary session while main was running.'
  Assert (Test-Path -LiteralPath (Join-Path $sandbox 'entered.json')) 'Plain pi did not enter the fixed main workspace.'
  $result = Invoke-Entry @('-Interactive', '--model', 'test/model')
  $direct = Get-Content -LiteralPath (Join-Path $sandbox 'direct.json') -Raw | ConvertFrom-Json
  Assert ($result.exitCode -eq 0 -and $direct.role -eq 'interactive' -and $direct.args[1] -eq 'test/model') 'Explicit auxiliary invocation lost its role or model arguments.'
  $result = Invoke-Entry @('-Interactive', '--session', '01a14cfa-af5b-752a-8111-b5dc7ae97ca6')
  $direct = Get-Content -LiteralPath (Join-Path $sandbox 'direct.json') -Raw | ConvertFrom-Json
  Assert ($result.exitCode -eq 0 -and $direct.role -eq 'interactive' -and $direct.args[0] -eq '--session' -and $direct.args[1] -eq '01a14cfa-af5b-752a-8111-b5dc7ae97ca6') 'Explicit session restore was intercepted or changed by main routing.'
  Remove-Item -LiteralPath (Join-Path $sandbox 'direct.json')
  $result = Invoke-Entry @('--version')
  Assert ($result.exitCode -eq 0 -and (Test-Path -LiteralPath (Join-Path $sandbox 'direct.json'))) 'Machine CLI invocation was intercepted by main-instance handling.'
  'stopped' | Set-Content -LiteralPath (Join-Path $sandbox 'state.txt')
  $result = Invoke-Entry @('--model', 'test/main')
  $entered = Get-Content -LiteralPath (Join-Path $sandbox 'entered.json') -Raw | ConvertFrom-Json
  Assert ($result.exitCode -eq 0 -and $entered.arguments[1] -eq 'test/main') 'Main workspace arguments were lost.'
  Write-Host 'PASS: plain pi enters fixed workspace; auxiliary is explicit; direct CLI and main arguments preserved.'
} finally {
  $resolvedSandbox = [IO.Path]::GetFullPath($sandbox)
  $tempRoot = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\') + '\'
  if ($resolvedSandbox.StartsWith($tempRoot, [StringComparison]::OrdinalIgnoreCase) -and (Split-Path -Leaf $resolvedSandbox) -like 'workbench-command-pi-*') {
    Remove-Item -LiteralPath $resolvedSandbox -Recurse -Force -ErrorAction SilentlyContinue
  }
}
