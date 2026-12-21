# Single-runtime policy for this workspace.
#
# Only ONE Pi installation may be live: the newest runtimes/pi-<version>/ directory.
# Every launcher must resolve Pi through this file, so run-herdr.ps1, run-pi.ps1,
# run-pi-main.ps1 and normalize-pi-launchers.ps1 can never drift onto different
# versions or onto a stale copy in another folder.
$ErrorActionPreference = 'Stop'

function Get-PiRuntimeDir([string]$WorkspaceRoot) {
    $runtimesRoot = Join-Path $WorkspaceRoot 'runtimes'
    $entryRelative = 'node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js'
    if (-not (Test-Path -LiteralPath $runtimesRoot)) {
        throw "Pi runtimes directory not found: $runtimesRoot"
    }
    $candidates = @(
        Get-ChildItem -LiteralPath $runtimesRoot -Directory -Filter 'pi-*' | Where-Object {
            Test-Path -LiteralPath (Join-Path $_.FullName $entryRelative)
        }
    )
    if ($candidates.Count -eq 0) {
        throw "No usable Pi runtime under $runtimesRoot (expected runtimes/pi-<version>/$entryRelative)"
    }
    $ranked = $candidates | Sort-Object -Property @{ Expression = { ($_.Name -replace '^pi-', '') -as [version] } }
    return $ranked[-1]
}

function Get-PiRuntimeBinDir([string]$WorkspaceRoot) {
    $runtime = Get-PiRuntimeDir $WorkspaceRoot
    return (Join-Path $runtime.FullName 'node_modules\.bin')
}

function Get-PiRuntimeEntry([string]$WorkspaceRoot) {
    $runtime = Get-PiRuntimeDir $WorkspaceRoot
    return (Resolve-Path -LiteralPath (Join-Path $runtime.FullName 'node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js')).ProviderPath
}
