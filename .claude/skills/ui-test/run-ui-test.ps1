# Run a UI test script against the -Test build of Taara Editor, safely.
#
#   powershell -ExecutionPolicy Bypass -File .claude\skills\ui-test\run-ui-test.ps1 -Steps <steps.mjs> [-Fresh] [-Shots <dir>]
#
# - Only starts / stops its own process (by PID); never other Taara windows.
# - -Fresh resets the TEST data folders only (com.taaramcu.editor.test).
# - Removes ~/.claude/ide lock files the run created whose owner process is gone.
param(
    [Parameter(Mandatory = $true)][string]$Steps,
    [switch]$Fresh,
    [string]$Shots = "$env:TEMP\taara-ui-shots",
    [int]$Port = 9333
)

$ErrorActionPreference = "Stop"
$root = (Resolve-Path (Join-Path $PSScriptRoot "..\..\..")).Path
$exe = Join-Path $root "src-tauri\target\release\taara-editor.exe"
if (-not (Test-Path $exe)) { throw "Build first: scripts\build-release.ps1 -Test" }
# The newest installer tells which configuration built the current exe.
$latest = Get-ChildItem (Join-Path $root "src-tauri\target\release\bundle\nsis") -Filter "*-setup.exe" -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First 1
if (-not $latest -or $latest.Name -notlike "*Test*") {
    throw "The release binary is not a -Test build (it would use the real com.taaramcu.editor data). Rebuild with scripts\build-release.ps1 -Test."
}

$testData = @("$env:APPDATA\com.taaramcu.editor.test", "$env:LOCALAPPDATA\com.taaramcu.editor.test")
if ($Fresh) { foreach ($d in $testData) { if (Test-Path $d) { Remove-Item -Recurse -Force $d } } }
New-Item -ItemType Directory -Force $Shots | Out-Null

$ideDir = Join-Path $env:USERPROFILE ".claude\ide"
$locksBefore = if (Test-Path $ideDir) { Get-ChildItem $ideDir -Filter *.lock | ForEach-Object Name } else { @() }

$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = "--remote-debugging-port=$Port"
$proc = Start-Process $exe -PassThru
try {
    $ready = $false
    for ($i = 0; $i -lt 40 -and -not $ready; $i++) {
        try { Invoke-WebRequest -UseBasicParsing "http://127.0.0.1:$Port/json" -TimeoutSec 1 | Out-Null; $ready = $true } catch { Start-Sleep 1 }
    }
    if (-not $ready) { throw "DevTools port $Port did not open" }
    Start-Sleep 2
    node (Join-Path $PSScriptRoot "cdp.mjs") $Port (Resolve-Path $Steps).Path $Shots
}
finally {
    Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
    Start-Sleep 1
    if (Test-Path $ideDir) {
        foreach ($f in Get-ChildItem $ideDir -Filter *.lock) {
            if ($locksBefore -contains $f.Name) { continue }
            try { $owner = (Get-Content $f.FullName -Raw | ConvertFrom-Json).pid } catch { continue }
            if (-not (Get-Process -Id $owner -ErrorAction SilentlyContinue)) { Remove-Item $f.FullName; "removed stale test lock $($f.Name)" }
        }
    }
    "screenshots: $Shots"
}
