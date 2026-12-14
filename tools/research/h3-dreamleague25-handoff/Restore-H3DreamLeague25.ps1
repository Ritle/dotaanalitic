param(
    [string]$PythonExe = 'python'
)

$ErrorActionPreference = 'Stop'
$workspace = (Get-Location).Path
$registryTool = Join-Path $workspace 'tools/research/shared-research-artifact.mjs'
$config = Join-Path $workspace '.env'
if (!(Test-Path -LiteralPath $registryTool -PathType Leaf) -or !(Test-Path -LiteralPath $config -PathType Leaf)) {
    throw 'Run this script from the PC 1 project root with the configured shared registry.'
}

$manifest = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'handoff.json') -Raw | ConvertFrom-Json
$destination = Join-Path $workspace '.tools/h3-dreamleague25-6327-received'
$transfer = Join-Path $workspace '.tools/h3-dreamleague25-6327-download'
$archive = Join-Path $transfer 'h3-dreamleague25-6327.tar.gz'
if (Test-Path -LiteralPath $destination) {
    throw "Destination already exists: $destination"
}
New-Item -ItemType Directory -Path $transfer -Force | Out-Null
if (!(Test-Path -LiteralPath $archive -PathType Leaf)) {
    & node "--env-file=$config" $registryTool get-large $manifest.archive.manifestSha256 $archive
    if ($LASTEXITCODE -ne 0) { throw 'Registry download failed.' }
}
if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ine $manifest.archive.sha256) {
    throw 'The downloaded archive SHA-256 differs from the handoff.'
}

$staging = Join-Path $transfer ([guid]::NewGuid().ToString())
New-Item -ItemType Directory -Path $staging | Out-Null
& tar.exe -xzf $archive -C $staging
if ($LASTEXITCODE -ne 0) { throw "Extraction failed in $staging." }

Push-Location -LiteralPath $staging
try {
    if ((Get-FileHash -LiteralPath 'docs/evidence/s3-04-h3-dreamleague25-6327-profiles.json' -Algorithm SHA256).Hash -ine $manifest.reportSha256) {
        throw 'The extracted report SHA-256 differs from the handoff.'
    }
    if ((Get-FileHash -LiteralPath '.tools/h3-dreamleague25-build-discovery/verified-locators.json' -Algorithm SHA256).Hash -ine $manifest.locatorsSha256) {
        throw 'The extracted locator manifest SHA-256 differs from the handoff.'
    }
    & $PythonExe -B tools/research/review_h3_dreamleague25_profiles.py verify --with-locators --archive-root .tools/pc1-h3-provider-archive
    if ($LASTEXITCODE -ne 0) { throw "Offline verification failed in $staging." }
} finally {
    Pop-Location
}
[System.IO.Directory]::Move($staging, $destination)
Write-Output "Verified handoff: $destination"
