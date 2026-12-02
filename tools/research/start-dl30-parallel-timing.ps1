param([switch]$ReportOnly)

$ErrorActionPreference = 'Stop'
$root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../..')).Path
$plan = Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot 'dl30-parallel-timing-plan.json') | ConvertFrom-Json
$start = [DateTimeOffset]::Parse([string]$plan.windowStart)
$end = [DateTimeOffset]::Parse([string]$plan.windowEnd)
$name = 'DotaAnalytics-DL30-ParallelTiming-Round2'
if ($ReportOnly) {
    $name += '-Report'
    $reportAt = $end.AddMinutes(10)
    if ([DateTimeOffset]::UtcNow -ge $reportAt) { throw 'The scheduled report time has already passed.' }
    $arguments = 'report-final .tools/dl30-parallel-timing-round2 .tools/dl30-parallel-timing-round2-final.json'
    $trigger = New-ScheduledTaskTrigger -Once -At $reportAt.LocalDateTime
    $trigger.EndBoundary = $reportAt.AddDays(7).ToString('o')
    $description = 'Save the final OpenDota and STRATZ timing report for DreamLeague 30 round two.'
} else {
    if ([DateTimeOffset]::UtcNow -ge $start) { throw 'The observation window has already opened.' }
    $arguments = 'poll .tools/dl30-parallel-timing-round2'
    $trigger = New-ScheduledTaskTrigger -Once -At $start.LocalDateTime `
        -RepetitionInterval (New-TimeSpan -Minutes $plan.intervalMinutes) -RepetitionDuration ($end - $start)
    $description = 'Measure OpenDota and STRATZ receipt timing for the second round of DreamLeague 30.'
}
if (Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue) { throw 'This observation task already exists.' }
$node = (Get-Command node.exe -CommandType Application).Source
$prefix = if ($ReportOnly) { '' } else { '--env-file=.env ' }
$action = New-ScheduledTaskAction -Execute $node -WorkingDirectory $root `
    -Argument ($prefix + 'tools/research/dl30-parallel-timing.mjs ' + $arguments)
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -WakeToRun `
    -ExecutionTimeLimit (New-TimeSpan -Minutes 4) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
    -StartWhenAvailable:$ReportOnly
$user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Settings $settings -Principal $principal `
    -Description $description | Out-Null
Get-ScheduledTaskInfo -TaskName $name | Select-Object TaskName, NextRunTime
