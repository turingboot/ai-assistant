# Exercise the delivered EXE outside the checkout so Node cannot borrow dev dependencies.
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
if ($env:GITHUB_ACTIONS -ne 'true') { throw 'This smoke test uses a fresh Windows Actions runner profile.' }
$projectRoot = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$installers = @(Get-ChildItem (Join-Path $projectRoot 'dist/installer/*-Setup-*.exe'))
if ($installers.Count -ne 1) { throw 'Expected exactly one Windows installer' }
$testRoot = Join-Path $env:RUNNER_TEMP ('assistant-install-' + [guid]::NewGuid().ToString('N'))
$installDir = Join-Path $testRoot 'AI Assistant'
New-Item -ItemType Directory -Force $testRoot | Out-Null
# NSIS requires /D to be last, without quotes, even for a path containing spaces.
Write-Output 'Installing the delivered EXE outside the checkout (archive extraction may take several minutes)...'
$installation = Start-Process -FilePath $installers[0].FullName -ArgumentList "/S /D=$installDir" -PassThru -Wait
if ($installation.ExitCode -ne 0) { throw "Installer exited with code $($installation.ExitCode)" }
if (!(Test-Path (Join-Path $installDir 'AI Assistant.exe'))) { throw 'Installed application executable is missing' }
Write-Output 'Installation complete; checking the installed runtime and then the desktop UI.'
$env:DESKTOP_SMOKE_RESOURCES = Join-Path $installDir 'resources'
$env:NODE_PATH = ''
Push-Location $projectRoot
try {
    & node scripts/desktop/smoke.mjs
    if ($LASTEXITCODE -ne 0) { throw 'Installed runtime smoke test failed' }
    & node scripts/desktop/smoke-installed-ui.mjs $installDir
    if ($LASTEXITCODE -ne 0) { throw 'Installed Electron startup smoke test failed' }
} finally {
    Pop-Location
    Remove-Item Env:DESKTOP_SMOKE_RESOURCES -ErrorAction SilentlyContinue
}
Write-Output 'PASS: delivered NSIS installer, installed runtime and desktop UI start outside the checkout.'
