param([string]$Root = (Split-Path -Parent $PSScriptRoot), [string]$ShortcutDirectory = [Environment]::GetFolderPath('Desktop'))
$ErrorActionPreference='Stop'
$Root=[IO.Path]::GetFullPath($Root)
if (-not (Test-Path -LiteralPath (Join-Path $Root 'launcher/common.ps1'))) { throw '目标目录没有工作台启动入口。' }
$shell=New-Object -ComObject WScript.Shell
$path=Join-Path $ShortcutDirectory 'AI 工作台.lnk'
if (Test-Path -LiteralPath $path) { throw '快捷方式已存在，未覆盖。' }
$shortcut=$shell.CreateShortcut($path)
$shortcut.TargetPath=Join-Path $env:SystemRoot 'System32/WindowsPowerShell/v1.0/powershell.exe'
$shortcut.Arguments='-NoLogo -NoProfile -STA -WindowStyle Hidden -ExecutionPolicy Bypass -File "' + (Join-Path $PSScriptRoot 'desktop.ps1') + '" -Root "' + $Root + '"'
$shortcut.WorkingDirectory=$Root
$shortcut.Description='启动 AI 助手，在 Telegram 使用；关闭管理窗口不停止后台助手。'
$shortcut.Save()
Write-Output $path
