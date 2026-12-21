param([string]$Root = (Split-Path -Parent $PSScriptRoot), [switch]$NoAutoStart, [string]$PreviewPath)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
. (Join-Path $PSScriptRoot 'desktop-actions.ps1')
$Root = [IO.Path]::GetFullPath($Root)
if (-not (Test-Path -LiteralPath (Join-Path $Root 'launcher/common.ps1'))) { throw '找不到工作台启动入口。' }
[Windows.Forms.Application]::EnableVisualStyles()
$form = New-Object Windows.Forms.Form
$form.Text = 'AI 工作台'
$form.ClientSize = New-Object Drawing.Size(620,440)
$form.StartPosition = 'CenterScreen'
$form.Font = New-Object Drawing.Font('Microsoft YaHei UI',10)
$form.FormBorderStyle = 'FixedSingle'
$form.MaximizeBox = $false
function New-DesktopLabel($Text, $X, $Y, $Width, $Height) {
  $label = New-Object Windows.Forms.Label
  $label.Text=$Text; $label.SetBounds($X,$Y,$Width,$Height); $form.Controls.Add($label)
  return $label
}
$title = New-DesktopLabel '正在检查助手…' 24 22 570 40
$title.Font = New-Object Drawing.Font('Microsoft YaHei UI',18,[Drawing.FontStyle]::Bold)
$detail = New-DesktopLabel '启动后，直接在 Telegram 与助手对话。' 24 76 570 60
$rootLabel = New-DesktopLabel "运行目录：$Root" 24 143 570 44
$rootLabel.ForeColor = [Drawing.Color]::DimGray
function New-DesktopButton($Text,$X,$Width) {
  $button = New-Object Windows.Forms.Button
  $button.Text=$Text; $button.SetBounds($X,200,$Width,40); $form.Controls.Add($button)
  return $button
}
$start = New-DesktopButton '启动助手' 24 120
$open = New-DesktopButton '打开电脑工作台' 154 160
$diagnose = New-DesktopButton '查看问题' 324 120
$stop = New-DesktopButton '停止助手…' 454 140
$output = New-Object Windows.Forms.TextBox
$output.SetBounds(24,255,570,110); $output.Multiline=$true; $output.ReadOnly=$true; $output.ScrollBars='Vertical'
$form.Controls.Add($output)
$footer = New-DesktopLabel '关闭此窗口不会停止助手。完全退出请点击「停止助手」。' 24 386 570 40
$script:pending=$null; $script:snapshot=$null; $script:autoAttempted=$NoAutoStart.IsPresent
$script:confirmingStop=$false
$script:lastPoll=[DateTime]::MinValue
$actionFile=Join-Path $PSScriptRoot 'desktop-actions.ps1'
function Start-DesktopOperation([string]$Action, [string]$ExpectedInstanceId = '') {
  if ($script:pending) { return }
  # 后台 Job 承担进程查询、网络检查与启动等待，窗口线程只更新展示。
  $script:pending = Start-Job -ArgumentList $Root,$actionFile,$Action,$ExpectedInstanceId -ScriptBlock {
    param($TargetRoot,$Actions,$Operation,$Expected)
    $ErrorActionPreference='Stop'
    try {
      . (Join-Path $TargetRoot 'launcher/common.ps1')
      . (Join-Path $TargetRoot 'launcher/health.ps1')
      . $Actions
      $message=''
      switch ($Operation) {
        'start' {
          Initialize-WorkbenchEnvironment
          . (Join-Path $TargetRoot 'launcher/main-pane.ps1')
          $message = (Enter-WorkbenchMainPane -NoAttach *>&1 | Out-String)
        }
        'stop' { $message=Stop-DesktopMain $Expected }
        'doctor' { $message=(Get-WorkbenchHealth).checks | ForEach-Object { "$($_.status) $($_.id): $($_.detail)" }; $message=$message -join "`r`n" }
      }
      $instance=Get-WorkbenchInstance
      $health=Get-WorkbenchReadiness $instance
      @{ok=$true; instance=$instance; view=(Get-DesktopView $instance $health); message=$message; action=$Operation}
    } catch { @{ok=$false; message=$_.Exception.Message; action=$Operation} }
  }
  $start.Enabled=$false; $stop.Enabled=$false; $diagnose.Enabled=$false
  if ($Action -in @('start','stop')) { $open.Enabled=$false }
  if ($Action -ne 'status') { $detail.Text = @{start='正在启动，请稍候…'; stop='正在停止主助手…'; doctor='正在检查环境和 Telegram 网络…'}[$Action] }
}
$start.Add_Click({ Start-DesktopOperation 'start' })
$diagnose.Add_Click({ Start-DesktopOperation 'doctor' })
$open.Add_Click({
  # 只有用户主动打开现场时显示终端；后台启动始终不附着客户端。
  $entry=Join-Path $Root 'launcher/command-pi.ps1'
  $arguments='-NoLogo -NoProfile -ExecutionPolicy Bypass -File "' + $entry + '"'
  Start-Process powershell.exe -ArgumentList $arguments -WorkingDirectory $Root -WindowStyle Normal
})
function Show-DesktopStopConfirmation {
  return [Windows.Forms.MessageBox]::Show($form,'这会中断主助手当前对话。独立任务可能继续运行，Herdr 不会关闭。确定停止？','停止助手','YesNo','Warning')
}
$stop.Add_Click({
  if ($script:pending -or $script:confirmingStop) { return }
  $expected = [string]$script:snapshot.instance.record.instanceId
  if (-not $expected) { return }
  # 模态确认框仍会处理定时器事件；等确认或取消后再轮询，不让轮询抢占停止请求。
  $script:confirmingStop=$true
  try {
    if ((Show-DesktopStopConfirmation) -eq 'Yes') { Start-DesktopOperation 'stop' $expected }
  } finally { $script:confirmingStop=$false }
})
$timer=New-Object Windows.Forms.Timer
$timer.Interval=500
$timer.Add_Tick({
  if ($script:pending -and $script:pending.State -in @('Completed','Failed','Stopped')) {
    $result = @(Receive-Job $script:pending -ErrorAction SilentlyContinue) | Select-Object -Last 1
    Remove-Job $script:pending -Force; $script:pending=$null
    $script:lastPoll=[DateTime]::UtcNow
    if ($result -and $result.ok) {
      $script:snapshot=$result; $title.Text=$result.view.title; $detail.Text=$result.view.detail
      $start.Enabled=$result.view.canStart; $stop.Enabled=$result.view.canStop
      if ($result.message) { $output.Text=$result.message }
      if (-not $script:autoAttempted) {
        $script:autoAttempted=$true
        if ($result.view.canStart) { Start-DesktopOperation 'start' }
      }
    } else {
      $title.Text='需要检查'; $detail.Text='操作未确认完成。请查看下方信息，不会自动重复启动。'
      $output.Text=if ($result) { $result.message } else { '后台检查未返回结果。' }
      $start.Enabled=$false; $stop.Enabled=$false; $script:autoAttempted=$true
    }
    $diagnose.Enabled=($null -eq $script:pending)
    $open.Enabled=($null -eq $script:pending)
  }
  if (-not $script:pending -and -not $script:confirmingStop -and ([DateTime]::UtcNow-$script:lastPoll).TotalSeconds -ge 5) { Start-DesktopOperation 'status' }
})
$form.Add_FormClosing({
  # 不取消正在执行的启动/停止操作，避免把已产生副作用的操作留在未知中。
  if ($script:pending -and $script:pending.State -eq 'Running') {
    $_.Cancel=$true
    $detail.Text='正在完成检查或操作，请稍候再关闭。关闭窗口不会停止助手。'
  }
})
if ($PreviewPath) {
  $title.Text='助手已运行'; $detail.Text='Telegram 桥接已持有连接权限。请在手机发一条消息确认可收发。'
  $output.Text='这里只显示环境检查和操作结果，不显示密钥。'
  $form.Show(); $form.Refresh()
  $bitmap=New-Object Drawing.Bitmap($form.Width,$form.Height)
  $form.DrawToBitmap($bitmap,(New-Object Drawing.Rectangle(0,0,$form.Width,$form.Height)))
  $bitmap.Save($PreviewPath); $bitmap.Dispose(); $form.Dispose(); exit
}
try { $timer.Start(); [Windows.Forms.Application]::Run($form) }
finally { $timer.Stop(); $timer.Dispose(); if ($script:pending) { Remove-Job $script:pending -Force }; $form.Dispose() }
