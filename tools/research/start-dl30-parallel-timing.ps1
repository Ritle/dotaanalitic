param([switch]$ReportOnly, [switch]$UpdateLauncher)

$ErrorActionPreference = 'Stop'
$root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../..')).Path
$plan = Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot 'dl30-parallel-timing-plan.json') | ConvertFrom-Json
$start = [DateTimeOffset]::Parse([string]$plan.windowStart)
$end = [DateTimeOffset]::Parse([string]$plan.windowEnd)
$name = 'DotaAnalytics-DL30-ParallelTiming-Round2'
if ($ReportOnly) { $name += '-Report' }
$mode = if ($ReportOnly) { 'report-final' } else { 'poll' }
$node = (Get-Command node.exe -CommandType Application).Source
$launcher = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot 'run-dl30-timing.vbs')).Path
$action = New-ScheduledTaskAction -Execute (Get-Command wscript.exe -CommandType Application).Source -WorkingDirectory $root `
    -Argument ('//B //Nologo "' + $launcher + '" "' + $node + '" ' + $mode)
if ($UpdateLauncher) {
    $task = Get-ScheduledTask -TaskName $name -TaskPath '\' -ErrorAction Stop
    $old = @($task.Actions)
    if ($old.Count -ne 1 -or $old[0].WorkingDirectory -ne $root) { throw 'Unexpected task action or checkout.' }
    if ($old[0].Execute -eq $action.Execute -and $old[0].Arguments -ceq $action.Arguments) { return }
    $expected = if ($ReportOnly) {
        'tools/research/dl30-parallel-timing.mjs report-final .tools/dl30-parallel-timing-round2 .tools/dl30-parallel-timing-round2-final.json'
    } else { '--env-file=.env tools/research/dl30-parallel-timing.mjs poll .tools/dl30-parallel-timing-round2' }
    if ($old[0].Execute -ne $node -or $old[0].Arguments -cne $expected) { throw 'Unexpected existing timing command.' }
    Set-ScheduledTask -TaskName $name -TaskPath '\' -Action $action | Out-Null
    return
}
if ($ReportOnly) {
    $reportAt = $end.AddMinutes(10)
    if ([DateTimeOffset]::UtcNow -ge $reportAt) { throw 'The scheduled report time has already passed.' }
    $trigger = New-ScheduledTaskTrigger -Once -At $reportAt.LocalDateTime
    $trigger.EndBoundary = $reportAt.AddDays(7).ToString('o')
    $description = 'Save the final OpenDota and STRATZ timing report for DreamLeague 30 round two.'
} else {
    if ([DateTimeOffset]::UtcNow -ge $start) { throw 'The observation window has already opened.' }
    $trigger = New-ScheduledTaskTrigger -Once -At $start.LocalDateTime `
        -RepetitionInterval (New-TimeSpan -Minutes $plan.intervalMinutes) -RepetitionDuration ($end - $start)
    $description = 'Measure OpenDota and STRATZ receipt timing for the second round of DreamLeague 30.'
}
if (Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue) { throw 'This observation task already exists.' }
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -WakeToRun `
    -ExecutionTimeLimit (New-TimeSpan -Minutes 4) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
    -StartWhenAvailable:$ReportOnly
$user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Settings $settings -Principal $principal `
    -Description $description | Out-Null
Get-ScheduledTaskInfo -TaskName $name | Select-Object TaskName, NextRunTime
