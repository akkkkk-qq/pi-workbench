$ErrorActionPreference = 'Stop'
$Root = $PSScriptRoot
$DashboardDir = Join-Path $Root 'agentops-dashboard'
$TrajectoryDir = Join-Path $Root 'trajectory-panel'
$DaemonDir = Join-Path $TrajectoryDir 'daemon'
$SessionDir = Join-Path $Root '.pi-agent-joye\sessions\--D--Game-work-pi--'
$OutDir = Join-Path $env:TEMP 'trajectory-panel-out'

function Test-LocalPort([int]$Port) {
  $client = New-Object System.Net.Sockets.TcpClient
  try {
    $iar = $client.BeginConnect('127.0.0.1', $Port, $null, $null)
    if ($iar.AsyncWaitHandle.WaitOne(250, $false) -and $client.Connected) { return $true }
    return $false
  } catch {
    return $false
  } finally {
    $client.Close()
  }
}

if ((Test-Path $DaemonDir) -and (Test-Path $SessionDir) -and -not (Test-LocalPort 8787)) {
  Start-Process node.exe -ArgumentList @('server.js', '--dir', $SessionDir, '--host', '::', '--port', '8787', '--no-sync-db', '--out-dir', $OutDir) -WorkingDirectory $DaemonDir -WindowStyle Hidden | Out-Null
}

if ((Test-Path $TrajectoryDir) -and -not (Test-LocalPort 5173)) {
  $cmd5173 = '$env:VITE_LIVE_DATA="1"; npm.cmd run dev -- --host :: --port 5173 --strictPort'
  Start-Process powershell.exe -ArgumentList @('-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', $cmd5173) -WorkingDirectory $TrajectoryDir -WindowStyle Hidden | Out-Null
}

if (-not (Test-LocalPort 5174)) {
  $cmd5174 = '$env:WORK_PI_ROOT="' + $Root + '"; npm.cmd run dev'
  Start-Process powershell.exe -ArgumentList @('-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', $cmd5174) -WorkingDirectory $DashboardDir -WindowStyle Minimized | Out-Null
  for ($i = 0; $i -lt 25; $i++) {
    if (Test-LocalPort 5174) { break }
    Start-Sleep -Milliseconds 300
  }
}

Start-Process 'http://127.0.0.1:5174/'
Write-Host 'AgentOps 大盘已启动：http://127.0.0.1:5174/ （单条轨迹回放：http://127.0.0.1:5173/）'
