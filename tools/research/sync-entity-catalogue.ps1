param(
    [Parameter(Mandatory)][ValidateSet('pc1','pc2')][string]$Origin,
    [switch]$Install
)

$ErrorActionPreference = 'Stop'
$root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../..')).Path
$taskName = 'DotaAnalytics-EntityCatalogue'
if ($Install) {
    $launcherSource = Join-Path $PSScriptRoot 'sync-entity-catalogue-launcher.cs'
    $launcherDirectory = Join-Path $root '.tools'
    $version = (Get-FileHash -LiteralPath $launcherSource -Algorithm SHA256).Hash.ToLowerInvariant()
    $launcher = Join-Path $launcherDirectory ('sync-entity-catalogue-launcher-' + $version + '.exe')
    $argsText = '"' + $PSCommandPath + '" ' + $Origin
    $legacyArgs = '-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy RemoteSigned -File "' + $PSCommandPath + '" -Origin ' + $Origin
    $legacyPowerShell = Join-Path $PSHOME 'powershell.exe'
    $existing = Get-ScheduledTask -TaskName $taskName -TaskPath '\' -ErrorAction SilentlyContinue
    if ($existing) {
        $previous = @($existing.Actions)
        if ($previous.Count -ne 1 -or $previous[0].WorkingDirectory -ine $root) { throw 'Another checkout already owns this task.' }
        $sameLegacyTask = $previous[0].Execute -ieq $legacyPowerShell -and $previous[0].Arguments -ceq $legacyArgs
        $sameLauncher = $previous[0].Execute -imatch ('^' + [regex]::Escape((Join-Path $launcherDirectory 'sync-entity-catalogue-launcher-')) + '[0-9a-f]{64}\.exe$') -and $previous[0].Arguments -ceq $argsText
        if (!$sameLegacyTask -and !$sameLauncher) {
            throw 'Another origin or checkout already owns this task.'
        }
    }
    if (!(Test-Path -LiteralPath $launcher -PathType Leaf)) {
        $compiler = Join-Path ([Runtime.InteropServices.RuntimeEnvironment]::GetRuntimeDirectory()) 'csc.exe'
        if (!(Test-Path -LiteralPath $compiler -PathType Leaf)) { throw 'The Windows .NET Framework compiler is unavailable.' }
        $pending = Join-Path $launcherDirectory ('.catalogue-launcher-' + [guid]::NewGuid().ToString('N') + '.exe')
        try {
            & $compiler /nologo /target:winexe /optimize+ ('/out:' + $pending) $launcherSource
            if ($LASTEXITCODE -ne 0) { throw 'Could not build the windowless task launcher.' }
            Move-Item -LiteralPath $pending -Destination $launcher
        } finally {
            if (Test-Path -LiteralPath $pending) { Remove-Item -LiteralPath $pending }
        }
    }
    $action = New-ScheduledTaskAction -Execute $launcher -Argument $argsText -WorkingDirectory $root
    if ($existing) {
        if ($previous[0].Execute -ine $launcher) {
            # Keep the existing trigger, principal and settings.
            Set-ScheduledTask -TaskName $taskName -TaskPath '\' -Action $action | Out-Null
        }
    } else {
        $trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(15) -RepetitionInterval (New-TimeSpan -Minutes 15)
        $settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Minutes 4) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
        $principal = New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited
        Register-ScheduledTask -TaskName $taskName -TaskPath '\' -Action $action -Trigger $trigger -Settings $settings -Principal $principal | Out-Null
    }
    Start-ScheduledTask -TaskName $taskName -TaskPath '\'
    Get-ScheduledTaskInfo -TaskName $taskName -TaskPath '\' | Select-Object TaskName, NextRunTime
    return
}

Push-Location -LiteralPath $root
$tunnel = $null
$exitCode = 1
$logPath = Join-Path $root ".tools/entity-catalogue-$Origin.last.json"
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
    $node = [System.Diagnostics.ProcessStartInfo]::new()
    $node.FileName = (Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Path
    $node.Arguments = '--env-file=.env tools/research/shared-entity-catalogue.mjs sync ' + $Origin
    $node.WorkingDirectory = $root
    $node.UseShellExecute = $false
    $node.CreateNoWindow = $true
    $node.RedirectStandardOutput = $true
    $node.RedirectStandardError = $true
    $node.StandardOutputEncoding = [System.Text.Encoding]::UTF8
    $process = [System.Diagnostics.Process]::Start($node)
    try {
        $stdout = $process.StandardOutput.ReadToEndAsync()
        $stderr = $process.StandardError.ReadToEndAsync()
        $process.WaitForExit()
        $result = $stdout.GetAwaiter().GetResult()
        $null = $stderr.GetAwaiter().GetResult()
        if ($process.ExitCode -ne 0) { throw 'catalogue_sync_failed' }
    } finally {
        $process.Dispose()
    }
    $report = $result | ConvertFrom-Json
    $exitCode = 0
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
$report | Add-Member -NotePropertyName checkedAt -NotePropertyValue ([DateTime]::UtcNow.ToString('o'))
$report | ConvertTo-Json -Compress | Set-Content -Encoding UTF8 -LiteralPath $logPath
$report | ConvertTo-Json -Compress
exit $exitCode
