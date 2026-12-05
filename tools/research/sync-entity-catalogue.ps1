param(
    [Parameter(Mandatory)][ValidateSet('pc1','pc2')][string]$Origin,
    [switch]$Install
)

$ErrorActionPreference = 'Stop'
$root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../..')).Path
$taskName = 'DotaAnalytics-EntityCatalogue'
if ($Install) {
    $launcher = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot 'run-entity-catalogue.vbs')).Path
    $hostPath = (Get-Command wscript.exe -CommandType Application).Source
    $argsText = '//B //Nologo "' + $launcher + '" ' + $Origin
    $action = New-ScheduledTaskAction -Execute $hostPath -Argument $argsText -WorkingDirectory $root
    $existing = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    if ($existing) {
        $previous = @($existing.Actions)
        if ($previous.Count -ne 1 -or $previous[0].WorkingDirectory -ine $root) { throw 'Another origin or checkout already owns this task.' }
        $previous = $previous[0]
        $legacy = '-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy RemoteSigned -File "' + $PSCommandPath + '" -Origin ' + $Origin
        if ($previous.Execute -ieq (Join-Path $PSHOME 'powershell.exe') -and $previous.Arguments -ceq $legacy) {
            Set-ScheduledTask -TaskName $taskName -TaskPath $existing.TaskPath -Action $action | Out-Null
        } elseif ($previous.Execute -ine $hostPath -or $previous.Arguments -cne $argsText) {
            throw 'Another origin or checkout already owns this task.'
        }
    } else {
        $trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(15) -RepetitionInterval (New-TimeSpan -Minutes 15)
        $settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Minutes 4) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
        $principal = New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited
        Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal | Out-Null
    }
    Start-ScheduledTask -TaskName $taskName
    Get-ScheduledTaskInfo -TaskName $taskName | Select-Object TaskName, NextRunTime
    return
}

Push-Location -LiteralPath $root
$tunnel = $null
$exitCode = 1
$logPath = Join-Path $root ".tools/entity-catalogue-$Origin.last.json"
$syncEnabled = $Origin -eq 'pc1' -and (Test-Path -LiteralPath '.tools/operations-sync.env' -PathType Leaf)
$operations = $null
try {
    $hostEntry = (Get-Content -Raw -LiteralPath '.tools/research-vps-known-hosts').Trim()
    if ($hostEntry -cnotmatch '^([a-zA-Z0-9][a-zA-Z0-9.-]*) ssh-ed25519 [a-zA-Z0-9+/]+={0,2}$') { throw 'invalid_pinned_host' }
    $server = $Matches[1]
    $sshArgs = @('-F','none','-N','-T','-i','.tools/research-vps-client-ed25519',
        '-o','IdentitiesOnly=yes','-o','BatchMode=yes','-o','StrictHostKeyChecking=yes',
        '-o','HostKeyAlgorithms=ssh-ed25519','-o','UserKnownHostsFile=.tools/research-vps-known-hosts','-o','GlobalKnownHostsFile=none',
        '-o','ExitOnForwardFailure=yes','-o','ConnectTimeout=8','-o','ServerAliveInterval=20','-o','ServerAliveCountMax=2',
        '-L','127.0.0.1:55435:127.0.0.1:5432',"dota-registry-tunnel@$server")
    $tunnel = Start-Process ssh.exe -WindowStyle Hidden -ArgumentList $sshArgs -WorkingDirectory $root -PassThru
    $ready = $false
    for ($i=0; $i -lt 40; $i++) {
        if ($tunnel.HasExited) { throw 'tunnel_unavailable' }
        if (Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort 55435 -State Listen -OwningProcess $tunnel.Id -ErrorAction SilentlyContinue) {
            $ready = $true
            break
        }
        Start-Sleep -Milliseconds 250
    }
    if (!$ready) { throw 'tunnel_unavailable' }
    $env:CATALOGUE_TUNNEL_PORT = '55435'
    $operationsFailed = $false
    if ($syncEnabled) {
        try {
            try {
                # Windows PowerShell treats redirected native stderr as an error record.
                $ErrorActionPreference = 'Continue'
                $sync = & node.exe --env-file=.env --env-file=.tools/operations-sync.env tools/research/sync-operational-copy.mjs 2>&1
                $syncExitCode = $LASTEXITCODE
            } finally {
                $ErrorActionPreference = 'Stop'
            }
            if ($syncExitCode -eq 0) {
                $operations = $sync | ConvertFrom-Json
                $operations | Add-Member -NotePropertyName status -NotePropertyValue 'ok'
            } else {
                $operationsFailed = $true
                $operations = [pscustomobject]@{status='failed';code='operational_sync_failed';exitCode=$syncExitCode}
                foreach ($line in $sync) {
                    if ($line.ToString() -cmatch '^operational_sync_failed ERR_ASSERTION destination diverged in ([a-z0-9_]+)$') {
                        $operations | Add-Member -NotePropertyName reason -NotePropertyValue 'destination_diverged'
                        $operations | Add-Member -NotePropertyName table -NotePropertyValue $Matches[1]
                        break
                    }
                }
            }
        } catch {
            $operationsFailed = $true
            $operations = [pscustomobject]@{status='failed';code='operational_sync_failed'}
        }
    }
    $result = & node.exe --env-file=.env tools/research/shared-entity-catalogue.mjs sync $Origin
    if ($LASTEXITCODE -ne 0) { throw 'catalogue_sync_failed' }
    $report = $result | ConvertFrom-Json
    $exitCode = if ($operationsFailed) { 1 } else { 0 }
} catch {
    $code = if ($_.Exception.Message -in @('invalid_pinned_host','tunnel_unavailable')) { $_.Exception.Message } else { 'catalogue_sync_failed' }
    $report = [pscustomobject]@{status='failed';origin=$Origin;code=$code}
} finally {
    if ($tunnel) {
        if (!$tunnel.HasExited) { $tunnel.Kill() }
        $tunnel.Dispose()
    }
    Pop-Location
}
if ($syncEnabled) {
    if (!$operations) { $operations = [pscustomobject]@{status='failed';code=$report.code} }
    $operations | Add-Member -NotePropertyName checkedAt -NotePropertyValue ([DateTime]::UtcNow.ToString('o'))
    $operations | ConvertTo-Json -Depth 5 -Compress | Set-Content -Encoding UTF8 -LiteralPath (Join-Path $root '.tools/operational-copy-pc1.last.json')
}
$report | Add-Member -NotePropertyName checkedAt -NotePropertyValue ([DateTime]::UtcNow.ToString('o'))
$report | ConvertTo-Json -Compress | Set-Content -Encoding UTF8 -LiteralPath $logPath
$report | ConvertTo-Json -Compress
exit $exitCode
