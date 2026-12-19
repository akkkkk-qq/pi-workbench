param(
  [string]$ConfigPath = (Join-Path (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path '.pi-agent-joye/telegram.json')
)

$ErrorActionPreference = 'Stop'
$configFile = (Resolve-Path -LiteralPath $ConfigPath).Path
$config = Get-Content -LiteralPath $configFile -Raw | ConvertFrom-Json
$profile = $config.profiles.default
$oldToken = [string]$profile.botToken
$clipboardText = Get-Clipboard -Raw
$candidates = @([regex]::Matches($clipboardText, '[0-9]{8,12}:[A-Za-z0-9_-]{30,}') |
  ForEach-Object { $_.Value } | Where-Object { $_ -ne $oldToken } | Select-Object -Unique)
if ($candidates.Count -ne 1) {
  throw '剪贴板中必须恰好包含一个不同于旧值的 Telegram bot token；配置未修改。'
}
$newToken = $candidates[0]
$clipboardText = $null

if ($newToken -notmatch '^([0-9]{8,12}):[A-Za-z0-9_-]{30,}$') {
  throw '剪贴板内容不是 Telegram bot token；配置未修改。'
}
if ($newToken -eq $oldToken) { throw '剪贴板仍是旧 token；配置未修改。' }
if ([long]$Matches[1] -ne [long]$profile.botId) {
  throw '新 token 不属于当前 bot；配置未修改。'
}

$http = [System.Net.Http.HttpClient]::new()
$http.Timeout = [TimeSpan]::FromSeconds(15)
function Get-BotIdentity([string]$Token) {
  try {
    $url = 'https://api.telegram.org/bot' + $Token + '/getMe'
    $response = $http.GetAsync($url).GetAwaiter().GetResult()
    if (-not $response.IsSuccessStatusCode) {
      return @{ ok = $false; status = [int]$response.StatusCode }
    }
    $body = $response.Content.ReadAsStringAsync().GetAwaiter().GetResult() | ConvertFrom-Json
    return @{ ok = [bool]$body.ok; status = [int]$response.StatusCode;
      botId = [long]$body.result.id; username = [string]$body.result.username }
  } catch {
    throw 'Telegram 身份检查失败；配置未修改。'
  }
}

try {
  $newIdentity = Get-BotIdentity $newToken
  if (-not $newIdentity.ok -or $newIdentity.botId -ne [long]$profile.botId -or
      $newIdentity.username -ne [string]$profile.botUsername) {
    throw '新 token 的 Telegram 身份与本地 bot 不符；配置未修改。'
  }
  $oldIdentity = Get-BotIdentity $oldToken
  if ($oldIdentity.ok) {
    throw '旧 token 仍然有效；先在 BotFather 撤销旧 token，配置未修改。'
  }
  if ($oldIdentity.status -ne 401) {
    throw '无法确认旧 token 已撤销；配置未修改。'
  }

  $profile.botToken = $newToken
  $json = $config | ConvertTo-Json -Depth 20
  $temporary = Join-Path (Split-Path -Parent $configFile) ('.telegram-token-' + [guid]::NewGuid().ToString('N') + '.tmp')
  try {
    $utf8 = [System.Text.UTF8Encoding]::new($false)
    [System.IO.File]::WriteAllText($temporary, $json + "`n", $utf8)
    Set-Acl -LiteralPath $temporary -AclObject (Get-Acl -LiteralPath $configFile)
    Move-Item -LiteralPath $temporary -Destination $configFile -Force
  } finally {
    if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary -Force }
  }
  $saved = Get-Content -LiteralPath $configFile -Raw | ConvertFrom-Json
  if ($saved.profiles.default.botToken -ne $newToken) { throw '写入后配置核对失败。' }
  [pscustomobject]@{ rotated = $true; botId = [long]$profile.botId;
    username = [string]$profile.botUsername; oldTokenRevoked = $true;
    newTokenValid = $true; configPath = $configFile } | ConvertTo-Json -Compress
} finally {
  $http.Dispose()
  $newToken = $null
  $oldToken = $null
}
