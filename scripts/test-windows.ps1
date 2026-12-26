# Smoke test for the disposable Windows Actions runner. No system proxy changes.
param([Parameter(Mandatory=$true)][string]$ZipPath)
$ErrorActionPreference = "Stop"
if (!$IsWindows -or $env:GITHUB_ACTIONS -ne 'true') { throw "Requires Windows Actions runner" }
$root = Join-Path $env:RUNNER_TEMP ("DevDock test " + [guid]::NewGuid())
$unpacked = Join-Path $root "DevDock Windows"
$env:CLAUDEBAN_DATA_DIR = Join-Path $root "data"
$env:CLAUDEBAN_NO_NOTIFY = "1"
New-Item -ItemType Directory -Path $env:CLAUDEBAN_DATA_DIR -Force | Out-Null
Expand-Archive -LiteralPath $ZipPath -DestinationPath $unpacked
@{dashboardPort=37891; proxyPort=37890; upstreamPort=37897; mihomoTcpUrl="http://127.0.0.1:37899"; notificationsEnabled=$false} |
    ConvertTo-Json | Set-Content (Join-Path $env:CLAUDEBAN_DATA_DIR "config.json") -Encoding utf8NoBOM
$tray = Start-Process (Join-Path $unpacked "DevDock.exe") -WorkingDirectory $root -PassThru
try {
    $ready = $false
    for ($i=0; $i -lt 60; $i++) {
        if ($tray.HasExited) { throw "Tray exited prematurely" }
        try {
            $status = Invoke-RestMethod -NoProxy -TimeoutSec 3 "http://127.0.0.1:37891/api/status"
            if ($status.gate.stats.listening -and $status.gate.proxyAddress -eq '127.0.0.1:37890') {
                $ready = $true
                break
            }
        } catch { Start-Sleep -Milliseconds 500 }
    }
    if (!$ready) { throw "Custom dashboard and proxy ports did not come up" }
    $engine = Get-Process node | Where-Object { $_.Path -eq (Join-Path $unpacked 'runtime\node.exe') }
    if (@($engine).Count -ne 1) { throw "Bundled engine not found" }
    $web = Invoke-WebRequest -NoProxy -TimeoutSec 5 "http://127.0.0.1:37891/"
    if (!$web.Content.Contains('id="ov-gate-addr"')) { throw "Dashboard was not packaged" }
    Write-Host "PASS: extracted tray, bundled Node, custom ports, dashboard"
} finally {
    # Simulate loss of our tray process to exercise the EOF shutdown path.
    if (!$tray.HasExited) { $tray.Kill(); $tray.WaitForExit() }
}
if (!$engine.WaitForExit(15000)) { throw "Engine outlived the tray" }
if (Get-NetTCPConnection -State Listen -LocalPort 37890,37891 -ErrorAction SilentlyContinue) {
    throw "Listeners still active"
}
Write-Host "PASS: engine released listeners after tray exit"
Get-FileHash -Algorithm SHA256 -LiteralPath $ZipPath | Select-Object -ExpandProperty Hash
