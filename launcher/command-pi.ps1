param([switch]$Interactive)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'common.ps1')
Initialize-WorkbenchEnvironment
# 自动化调用保留原生 CLI；独立交互会话必须显式指定。
$direct = $Interactive -or ($args.Count -gt 0 -and $args[0] -eq 'mcp') -or @($args | Where-Object { $_ -in @('--mode', '--print', '-p', '--no-extensions', '--version', '--help', '-h') }).Count -gt 0
if ($direct) {
  $env:PI_AGENT_WORKSPACE_ROLE = 'interactive'
  & (Get-Command node.exe -ErrorAction Stop).Source (Get-PiRuntimeEntry $WorkbenchRoot) @args
  exit $LASTEXITCODE
}
. (Join-Path $PSScriptRoot 'health.ps1')
. (Join-Path $PSScriptRoot 'main-pane.ps1')
Enter-WorkbenchMainPane -PiArguments @($args)
