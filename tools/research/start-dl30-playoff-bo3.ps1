$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$name = 'DotaAnalytics-DL30-Playoff-BO3'
$end = [DateTimeOffset]::Parse('2026-12-14T00:00:00Z')
$start = [DateTimeOffset]::Now.AddSeconds(10)
if ($start -ge $end) { throw 'Window has closed' }
$launcher = Join-Path $PSScriptRoot 'run-dl30-playoff-bo3.vbs'
$action = New-ScheduledTaskAction -Execute (Get-Command wscript.exe).Source -WorkingDirectory $root -Argument ('//B //Nologo "' + $launcher + '"')
$existing = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
if ($existing) {
    if ($existing.Actions.Count -ne 1 -or $existing.Actions.WorkingDirectory -ne $root -or $existing.Actions.Arguments -cne $action.Arguments -or $existing.Actions.Execute -ne $action.Execute) { throw 'Conflicting task action' }
} else {
    $trigger = New-ScheduledTaskTrigger -Once -At $start.LocalDateTime -RepetitionInterval (New-TimeSpan -Minutes 15) -RepetitionDuration ($end - $start)
    $trigger.EndBoundary = $end.ToString('o')
    $settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 4) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable
    $principal = New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited
    Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Settings $settings -Principal $principal | Out-Null
}
Get-ScheduledTaskInfo -TaskName $name | Select-Object TaskName,NextRunTime,LastTaskResult
