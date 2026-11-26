param(
    [switch]$ReportOnly,
    [string]$CollectorPath = (Join-Path $PSScriptRoot 'bo3-live-timing.mjs')
)

$ErrorActionPreference = 'Stop'
$workspace = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../..')).Path
$plan = Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot 'bo3-live-timing-plan.json') | ConvertFrom-Json
$start = [DateTimeOffset]::Parse([string]$plan.windowStart)
$end = [DateTimeOffset]::Parse([string]$plan.windowEnd)
$name = 'DotaAnalytics-BO3-Timing-DL30'
$settingsOptions = @{
    MultipleInstances = 'IgnoreNew'
    ExecutionTimeLimit = New-TimeSpan -Minutes 5
    AllowStartIfOnBatteries = $true
    DontStopIfGoingOnBatteries = $true
}

if ($ReportOnly) {
    $name += '-Report'
    $reportAt = $end.AddMinutes(10)
    $trigger = New-ScheduledTaskTrigger -Once -At $reportAt.LocalDateTime
    $trigger.EndBoundary = $reportAt.AddDays(7).ToString('o')
    $arguments = 'report-final ".tools/bo3-live-timing" ".tools/dl30-timing-final.json"'
    $description = 'Save the completed DreamLeague 30 Swiss timing report.'
    $settingsOptions.StartWhenAvailable = $true
    $settingsOptions.RestartCount = 3
    $settingsOptions.RestartInterval = New-TimeSpan -Minutes 5
} else {
    if ([DateTimeOffset]::Now -ge $start) { throw 'The registered observation window has already opened.' }
    $triggerOptions = @{
        Once = $true
        At = $start.LocalDateTime
        RepetitionInterval = New-TimeSpan -Minutes $plan.intervalMinutes
        RepetitionDuration = $end - $start
    }
    $trigger = New-ScheduledTaskTrigger @triggerOptions
    $arguments = 'poll ".tools/bo3-live-timing"'
    $description = 'DreamLeague 30 Swiss receipt timing. Local evidence, 20-minute intervals.'
}
if (Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue) { throw 'The observation task is already registered.' }

$collector = (Resolve-Path -LiteralPath $CollectorPath).Path
$node = (Get-Command node.exe -CommandType Application).Source
$action = New-ScheduledTaskAction -Execute $node -WorkingDirectory $workspace -Argument ('"' + $collector + '" ' + $arguments)
$settings = New-ScheduledTaskSettingsSet @settingsOptions
$user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
$taskOptions = @{
    TaskName = $name
    Action = $action
    Trigger = $trigger
    Settings = $settings
    Principal = $principal
    Description = $description
}
Register-ScheduledTask @taskOptions | Out-Null
Get-ScheduledTaskInfo -TaskName $name | Select-Object TaskName, NextRunTime
