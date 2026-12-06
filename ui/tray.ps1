# AI 调度器的托盘图标：由调度器启动；调度器退出（或连不上）时自动消失。
# 参数通过环境变量传入：DISPATCHER_PORT / TOKEN / ICON / NODE / CLI / PID
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$base = "http://127.0.0.1:$($env:DISPATCHER_PORT)"
$headers = @{ 'x-dispatcher-token' = $env:DISPATCHER_TOKEN }

# 复用 cli.ts app：调度器已在运行时它只负责打开面板窗口。
# $reopen：托盘菜单“打开面板”用——不管窗口开没开，都用一次性网址再开一个（旧窗口登录失效时也能重新登录）；
# 双击图标、点通知只把已经开着的窗口放到最前（第 5 步，第 4 步修正结果第四节第 5 条）
function Open-Panel([bool]$reopen = $false) {
	$args2 = @('--disable-warning=ExperimentalWarning', "`"$($env:DISPATCHER_CLI)`"", 'app')
	if ($reopen) { $args2 += '--reopen' }
	Start-Process -FilePath $env:DISPATCHER_NODE -ArgumentList $args2 -WindowStyle Hidden
}

# 让所有面板窗口重新登录：清空登录记录（cli.ts panel logout-all），然后用一次性网址重新开一个窗口
function Reset-PanelLogins {
	$answer = [System.Windows.Forms.MessageBox]::Show(
		'要让所有已经开着的面板窗口重新登录吗？（怀疑别的程序拿到了面板登录时用）之后会重新打开一个面板窗口。',
		'AI 调度器', 'YesNo', 'Question')
	if ($answer -ne 'Yes') { return }
	try {
		$p = Start-Process -FilePath $env:DISPATCHER_NODE -ArgumentList @('--disable-warning=ExperimentalWarning', "`"$($env:DISPATCHER_CLI)`"", 'panel', 'logout-all') -WindowStyle Hidden -Wait -PassThru
		if ($p.ExitCode -eq 0) { Show-Note '面板登录已清空' '已经开着的面板窗口要重新登录，正在重新打开一个' $false; Open-Panel $true }
		else { Show-Note '没清掉面板登录' "退出码 $($p.ExitCode)" $true }
	} catch { Show-Note '没清掉面板登录' "$_" $true }
}

function Close-Tray {
	$timer.Stop()
	$icon.Visible = $false
	$icon.Dispose()
	[System.Windows.Forms.Application]::Exit()
}

$icon = New-Object System.Windows.Forms.NotifyIcon
$icon.Icon = New-Object System.Drawing.Icon($env:DISPATCHER_ICON)
$icon.Text = 'AI 调度器'
$icon.Visible = $true

$menu = New-Object System.Windows.Forms.ContextMenuStrip
$miOpen = $menu.Items.Add('打开面板')
$miOpen.Font = New-Object System.Drawing.Font($miOpen.Font, [System.Drawing.FontStyle]::Bold)
$miStatus = $menu.Items.Add('状态：连接中…')
$miStatus.Enabled = $false
$miTest = $menu.Items.Add('发一条测试通知')
$miLogout = $menu.Items.Add('让所有面板窗口重新登录')
[void]$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))
$miQuit = $menu.Items.Add('彻底退出调度器')
$icon.ContextMenuStrip = $menu

$miOpen.add_Click({ Open-Panel $true })
$miLogout.add_Click({ Reset-PanelLogins })
$miTest.add_Click({ Show-Note '测试通知' '能看到这条，说明通知正常。它会留在通知中心里。' $false })
$icon.add_MouseDoubleClick({ Open-Panel })
$icon.add_BalloonTipClicked({ Open-Panel })
$miQuit.add_Click({
	$answer = [System.Windows.Forms.MessageBox]::Show(
		'确定要彻底退出调度器吗？正在运行的任务会被停止（下次启动时标为“需要你处理”），排队中的任务会保留。',
		'AI 调度器', 'YesNo', 'Question')
	if ($answer -ne 'Yes') { return }
	try {
		Invoke-RestMethod -Method Post -Uri "$base/api/shutdown" -Headers $headers -ContentType 'application/json' -Body '{}' -TimeoutSec 5 | Out-Null
	} catch {}
	Close-Tray
})

# 每 5 秒刷新一次提示文字；任务或 AI 的状态变化时弹通知（哪些要通知在面板“设置 → 通知”里选）
$script:seen = @{}
$script:down = @{}
$script:first = $true
$script:fails = 0
# 工作组通知（/api/state 的 teamNotes）看过的最大编号：只弹比它新的。
# 第一次拉到时：调度器这次启动以后、而且是托盘启动前 2 分钟以内写的照样弹（调度器和托盘一起重启时，重启恢复头几秒产生的
# “工作组完成了”“合主干没成功”以前会被吞掉；第 5 步挑错 正确性 13）；更早的只记不弹
$script:teamMax = 0
# 第 5d 步：审计提醒（/api/state 的 auditNotes）看过的 key（A12#1、A12#2…，同一条记录每次提醒 key 不同）
$script:auditSeen = @{}
$script:trayStart = (Get-Date).ToUniversalTime()

# 通知的写入时间（ISO 字符串；Windows PowerShell 5.1 的 ConvertFrom-Json 不转日期，新版会转）→ UTC 时间；读不出来返回 $null
function Note-Time($v) {
	if (-not $v) { return $null }
	try {
		if ($v -is [DateTime]) { return $v.ToUniversalTime() }
		return [DateTime]::Parse([string]$v, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::RoundtripKind).ToUniversalTime()
	} catch { return $null }
}

# 某家 AI 现在为什么不能接活；能接活返回空字符串
function Agent-Down($a) {
	if (-not $a.enabled) { return '' }
	if ($a.pause) { return "额度用完，约 $(([datetime]$a.pause.until).ToLocalTime().ToString('M/d HH:mm')) 恢复" }
	if ($a.block) { return "额度保护：$($a.block)" }
	if ($a.name -ne 'dsh' -and -not $a.available) { return '不可用（未登录或找不到程序）' }
	if ($a.name -eq 'dsh' -and $a.budget -gt 0 -and ($a.usage.tokensIn + $a.usage.tokensOut) -ge $a.budget) { return '今日预算用完' }
	return ''
}

# 只按“哪一类原因”判断有没有变化：原因文字里的剩余百分比、重置时间每次刷新额度都可能变一点，
# 按文字比较会每 5 分钟弹一次“暂停派发”（11-30 用户反馈）。同一类原因只在第一次进入时提示一次
function Agent-DownKind($a) {
	if (-not $a.enabled) { return '' }
	if ($a.pause) { return 'pause' }
	if ($a.block) { return 'block' }
	if ($a.name -ne 'dsh' -and -not $a.available) { return 'unavailable' }
	if ($a.name -eq 'dsh' -and $a.budget -gt 0 -and ($a.usage.tokensIn + $a.usage.tokensOut) -ge $a.budget) { return 'budget' }
	return ''
}

$AGENT_NAME = @{ dsh = 'DSH'; claude = 'Claude'; codex = 'Codex'; gemini = 'Gemini'; 'agy-claude' = 'Claude（Antigravity）' }

# 新式通知（会留在通知中心）：Windows 按“应用 ID”显示名字和图标，所以在你的用户注册表里登记一个
# “AI 调度器”。只写 HKCU 下这一项，不碰别的；撤销用：node src\cli.ts notify-off
$AUMID = 'AIDispatcher.Tray'
$script:notifier = $null
function Register-Toast {
	try {
		$png = Join-Path $env:DISPATCHER_WORK 'tray-icon.png'
		# 图标换过（ico 比 png 新）就重新生成
		if (-not (Test-Path $png) -or (Get-Item $env:DISPATCHER_ICON).LastWriteTime -gt (Get-Item $png).LastWriteTime) {
			$ico = New-Object System.Drawing.Icon($env:DISPATCHER_ICON, 256, 256)
			$bmp = $ico.ToBitmap()
			$bmp.Save($png, [System.Drawing.Imaging.ImageFormat]::Png)
			$bmp.Dispose(); $ico.Dispose()
		}
		$key = "HKCU:\Software\Classes\AppUserModelId\$AUMID"
		if (-not (Test-Path $key)) { [void](New-Item -Path $key) }
		Set-ItemProperty -Path $key -Name DisplayName -Value 'AI 调度器'
		Set-ItemProperty -Path $key -Name IconUri -Value $png
		[void][Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]
		[void][Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime]
		$script:notifier = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($AUMID)
	} catch {
		$script:notifier = $null
	}
}
if (-not (Test-Path (Join-Path $env:DISPATCHER_WORK 'notify-legacy'))) { Register-Toast }

# 先用新式通知；不支持或出错时退回托盘气泡，保证总能看到
function Show-Note([string]$title, [string]$body, [bool]$warn) {
	if ($script:notifier) {
		try {
			$e = { param($s) [System.Security.SecurityElement]::Escape($s) }
			$xml = New-Object Windows.Data.Xml.Dom.XmlDocument
			$xml.LoadXml("<toast><visual><binding template='ToastGeneric'><text>$(& $e $title)</text><text>$(& $e $body)</text><text placement='attribution'>双击托盘图标打开面板</text></binding></visual></toast>")
			$script:notifier.Show([Windows.UI.Notifications.ToastNotification]::new($xml))
			return
		} catch {}
	}
	if (-not $body) { $body = ' ' }
	$icon.ShowBalloonTip(10000, $title, $body, $(if ($warn) { 'Warning' } else { 'Info' }))
}
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 5000
$timer.add_Tick({
	try {
		$s = Invoke-RestMethod -Uri "$base/api/state" -Headers $headers -TimeoutSec 4
		$script:fails = 0
		$running = @($s.tasks | Where-Object { $_.status -in 'running', 'gating' }).Count
		$queued = @($s.tasks | Where-Object { $_.status -eq 'queued' }).Count
		$waiting = @($s.tasks | Where-Object { $_.status -in 'passed', 'needs_human', 'planned' }).Count
		$summary = "运行 $running · 排队 $queued · 等你处理 $waiting"
		# 托盘提示文字最长 63 个字符
		$tip = "AI 调度器：$summary"
		if ($tip.Length -gt 63) { $tip = $tip.Substring(0, 63) }
		$icon.Text = $tip
		$miStatus.Text = $summary
		$n = $s.notify
		# 这一轮的所有新动态攒在一起，只弹一次，免得一下子刷屏
		$msgs = New-Object System.Collections.ArrayList
		$warn = $false
		foreach ($t in $s.tasks) {
			$key = [string]$t.id
			$prev = $script:seen[$key]
			if (-not $script:first -and $prev -ne $t.status) {
				if ($t.status -eq 'passed' -and $n.passed) {
					$extra = if ($t.reason) { "（$($t.reason)）" } else { '' }
					[void]$msgs.Add("#$($t.id) 待你验收：$($t.title)$extra")
				} elseif ($t.status -eq 'needs_human' -and $t.audit -and $t.audit.hold) {
					# 第 5d 步：停下等放行的不在这里弹（等你放行的由下面的审计提醒弹，等组长放行的不用你管）
				} elseif ($t.status -in 'needs_human', 'failed' -and $n.needsHuman) {
					[void]$msgs.Add("#$($t.id) 需要你处理：$($t.title)`n$($t.reason)"); $warn = $true
				} elseif ($t.status -eq 'planned' -and $n.planned) {
					[void]$msgs.Add("#$($t.id) 拆分方案待你批准：$($t.title)")
				} elseif ($t.status -eq 'merged' -and $t.kind -eq 'plan' -and $n.done) {
					[void]$msgs.Add("大任务 #$($t.id) 全部完成并合并：$($t.title)")
				}
			}
			$script:seen[$key] = $t.status
		}
		foreach ($a in $s.agents) {
			$kind = Agent-DownKind $a
			$prev = $script:down[$a.name]
			if (-not $script:first -and $n.agentDown -and $prev -ne $kind) {
				$nm = $AGENT_NAME[$a.name]
				if ($kind) { [void]$msgs.Add("$nm 暂停派发：$(Agent-Down $a)"); $warn = $true }
				elseif ($prev) { [void]$msgs.Add("$nm 恢复可用") }
			}
			$script:down[$a.name] = $kind
		}
		# 工作组：合主干成功 / 失败、预算到了、组完成、额度不够（各一条大白话；设置 → 通知 → 工作组 可以关）
		foreach ($tn in @($s.teamNotes | Where-Object { $_ })) {
			$tid = [int]$tn.id
			$fresh = -not $script:first
			if ($script:first) {
				$t = Note-Time $tn.at
				$since = $script:trayStart.AddMinutes(-2)
				$boot = Note-Time $s.startedAt
				if ($boot -and $boot -gt $since) { $since = $boot }
				$fresh = ($t -ne $null -and $t -ge $since)
			}
			if ($fresh -and $tid -gt $script:teamMax -and $n.team -ne $false) {
				[void]$msgs.Add("$($tn.title)`n$($tn.body)")
				# 警告样式看调度器给的 warn 字段（不靠标题里的字眼）
				if ($tn.warn -eq $true) { $warn = $true }
			}
			if ($tid -gt $script:teamMax) { $script:teamMax = $tid }
		}
		# 第 5d 步：有命令等你放行（新出现、2 小时后、之后每 24 小时各一次）、越界记录异常多。气泡里只有调度器写的大白话，没有命令原文
		foreach ($an in @($s.auditNotes | Where-Object { $_ })) {
			$k = [string]$an.key
			if (-not $k -or $script:auditSeen.ContainsKey($k)) { continue }
			$script:auditSeen[$k] = $true
			$fresh = -not $script:first
			if ($script:first) {
				$t = Note-Time $an.at
				$since = $script:trayStart.AddMinutes(-2)
				$boot = Note-Time $s.startedAt
				if ($boot -and $boot -gt $since) { $since = $boot }
				$fresh = ($t -ne $null -and $t -ge $since)
			}
			if ($fresh -and $n.needsHuman -ne $false) {
				[void]$msgs.Add("$($an.title)`n$($an.body)")
				if ($an.warn -eq $true) { $warn = $true }
			}
		}
		if ($msgs.Count -eq 1) {
			$lines = ([string]$msgs[0]) -split "`n", 2
			$body = if ($lines.Count -gt 1) { $lines[1] } else { '' }
			Show-Note $lines[0] $body $warn
		} elseif ($msgs.Count -gt 1) {
			$body = ($msgs | ForEach-Object { ($_ -split "`n")[0] }) -join "`n"
			Show-Note "$($msgs.Count) 条新动态" $body $warn
		}
		$script:first = $false
	} catch {
		# 连续 3 次连不上，说明调度器已经退出，托盘图标跟着消失
		$script:fails++
		if ($script:fails -ge 3) { Close-Tray }
	}
})
$timer.Start()

# 每秒确认调度器进程还在；它退出后托盘自己正常收起，避免被强杀留下“残影”图标
$watch = New-Object System.Windows.Forms.Timer
$watch.Interval = 1000
$watch.add_Tick({
	try { [void][System.Diagnostics.Process]::GetProcessById([int]$env:DISPATCHER_PID) } catch { $watch.Stop(); Close-Tray }
})
$watch.Start()
[System.Windows.Forms.Application]::Run()
