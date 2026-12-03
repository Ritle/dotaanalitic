$ErrorActionPreference = 'Stop'
$root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../..')).Path
$plan = Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot 'bo3-live-timing-plan.json') | ConvertFrom-Json
$end = [DateTimeOffset]::Parse($plan.windowEnd)
$start = [DateTimeOffset]::Now.AddSeconds(15)
if ($start -lt [DateTimeOffset]::Parse($plan.windowStart)) { $start = [DateTimeOffset]::Parse($plan.windowStart) }
if ($start -ge $end) { throw 'The Swiss stage observation window has closed.' }
$name = 'DotaAnalytics-DL30-FirstPairs'
$node = (Get-Command node.exe -CommandType Application).Source
$launcher = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot 'run-dl30-timing.vbs')).Path
$action = New-ScheduledTaskAction -Execute (Get-Command wscript.exe -CommandType Application).Source -WorkingDirectory $root `
    -Argument ('//B //Nologo "' + $launcher + '" "' + $node + '" prepare-pairs')
$existing = Get-ScheduledTask -TaskName $name -TaskPath '\' -ErrorAction SilentlyContinue
if ($existing) {
    if ($existing.Actions.Count -ne 1 -or $existing.Actions.WorkingDirectory -ne $root -or
        $existing.Actions.Execute -ne $action.Execute -or $existing.Actions.Arguments -cne $action.Arguments) {
        throw 'Another action already owns this task.'
    }
} else {
    $trigger = New-ScheduledTaskTrigger -Once -At $start.LocalDateTime -RepetitionInterval (New-TimeSpan -Minutes 1) -RepetitionDuration ($end - $start)
    $trigger.EndBoundary = $end.ToString('o')
    $settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 10) `
        -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
    $principal = New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited
    Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Settings $settings -Principal $principal | Out-Null
}
Get-ScheduledTaskInfo -TaskName $name | Select-Object TaskName, NextRunTime
