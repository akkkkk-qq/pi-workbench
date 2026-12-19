$ErrorActionPreference = "Stop"

# Legacy entry point, kept so existing shortcuts keep working.
# Single-runtime policy: this workspace runs exactly one Pi installation and one
# agent directory, so this now delegates to run-pi-joye.ps1 instead of launching
# a second runtime (pi-runtime/) against a second agent dir (.pi-agent).
& (Join-Path (Split-Path -Parent $MyInvocation.MyCommand.Path) 'run-pi-joye.ps1') @args
exit $LASTEXITCODE
