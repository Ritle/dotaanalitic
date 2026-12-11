$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
if ((Split-Path $root -Leaf) -cne 'dl30-bo3-frozen-11f9c1ef') { throw 'Use the frozen BO3 runtime directory' }
Set-Location -LiteralPath $root
if ([datetime]::UtcNow -ge [datetime]::Parse('2026-12-14T00:00:00Z').ToUniversalTime()) { exit 0 }
$state = Join-Path $root '.tools/dl30-playoff-bo3'
$log = Join-Path $state 'capture.log'
$workspace = (Resolve-Path (Join-Path $root '../..')).Path
$node = Join-Path $workspace '.tools/node22/node.exe'
function Test-RegistryPort {
    $tcp = New-Object Net.Sockets.TcpClient
    try { $tcp.Connect('127.0.0.1',55433); return $true }
    catch { return $false }
    finally { $tcp.Dispose() }
}
Add-Content -Encoding UTF8 -LiteralPath $log -Value ([DateTimeOffset]::UtcNow.ToString('o'))
try {
    if (-not (Test-RegistryPort)) {
        $pin = (Get-Content -LiteralPath (Join-Path $workspace '.tools/research-vps-known-hosts') -Raw).Trim().Split(' ',2)
        if ($pin[0] -notmatch '^[A-Za-z0-9.-]+$' -or $pin[1] -notmatch '^ssh-ed25519 [A-Za-z0-9+/]+=*$') { throw 'Invalid pinned host' }
        $tunnel = Join-Path $workspace 'tools/research/start-research-vps-tunnel.ps1'
        Start-Process powershell.exe -WindowStyle Hidden -WorkingDirectory $workspace -ArgumentList "-NoProfile -ExecutionPolicy RemoteSigned -File `"$tunnel`" -ServerAddress $($pin[0]) -HostPublicKey `"$($pin[1])`""
        for ($i = 0; $i -lt 12 -and -not (Test-RegistryPort); $i++) { Start-Sleep -Seconds 1 }
    }
    $run = [Guid]::NewGuid().ToString('N')
    $stdout = Join-Path $state "$run.stdout.log"
    $stderr = Join-Path $state "$run.stderr.log"
    $capture = Start-Process -FilePath $node -WorkingDirectory $root -WindowStyle Hidden -Wait -PassThru `
        -ArgumentList @('--env-file=../../.env','tools/research/dl30-playoff-bo3.mjs','capture') `
        -RedirectStandardOutput $stdout -RedirectStandardError $stderr
    foreach ($stream in @($stdout,$stderr)) {
        if ((Get-Item -LiteralPath $stream).Length) {
            Add-Content -Encoding UTF8 -LiteralPath $log -Value (Get-Content -LiteralPath $stream -Encoding UTF8)
        }
        Remove-Item -LiteralPath $stream -ErrorAction Stop
    }
    Add-Content -Encoding UTF8 -LiteralPath $log -Value "exit=$($capture.ExitCode)"
    exit $capture.ExitCode
} catch {
    Add-Content -Encoding UTF8 -LiteralPath $log -Value $_.Exception.Message
    throw
}
