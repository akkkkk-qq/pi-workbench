$ErrorActionPreference = "Stop"

# Legacy entry point, kept so existing shortcuts keep working.
# Single-runtime policy: this workspace runs exactly one Pi installation and one
# agent directory, so this now delegates to run-pi-main.ps1 instead of launching
# a second runtime (pi-runtime/) against a separate legacy agent directory.
& (Join-Path (Split-Path -Parent $MyInvocation.MyCommand.Path) 'run-pi-main.ps1') @args
exit $LASTEXITCODE
