$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'launcher/common.ps1')
. (Join-Path $PSScriptRoot 'launcher/health.ps1')
. (Join-Path $PSScriptRoot 'launcher/runtime-manager.ps1')
try {
  Initialize-WorkbenchEnvironment
  $result = Start-WorkbenchHerdr
  Write-Host "Herdr: $($result.status) ($($result.ownership)) - $($result.detail)"
  if ($result.status -ne 'running') { exit 1 }
  Write-Host 'Herdr server ready; no main Pi or worker was launched. Use agent.ps1 start for the main workbench.'
  exit 0
} catch { Write-Error $_ -ErrorAction Continue; exit 1 }
