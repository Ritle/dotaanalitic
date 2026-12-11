param([string]$FrozenRoot = (Join-Path $PSScriptRoot '../..'))
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path -LiteralPath $FrozenRoot).Path
$workspace = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../../../..')).Path
$expectedRoot = Join-Path $workspace '.tools/dl30-bo3-frozen-11f9c1ef'
if ($root -ine $expectedRoot.Replace('/','\')) { throw 'Expected the isolated directory for the registered DL30 model' }
$name = 'DotaAnalytics-DL30-Playoff-BO3'
$end = [DateTimeOffset]::Parse('2026-12-14T00:00:00Z')
$start = [DateTimeOffset]::Now.AddSeconds(10)
if ($start -ge $end) { throw 'Window has closed' }
$launcher = Join-Path $root 'tools/research/run-dl30-playoff-bo3.vbs'
if (!(Test-Path -LiteralPath $launcher -PathType Leaf)) { throw 'Frozen launcher missing' }
$node = Join-Path $workspace '.tools/node22/node.exe'
Push-Location -LiteralPath $root
try {
    $check = & $node --env-file=../../.env tools/research/dl30-playoff-bo3.mjs status
    if ($LASTEXITCODE -ne 0) { throw 'Frozen copy failed registration verification' }
    $verified = $check | ConvertFrom-Json
    if ($verified.study -cnotmatch '^11f9c1ef[a-f0-9]{56}$' -or
        @($verified.result).Count -ne 13) { throw 'Unexpected BO3 registration' }
} finally {
    Pop-Location
}
$action = New-ScheduledTaskAction -Execute (Get-Command wscript.exe).Source -WorkingDirectory $root -Argument ('//B //Nologo "' + $launcher + '"')
$existing = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
if ($existing) {
    $priorRoot = Join-Path $workspace '.tools\pc2-s3-09-tier1-calendar'
    $priorLauncher = Join-Path $priorRoot 'tools\research\run-dl30-playoff-bo3.vbs'
    $priorArgs = '//B //Nologo "' + $priorLauncher + '"'
    if ($existing.Actions.Count -ne 1 -or $existing.Actions.Execute -ine $action.Execute) { throw 'Conflicting task action' }
    if ($existing.Actions.WorkingDirectory -ine $root -or $existing.Actions.Arguments -cne $action.Arguments) {
        if ($existing.Actions.WorkingDirectory -ine $priorRoot -or $existing.Actions.Arguments -cne $priorArgs) { throw 'Conflicting task action' }
        if ($existing.State -eq 'Running') { throw 'Wait for the current scheduled invocation to finish' }
        Set-ScheduledTask -TaskName $name -Action $action | Out-Null
    }
} else {
    $trigger = New-ScheduledTaskTrigger -Once -At $start.LocalDateTime -RepetitionInterval (New-TimeSpan -Minutes 15) -RepetitionDuration ($end - $start)
    $trigger.EndBoundary = $end.ToString('o')
    $settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 4) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable
    $principal = New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited
    Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Settings $settings -Principal $principal | Out-Null
}
Get-ScheduledTaskInfo -TaskName $name | Select-Object TaskName,NextRunTime,LastTaskResult
