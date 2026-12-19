param()
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'common.ps1')
Initialize-WorkbenchEnvironment
$entry = Get-PiRuntimeEntry $WorkbenchRoot
$packageRoot = Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $entry))
node (Join-Path $PSScriptRoot 'check-ego.mjs') $packageRoot $env:PI_CODING_AGENT_DIR
exit $LASTEXITCODE
