param([switch]$Force)
# Compatibility entry; never terminate a process using the old bare PID record.
& (Join-Path $PSScriptRoot 'agent.ps1') stop -Force:$Force
exit $LASTEXITCODE
