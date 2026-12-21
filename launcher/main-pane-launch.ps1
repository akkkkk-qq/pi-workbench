# 每次启动单独记录 host 生命周期；迟到结果不能替换其他启动的证据。
function Convert-MainPaneUtcDate($Value) {
  # PowerShell 7 的 JSON 日期可直接变成 DateTime，不能先转成本地格式字符串再解析。
  if ($Value -is [DateTime]) { return $Value.ToUniversalTime() }
  if ($Value -is [DateTimeOffset]) { return $Value.UtcDateTime }
  return [DateTimeOffset]::Parse($Value, [Globalization.CultureInfo]::InvariantCulture).UtcDateTime
}

function Get-MainPaneLaunchPath([string]$Root, [string]$LaunchId) {
  if ($LaunchId -notmatch '^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$') { throw 'Invalid main-pane launch ID.' }
  return (Join-Path $Root ".runtime/main-pane-launches/$LaunchId.json")
}

function Save-MainPaneLaunchReceipt([string]$Root, $Receipt) {
  $path = Get-MainPaneLaunchPath $Root $Receipt.launchId
  New-Item -ItemType Directory -Path (Split-Path -Parent $path) -Force | Out-Null
  $temp = "$path.$PID.tmp"
  $Receipt | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $temp -Encoding UTF8
  Move-Item -LiteralPath $temp -Destination $path -Force
}
