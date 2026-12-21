param()
$ErrorActionPreference = 'Stop'
$workflowRoot = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
# 安装前检查 Pi 是否退出，避免运行中的进程混用补丁前后的代码；不自动杀进程。
$activePi = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object {
  $_.CommandLine -match 'pi-coding-agent[\\/].*(?:cli|index)\.(?:js|mjs)'
})
if ($activePi.Count -gt 0) {
  throw "Pi sessions are still running (PID: $($activePi.ProcessId -join ', ')). Exit them while idle, then run this script again. No process was stopped or file patched."
}
Push-Location $workflowRoot
try {
  # 安装器按已知文件哈希识别基线并备份，拒绝无法识别的运行时版本。
  & node 'patches/pi-runtime-control/install.mjs'
  if ($LASTEXITCODE -ne 0) { throw 'Runtime patch installation failed; inspect the installer output.' }
  # 文件校验与隔离握手分别验证“补丁完整”与“控制协议接通”。
  # 通过这些检查仍不证明真实模型任务已验收或 Telegram 已送达。
  & node 'patches/pi-runtime-control/install.mjs' --verify
  if ($LASTEXITCODE -ne 0) { throw 'Installed file hash verification failed.' }
  & node 'patches/pi-runtime-control/verify-installed.mjs'
  if ($LASTEXITCODE -ne 0) { throw 'The isolated four-layer handshake check failed.' }
  Write-Output 'Workflow runtime prepared. Start the main Pi through run-pi.ps1, then verify its live Relay readiness.'
} finally { Pop-Location }
