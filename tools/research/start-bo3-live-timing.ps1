$ErrorActionPreference = 'Stop'
$workspace = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../..')).Path
$plan = Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot 'bo3-live-timing-plan.json') | ConvertFrom-Json
$start = [DateTimeOffset]::Parse([string]$plan.windowStart)
$end = [DateTimeOffset]::Parse([string]$plan.windowEnd)
if ([DateTimeOffset]::Now -ge $start) { throw 'The registered observation window has already opened.' }
$name = 'DotaAnalytics-BO3-Timing-DL30'
if (Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue) { throw 'The observation task is already registered.' }

$node = (Get-Command node.exe -CommandType Application).Source
$action = New-ScheduledTaskAction -Execute $node -WorkingDirectory $workspace -Argument '"tools/research/bo3-live-timing.mjs" poll ".tools/bo3-live-timing"'
$triggerOptions = @{
    Once = $true
    At = $start.LocalDateTime
    RepetitionInterval = New-TimeSpan -Minutes $plan.intervalMinutes
    RepetitionDuration = $end - $start
}
$trigger = New-ScheduledTaskTrigger @triggerOptions
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 5) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
$user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
$taskOptions = @{
    TaskName = $name
    Action = $action
    Trigger = $trigger
    Settings = $settings
    Principal = $principal
    Description = 'DreamLeague 30 Swiss receipt timing. Local evidence, 20-minute intervals.'
}
Register-ScheduledTask @taskOptions | Out-Null
Get-ScheduledTaskInfo -TaskName $name | Select-Object TaskName, NextRunTime
