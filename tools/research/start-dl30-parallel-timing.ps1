$ErrorActionPreference = 'Stop'
$root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../..')).Path
$plan = Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot 'dl30-parallel-timing-plan.json') | ConvertFrom-Json
$start = [DateTimeOffset]::Parse([string]$plan.windowStart)
$end = [DateTimeOffset]::Parse([string]$plan.windowEnd)
if ([DateTimeOffset]::UtcNow -ge $start) { throw 'The observation window has already opened.' }
$name = 'DotaAnalytics-DL30-ParallelTiming-Round2'
if (Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue) { throw 'This observation task already exists.' }
$node = (Get-Command node.exe -CommandType Application).Source
$action = New-ScheduledTaskAction -Execute $node -WorkingDirectory $root `
    -Argument '--env-file=.env tools/research/dl30-parallel-timing.mjs poll .tools/dl30-parallel-timing-round2'
$trigger = New-ScheduledTaskTrigger -Once -At $start.LocalDateTime `
    -RepetitionInterval (New-TimeSpan -Minutes $plan.intervalMinutes) -RepetitionDuration ($end - $start)
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -WakeToRun `
    -ExecutionTimeLimit (New-TimeSpan -Minutes 4) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
$user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Settings $settings -Principal $principal `
    -Description 'Measure OpenDota and STRATZ receipt timing for the second round of DreamLeague 30.' | Out-Null
Get-ScheduledTaskInfo -TaskName $name | Select-Object TaskName, NextRunTime
