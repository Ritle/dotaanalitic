param(
  [Parameter(Mandatory=$true)][string]$Settings,
  [Parameter(Mandatory=$true)][string]$DotEnv
)
$ErrorActionPreference='Stop'
$root=(Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../..')).Path
$scriptFile=(Resolve-Path -LiteralPath (Join-Path $PSScriptRoot 'hidden.vbs')).Path
$configFile=(Resolve-Path -LiteralPath $Settings).Path
$dotenvFile=(Resolve-Path -LiteralPath $DotEnv).Path
$node=(Get-Command node.exe -CommandType Application|Select-Object -First 1).Source
$config=Get-Content -LiteralPath $configFile -Raw -Encoding UTF8|ConvertFrom-Json
if($config.origin -cnotmatch '^pc[1-9][0-9]{0,8}$' -or $config.peer -cnotmatch '^pc[1-9][0-9]{0,8}$' -or $config.peer -eq $config.origin){throw 'Check device names'}
$name='DotaAnalytics-LineupPeer-'+$config.origin+'-'+$config.peer
if(Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue){throw 'Task already exists. Inspect it before changing settings.'}
# Hidden on task settings hides only the Task Scheduler entry. Use a GUI host
# that launches Node with window style 0; no console host is started by the task.
foreach($path in @($root,$scriptFile,$node,$dotenvFile,$configFile)){
  if($path -match '["%\r\n]'){throw 'Unsupported character in launcher path'}
}
$hostFile=Join-Path $env:SystemRoot 'System32/wscript.exe'
$arguments='//B //Nologo "'+$scriptFile+'" "'+$node+'" "'+$root+'" "'+$dotenvFile+'" "'+$configFile+'"'
$action=New-ScheduledTaskAction -Execute $hostFile -WorkingDirectory $root -Argument $arguments
$trigger=New-ScheduledTaskTrigger -Once -At (Get-Date).AddSeconds(30) -RepetitionInterval (New-TimeSpan -Minutes 3)
$principal=New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited
$options=New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 5) -Hidden
Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Settings $options -Principal $principal -Description 'Check owner lineup decisions via the private VPS registry'|Select-Object TaskName,State
