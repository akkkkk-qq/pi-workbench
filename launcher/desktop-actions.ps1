# 桌面入口只包装已有启动与身份核验，不建立第二套运行状态。
function Get-DesktopView($Instance, $Health) {
  if ($Instance.status -eq 'unknown') { return @{ title='需要检查'; detail='无法确认助手进程身份。请查看问题，暂不重复启动。'; canStart=$false; canStop=$false } }
  if ($Instance.status -ne 'running') { return @{ title='助手未运行'; detail='点击启动即可，之后主要在 Telegram 使用。'; canStart=$true; canStop=$false } }
  # 扩展报告失败时不得显示就绪，也不误导为仍在等待连接，直接提示用户查看问题。
  $failed = $Health -and ($Health.status -eq 'failed' -or $Health.extension -eq 'failed' -or $Health.lifecycle -eq 'failed')
  if ($failed) {
    return @{ title='需要检查'; detail='工作台扩展状态异常。请点击查看问题，或停止助手后重新启动。'; canStart=$false; canStop=$true }
  }
  # Get-WorkbenchReadiness 在扩展与会话均就绪时返回 status='extension_ready' 与 sessionReady=$true；
  # 必须同时满足扩展会话就绪且 Telegram 持有连接权限，才显示“助手已运行”（仍不据此断言实际收发成功）。
  $extensionReady = $Health -and $Health.status -eq 'extension_ready' -and ($Health.sessionReady -is [bool] -and $Health.sessionReady)
  $telegramHeld = $Health -and $Health.telegram -and $Health.telegram.ownership -eq 'held'
  if ($extensionReady -and $telegramHeld) {
    return @{ title='助手已运行'; detail='Telegram 桥接已持有连接权限。请在手机发一条消息确认可收发。'; canStart=$false; canStop=$true }
  }
  return @{ title='助手运行中，连接待确认'; detail='正在等待扩展或 Telegram 就绪。持续不恢复时，点击查看问题。'; canStart=$false; canStop=$true }
}

function Stop-DesktopMain([string]$ExpectedInstanceId) {
  # 只停止用户确认的同一主实例；不停止 Herdr，也不根据 PID 猜测归属。
  $instance = Get-WorkbenchInstance
  if ($instance.status -ne 'running' -or -not $ExpectedInstanceId -or $instance.record.instanceId -ne $ExpectedInstanceId) {
    throw '主实例已变化或身份未知，未停止任何进程。请刷新状态后重试。'
  }
  $stopPath = Join-Path $WorkbenchRoot '.runtime/workbench-stop.json'
  @{schemaVersion=1; instanceId=$instance.record.instanceId; supervisorPid=$instance.process.Id; reason='explicit_agent_stop'; requestedAt=[DateTime]::UtcNow.ToString('o')} |
    ConvertTo-Json | Set-Content -LiteralPath $stopPath -Encoding UTF8
  $confirmed = Get-WorkbenchInstance
  if ($confirmed.status -ne 'running' -or $confirmed.record.instanceId -ne $ExpectedInstanceId -or $confirmed.process.Id -ne $instance.process.Id) {
    throw '停止前身份核验失败，未终止进程。'
  }
  & taskkill.exe /PID $confirmed.process.Id /T /F | Out-Null
  if ($LASTEXITCODE -ne 0 -or -not $confirmed.process.WaitForExit(5000)) { throw '停止尚未确认，请查看问题；不要据此重跑任务。' }
  return '主助手已停止，Herdr 保留。独立执行任务可能仍在运行，任务结果须按原回执核对。'
}
