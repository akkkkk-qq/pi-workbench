# 在独立工作区验证 Windows → Joye 脚本；模拟 rclone，不读取真实凭据或出网。
$ErrorActionPreference = 'Stop'
$repo = Split-Path (Split-Path $PSScriptRoot -Parent) -Parent
$fixture = Join-Path ([IO.Path]::GetTempPath()) ('joye publish ' + [guid]::NewGuid())
$saved = @{}
$names = @('PATH','R2_ACCOUNT_ID','R2_ACCESS_KEY_ID','R2_SECRET_ACCESS_KEY','R2_BUCKET','R2_PUBLIC_BASE','PUBLISH_TEST_LOG','PUBLISH_TEST_FAIL')
try {
  foreach ($name in $names) { $saved[$name] = [Environment]::GetEnvironmentVariable($name, 'Process') }
  New-Item -ItemType Directory -Path $fixture | Out-Null
  Copy-Item (Join-Path $repo 'bin') $fixture -Recurse
  New-Item -ItemType Directory -Path (Join-Path $fixture 'vendor') | Out-Null
  Copy-Item (Join-Path $repo 'vendor/joye-publish-artifact') (Join-Path $fixture 'vendor') -Recurse
  $fakeBin = Join-Path $fixture 'fake-bin'
  New-Item -ItemType Directory -Path $fakeBin | Out-Null
  $stub = "#!/usr/bin/env bash`nprintf '%s\n' `"`$@`" > `"`$PUBLISH_TEST_LOG`"`nexit `${PUBLISH_TEST_FAIL:-0}`n"
  [IO.File]::WriteAllText((Join-Path $fakeBin 'rclone'), $stub, (New-Object Text.UTF8Encoding($false)))
  $env:PATH = "$fakeBin;$env:PATH"
  $env:PUBLISH_TEST_LOG = (Join-Path $fixture 'upload-args.txt') -replace '\\','/'
  foreach ($name in @('R2_ACCOUNT_ID','R2_ACCESS_KEY_ID','R2_SECRET_ACCESS_KEY')) { [Environment]::SetEnvironmentVariable($name, 'test-only', 'Process') }
  $env:R2_BUCKET = 'test-bucket'
  $env:R2_PUBLIC_BASE = 'https://example.test'
  $env:PUBLISH_TEST_FAIL = '0'
  $source = Join-Path $fixture '中文 report.md'
  [IO.File]::WriteAllText($source, "# 中文报告`n`n| A | B |`n|---|---|`n| 1 | 2 |", (New-Object Text.UTF8Encoding($false)))
  $link = @(& (Join-Path $fixture 'bin/report.ps1') -Path $source -Title '测试标题' -RemoteKey 'reports/test.html')
  if ($link.Count -ne 1 -or $link[0] -ne 'https://example.test/reports/test.html') { throw '返回值不是单一链接' }
  $archive = Join-Path $fixture ('artifacts/' + (Get-Date -Format 'yyyy-MM-dd') + '/中文 report.html')
  if (-not (Test-Path -LiteralPath $archive)) { throw '没有本地留档' }
  $html = [IO.File]::ReadAllText($archive)
  if (-not $html.Contains('<title>测试标题</title>') -or -not $html.Contains('class="table-wrap"')) { throw '原版转换器标题或表格异常' }
  $uploadArgs = [IO.File]::ReadAllLines($env:PUBLISH_TEST_LOG)
  if ($uploadArgs[0] -ne 'copyto' -or $uploadArgs[2] -ne 'r2:test-bucket/reports/test.html') { throw '上传参数错误' }
  if ($env:R2_ACCOUNT_ID -ne 'test-only') { throw '没有恢复调用者环境' }
  $env:PUBLISH_TEST_FAIL = '9'
  $failed = $false
  $output = @()
  try { $output = @(& (Join-Path $fixture 'bin/publish.ps1') -Path $archive) } catch { $failed = $true }
  if (-not $failed -or $output.Count -ne 0) { throw '上传失败仍返回链接' }
  Write-Output 'PASS：中文和空格路径、上游转换、R2 参数、单一链接、本地留档、环境恢复、上传失败。'
}
finally {
  foreach ($name in $saved.Keys) { [Environment]::SetEnvironmentVariable($name, $saved[$name], 'Process') }
  # fixture 是本测试创建的绝对临时目录，不操作真实产物目录。
  if (Test-Path -LiteralPath $fixture) {
    $resolved = [IO.Path]::GetFullPath($fixture)
    $tempRoot = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\') + '\'
    if (-not $resolved.StartsWith($tempRoot, [StringComparison]::OrdinalIgnoreCase)) { throw '测试清理目录超出临时目录' }
    Remove-Item -LiteralPath $resolved -Recurse -Force
  }
}
