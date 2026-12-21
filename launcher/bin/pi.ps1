param([switch]$Interactive)
$command = Join-Path (Split-Path -Parent $PSScriptRoot) 'command-pi.ps1'
if ($Interactive) { & powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File $command -Interactive @args }
else { & powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File $command @args }
$global:LASTEXITCODE = $LASTEXITCODE
