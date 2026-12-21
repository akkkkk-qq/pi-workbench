param()
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'common.ps1')
$sandbox = Join-Path ([IO.Path]::GetTempPath()) ('workbench-ego-' + [guid]::NewGuid())
$originalPath = $env:Path
$powerShellExecutable = (Get-Command powershell.exe -CommandType Application).Source
function Assert($condition, [string]$message) { if (-not $condition) { throw $message } }
try {
  $profileDirectory = Join-Path $sandbox 'profile with spaces'
  $fallback = Join-Path $profileDirectory '.local/share/ego/active_version_dir'
  $preferred = Join-Path $sandbox 'preferred'
  New-Item -ItemType Directory -Path $fallback, $preferred -Force | Out-Null
  $env:Path = $preferred
  Initialize-WorkbenchEgoBrowserPath $profileDirectory
  Assert ($env:Path -eq $preferred) 'Missing ego installation changed PATH.'

  Copy-Item -LiteralPath (Join-Path $env:SystemRoot 'System32/where.exe') -Destination (Join-Path $fallback 'ego-browser.exe')
  Initialize-WorkbenchEgoBrowserPath $profileDirectory
  Assert ($env:Path -eq "$preferred;$fallback") 'Stable fallback was not appended after existing PATH.'
  Assert ((Get-Command ego-browser -CommandType Application).Source -eq (Join-Path $fallback 'ego-browser.exe')) 'Fallback executable was not found.'
  $childSource = & $powerShellExecutable -NoProfile -Command '(Get-Command ego-browser -CommandType Application).Source'
  Assert ($LASTEXITCODE -eq 0 -and $childSource.Trim() -eq (Join-Path $fallback 'ego-browser.exe')) 'Child process did not inherit the fallback PATH.'
  $initializedPath = $env:Path
  Initialize-WorkbenchEgoBrowserPath $profileDirectory
  Assert ($env:Path -eq $initializedPath) 'Repeated initialization duplicated PATH.'

  Copy-Item -LiteralPath (Join-Path $env:SystemRoot 'System32/where.exe') -Destination (Join-Path $preferred 'ego-browser.exe')
  $env:Path = $preferred
  Initialize-WorkbenchEgoBrowserPath $profileDirectory
  Assert ($env:Path -eq $preferred) 'Existing command was overridden.'
  Assert ((Get-Command ego-browser -CommandType Application).Source -eq (Join-Path $preferred 'ego-browser.exe')) 'Existing executable lost priority.'

  $env:Path = ''
  Initialize-WorkbenchEgoBrowserPath $profileDirectory
  Assert ($env:Path -eq $fallback) 'Empty PATH did not receive the stable fallback.'
  $env:Path = $preferred
  Initialize-WorkbenchEgoBrowserPath (Join-Path $sandbox 'absent-profile')
  Assert ($env:Path -eq $preferred) 'Absent profile changed PATH.'
  Write-Output 'ego browser PATH checks passed (missing installation, fallback, child inheritance, repeat, priority, empty PATH, absent profile).'
} finally {
  $env:Path = $originalPath
  $resolvedSandbox = [IO.Path]::GetFullPath($sandbox)
  $temporaryRoot = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\') + '\'
  if ($resolvedSandbox.StartsWith($temporaryRoot, [StringComparison]::OrdinalIgnoreCase) -and
      (Split-Path -Leaf $resolvedSandbox) -like 'workbench-ego-*' -and (Test-Path -LiteralPath $resolvedSandbox)) {
    Remove-Item -LiteralPath $resolvedSandbox -Recurse -Force
  }
}
