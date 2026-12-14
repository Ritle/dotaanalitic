[CmdletBinding()]
param(
    [string] $VpsSshTarget = $env:DOTA_H3_VPS_SSH_TARGET,
    [string] $ProjectRoot = (Get-Location).Path,
    [switch] $DownloadOnly
)

$ErrorActionPreference = 'Stop'
if (-not $DownloadOnly -and $VpsSshTarget -cnotmatch '^(?:[a-zA-Z0-9_][a-zA-Z0-9_.-]*@)?[a-zA-Z0-9][a-zA-Z0-9_.-]*$') {
    throw 'Set -VpsSshTarget to the existing PC 1 administrative SSH alias or user@host.'
}

$pilot = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'pilot.json') -Raw | ConvertFrom-Json
if ($pilot.batch -cne 'dreamleague25-6312-eighth' -or
    $pilot.file -cne "h3-replay-vps-$($pilot.batch).tar.gz" -or
    $pilot.archiveSha256 -cnotmatch '^[0-9a-f]{64}$' -or
    $pilot.manifestSha256 -cnotmatch '^[0-9a-f]{64}$' -or
    $pilot.reportSha256 -cnotmatch '^[0-9a-f]{64}$') {
    throw 'Unexpected handoff manifest.'
}

$root = (Resolve-Path -LiteralPath $ProjectRoot).Path
$state = Join-Path $root '.tools/h3-vps-handoff'
New-Item -ItemType Directory -Path $state -Force | Out-Null
$archive = Join-Path $state $pilot.file
if (-not (Test-Path -LiteralPath $archive)) {
    $registry = Join-Path $PSScriptRoot '../shared-research-artifact.mjs'
    $envFile = (Resolve-Path -LiteralPath (Join-Path $root '.env')).Path
    & node.exe "--env-file=$envFile" $registry get-large $pilot.manifestSha256 $archive
    if ($LASTEXITCODE -ne 0) { throw 'Registry download failed. Check the existing PC 1 tunnel.' }
}
if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne $pilot.archiveSha256) {
    throw 'Registry archive SHA-256 mismatch.'
}
Write-Output "Verified archive $archive"
if ($DownloadOnly) { return }

$remoteDirectory = (& ssh.exe $VpsSshTarget 'mktemp -d /tmp/dota-h3-pilot.XXXXXXXX')
if ($LASTEXITCODE -ne 0 -or $remoteDirectory -isnot [string] -or
    $remoteDirectory -cnotmatch '^/tmp/dota-h3-pilot\.[a-zA-Z0-9]{8}$') {
    throw 'Could not create the private VPS staging directory.'
}
$installer = Join-Path $PSScriptRoot 'install-h3-replay-pilot.sh'
& scp.exe $archive "${VpsSshTarget}:$remoteDirectory/pilot.tar.gz"
if ($LASTEXITCODE -ne 0) { throw 'Could not copy the verified archive to VPS.' }
& scp.exe $installer "${VpsSshTarget}:$remoteDirectory/install.sh"
if ($LASTEXITCODE -ne 0) { throw 'Could not copy the VPS installer.' }
& ssh.exe -t $VpsSshTarget "sudo -- bash '$remoteDirectory/install.sh' '$remoteDirectory/pilot.tar.gz' '$($pilot.archiveSha256)' '$($pilot.reportSha256)'"
if ($LASTEXITCODE -ne 0) { throw "VPS installation or verification failed. Staging directory is $remoteDirectory." }

& ssh.exe $VpsSshTarget "rm -f -- '$remoteDirectory/pilot.tar.gz' '$remoteDirectory/install.sh' && rmdir -- '$remoteDirectory'"
if ($LASTEXITCODE -ne 0) { Write-Warning "Pilot started. Could not clear VPS staging directory $remoteDirectory." }
