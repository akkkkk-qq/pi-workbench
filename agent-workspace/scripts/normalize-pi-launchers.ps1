param([switch]$WorkbenchCommands)
$ErrorActionPreference = 'Stop'
$workspaceRoot = Split-Path (Split-Path $PSScriptRoot -Parent) -Parent

# Single-runtime policy: resolve Pi from runtimes/ instead of hardcoding a path,
# so this cannot silently point at a retired installation.
. (Join-Path $workspaceRoot 'resolve-pi-runtime.ps1')
$runtimeDir = Get-PiRuntimeDir $workspaceRoot
$binDir = Join-Path $runtimeDir.FullName 'node_modules/.bin'
$entry = Get-PiRuntimeEntry $workspaceRoot
$backupDir = Join-Path $workspaceRoot '.runtime/pi-launcher-backup'
New-Item -ItemType Directory -Force -Path $backupDir | Out-Null

foreach ($name in @('pi.ps1', 'pi.cmd')) {
    $path = Join-Path $binDir $name
    if (-not (Test-Path -LiteralPath $path)) { throw "Missing Pi launcher: $path" }
    $content = [IO.File]::ReadAllText($path)
    $backup = Join-Path $backupDir $name
    if (-not (Test-Path -LiteralPath $backup)) { Copy-Item -LiteralPath $path -Destination $backup }
    $commandEntry = Join-Path $workspaceRoot 'launcher/command-pi.ps1'
    if ($WorkbenchCommands -or $content.Contains('Workbench command shim')) {
        if (-not (Test-Path -LiteralPath $commandEntry)) { throw 'Workbench command entry missing.' }
        if ($commandEntry.Contains('%') -or $commandEntry.Contains('"')) { throw 'Unsupported command path' }
        if ($name -eq 'pi.ps1') {
            $escaped = $commandEntry.Replace("'", "''")
            $content = "# Workbench command shim`r`nparam([switch]`$Interactive)`r`nif (`$Interactive) { & powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File '$escaped' -Interactive @args }`r`nelse { & powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File '$escaped' @args }`r`n`$global:LASTEXITCODE = `$LASTEXITCODE`r`n"
        } else {
            $content = "@echo off`r`nrem Workbench command shim`r`npowershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File `"$commandEntry`" %*`r`nexit /b %errorlevel%`r`n"
        }
        [IO.File]::WriteAllText($path, $content, [Text.UTF8Encoding]::new($false))
        Write-Output "Verified workbench command entry: $name"
        continue
    }
    if ($name -eq 'pi.ps1') {
        $old = '"$basedir/../@earendil-works/pi-coding-agent/dist/bundle/cli.js"'
        $replacement = "'" + $entry.Replace("'", "''") + "'"
    } else {
        $old = '"%dp0%\..\@earendil-works\pi-coding-agent\dist\bundle\cli.js"'
        if ($entry.Contains('%') -or $entry.Contains('"')) { throw 'Unsupported batch entry path' }
        $replacement = '"' + $entry + '"'
    }
    if ($content.Contains($old)) {
        [IO.File]::WriteAllText($path, $content.Replace($old, $replacement), [Text.UTF8Encoding]::new($false))
    } elseif (-not $content.Contains($replacement)) {
        throw "Unrecognized npm launcher: $path"
    }
    Write-Output "Verified canonical Pi entry: $name"
}
Write-Output "Pi runtime: $($runtimeDir.Name)"
