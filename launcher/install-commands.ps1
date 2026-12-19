$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$bin = Join-Path $PSScriptRoot 'bin'
function Add-CommandPath([string]$Value) {
  $rest = @($Value -split ';' | Where-Object { $_ -and $_.TrimEnd('\', '/') -ne $bin.TrimEnd('\', '/') })
  return (@($bin) + $rest) -join ';'
}
[Environment]::SetEnvironmentVariable('Path', (Add-CommandPath ([Environment]::GetEnvironmentVariable('Path', 'User'))), 'User')
[Environment]::SetEnvironmentVariable('PI_CODING_AGENT_DIR', (Join-Path $root '.pi-agent-joye'), 'User')
$env:Path = Add-CommandPath $env:Path
$env:PI_CODING_AGENT_DIR = Join-Path $root '.pi-agent-joye'
Write-Host "Installed herdr/pi commands: $bin"
Write-Host 'Reopen existing terminals to use the new commands.'
