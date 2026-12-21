$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
. (Join-Path $PSScriptRoot 'main-pane-launch.ps1')
$requestPath = Join-Path $root '.runtime/main-pane-start.json'
$request = Get-Content -LiteralPath $requestPath -Raw | ConvertFrom-Json
if ($request.schemaVersion -ne 1 -or $request.session -ne 'default' -or $env:HERDR_ENV -ne '1' -or $env:HERDR_PANE_ID -ne $request.paneId -or
    $env:HERDR_TAB_ID -ne $request.tabId -or $env:HERDR_WORKSPACE_ID -ne $request.workspaceId) {
  throw 'Startup request does not match this live Herdr pane.'
}
# 先落盘真实 host 身份，再消费请求。进程未结束时 running 回执不能解除启动保护。
$self = Get-Process -Id $PID -ErrorAction Stop
$receipt = @{schemaVersion=1;root=$root;session='default';launchId=$request.launchId;
  paneId=$request.paneId;tabId=$request.tabId;workspaceId=$request.workspaceId;state='running';
  host=@{pid=$PID;creationTime=$self.StartTime.ToUniversalTime().ToString('o')};startedAt=[DateTime]::UtcNow.ToString('o')}
Save-MainPaneLaunchReceipt $root $receipt
$env:WORK_PI_MAIN_SESSION = $request.session
Remove-Item -LiteralPath $requestPath
Set-Location -LiteralPath $root
$piArguments = @($request.arguments)
$exitCode = 1
try {
  & (Join-Path $root 'run-pi-main.ps1') @piArguments
  $exitCode = if ($null -eq $LASTEXITCODE) { 0 } else { [int]$LASTEXITCODE }
} finally {
  $receipt.state = 'finished'
  $receipt.exitCode = $exitCode
  $receipt.finishedAt = [DateTime]::UtcNow.ToString('o')
  Save-MainPaneLaunchReceipt $root $receipt
}
exit $exitCode
