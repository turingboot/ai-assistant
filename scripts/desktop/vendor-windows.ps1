# Build-time script only. End users do not need PowerShell, Node, Docker or Visual Studio setup.
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$projectRoot = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$vendor = Join-Path $projectRoot 'dist/desktop/vendor'
$cache = Join-Path $projectRoot 'dist/desktop/downloads'
New-Item -ItemType Directory -Force $vendor, $cache | Out-Null

function Download-Verified([string]$Url, [string]$Name, [string]$Sha256) {
    $target = Join-Path $cache $Name
    if (!(Test-Path $target) -or (Get-FileHash $target -Algorithm SHA256).Hash.ToLowerInvariant() -ne $Sha256) {
        Invoke-WebRequest -Uri $Url -OutFile $target -UseBasicParsing
    }
    if ((Get-FileHash $target -Algorithm SHA256).Hash.ToLowerInvariant() -ne $Sha256) {
        throw "Checksum mismatch: $Name. Delete the download and verify the pinned source."
    }
    return $target
}

$nodeZip = Download-Verified 'https://nodejs.org/dist/v22.22.0/node-v22.22.0-win-x64.zip' 'node-v22.22.0-win-x64.zip' 'c97fa376d2becdc8863fcd3ca2dd9a83a9f3468ee7ccf7a6d076ec66a645c77a'
$pgZip = Download-Verified 'https://get.enterprisedb.com/postgresql/postgresql-16.15-5-windows-x64-binaries.zip' 'postgresql-16.15-5-windows-x64-binaries.zip' '43bb45f173a6f08cf1d29a97a6d8deb119e8e8093a24c00d2d1001a0ccaa8281'
$vectorZip = Download-Verified 'https://codeload.github.com/pgvector/pgvector/zip/refs/tags/v0.8.1' 'pgvector-0.8.1.zip' '61182a6afd6fb94c0e7740c037a7d3c36a8cab1cc581ae5bd9b7b2cfd789bdfc'

Expand-Archive -Path $nodeZip -DestinationPath $cache -Force
New-Item -ItemType Directory -Force (Join-Path $vendor 'node') | Out-Null
Copy-Item (Join-Path $cache 'node-v22.22.0-win-x64/node.exe') (Join-Path $vendor 'node/node.exe') -Force
Copy-Item (Join-Path $cache 'node-v22.22.0-win-x64/LICENSE') (Join-Path $vendor 'node/LICENSE') -Force
Expand-Archive -Path $pgZip -DestinationPath $vendor -Force
# EDB binary archive uses pgsql/; include its DLLs, share files and licenses.
$env:PGROOT = Join-Path $vendor 'pgsql'
if (!(Test-Path (Join-Path $env:PGROOT 'bin/postgres.exe'))) { throw 'Unexpected PostgreSQL archive layout' }
Expand-Archive -Path $vectorZip -DestinationPath $cache -Force
if (!(Get-Command nmake.exe -ErrorAction SilentlyContinue)) {
    throw 'Build from an x64 Native Tools Command Prompt for VS 2022, or run the Windows installer workflow.'
}
Push-Location (Join-Path $cache 'pgvector-0.8.1')
try {
    & nmake.exe /F Makefile.win
    if ($LASTEXITCODE -ne 0) { throw 'pgvector build failed' }
    & nmake.exe /F Makefile.win install
    if ($LASTEXITCODE -ne 0) { throw 'pgvector install failed' }
} finally { Pop-Location }
Copy-Item (Join-Path $cache 'pgvector-0.8.1/LICENSE') (Join-Path $env:PGROOT 'PGVECTOR-LICENSE') -Force
# App-local MSVC runtime avoids a separate redistributable installer/admin prompt.
$crtRoot = $env:VCToolsRedistDir
if (!$crtRoot) { throw 'VCToolsRedistDir is missing; use the Visual Studio x64 developer environment' }
$crt = Get-ChildItem (Join-Path $crtRoot 'x64') -Directory -Filter 'Microsoft.VC*.CRT' | Select-Object -First 1
if (!$crt) { throw 'Cannot find the x64 Visual C++ runtime' }
Copy-Item (Join-Path $crt.FullName '*.dll') (Join-Path $env:PGROOT 'bin') -Force
if (!(Test-Path (Join-Path $env:PGROOT 'lib/vector.dll'))) { throw 'pgvector DLL missing' }

# Development headers and administration GUIs are not needed on the customer's machine.
foreach ($folder in @('doc', 'include', 'pgAdmin 4', 'StackBuilder', 'symbols')) {
    $target = Join-Path $env:PGROOT $folder
    if (Test-Path $target) { Remove-Item -Recurse -Force $target }
}
@{ node = 'node/node.exe'; postgres = 'pgsql'; postgresVersion = '16.15'; pgvectorVersion = '0.8.1'; platform = 'win32'; arch = 'x64' } |
    ConvertTo-Json | Set-Content (Join-Path $vendor 'manifest.json') -Encoding Ascii
Push-Location $projectRoot
try {
    & node scripts/desktop/browser.mjs
    if ($LASTEXITCODE -ne 0) { throw 'Failed to prepare the on-demand browser manifest' }
} finally { Pop-Location }
Write-Output 'Windows runtimes prepared. Chrome will only be downloaded on PCs without a local installation.'
