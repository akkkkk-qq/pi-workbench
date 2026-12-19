$ErrorActionPreference = 'Stop'
$workspaceRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
. (Join-Path $workspaceRoot 'launcher/common.ps1')
. (Join-Path $workspaceRoot 'launcher/health.ps1')
. (Join-Path $workspaceRoot 'launcher/runtime-manager.ps1')
Initialize-WorkbenchEnvironment
Initialize-WorkbenchHerdrEnvironment
$previousWorkspaceRole = $env:PI_AGENT_WORKSPACE_ROLE
try {
  $env:PI_AGENT_WORKSPACE_ROLE = 'interactive'
  try { $Host.UI.RawUI.WindowTitle = 'Herdr - AI Workspace' } catch {}
  Write-Host "Pi runtime: $((Get-PiRuntimeDir $workspaceRoot).Name)" -ForegroundColor DarkGray
  & (Join-Path $workspaceRoot 'herdr/herdr.exe') @args
  $herdrExitCode = $LASTEXITCODE
} finally {
  if ($null -eq $previousWorkspaceRole) { Remove-Item Env:PI_AGENT_WORKSPACE_ROLE -ErrorAction SilentlyContinue }
  else { $env:PI_AGENT_WORKSPACE_ROLE = $previousWorkspaceRole }
}
exit $herdrExitCode
