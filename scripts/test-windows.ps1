# Exercise WinINet only on a disposable GitHub-hosted Windows VM.
param([Parameter(Mandatory=$true)][string]$ZipPath)
$ErrorActionPreference = "Stop"
if (!$IsWindows -or $env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') {
    throw "Requires a GitHub-hosted Windows runner"
}

& (Join-Path $PSScriptRoot 'test-windows-workbench.ps1') -ZipPath $ZipPath

function Test-SystemProxy {
    $key = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings'
    $original = Get-ItemProperty -LiteralPath $key
    if ($original.ProxyEnable -or $original.AutoConfigURL) { throw "Expected an unused system proxy" }
    $fixture = @{
        ProxyEnable = 0
        ProxyServer = 'http=127.0.0.1:37895;https=127.0.0.1:37896'
        ProxyOverride = 'localhost;*.example.invalid;<local>'
    }
    $api = 'http://127.0.0.1:37891/api/actions/proxy'
    try {
        foreach ($name in $fixture.Keys) {
            $type = if ($name -eq 'ProxyEnable') { 'DWord' } else { 'String' }
            New-ItemProperty -LiteralPath $key -Name $name -Value $fixture[$name] -PropertyType $type -Force | Out-Null
        }
        $on = Invoke-RestMethod -NoProxy -TimeoutSec 20 -Method Post -Uri $api -ContentType 'application/json' -Body '{"enable":true}'
        if (!$on.systemProxy.pointingToGate -or !$on.systemProxy.managedByGate) { throw "WinINet takeover failed" }
        # A fresh .NET Framework process reads Windows settings independently of the engine.
        & powershell.exe -NoProfile -NonInteractive -File (Join-Path $PSScriptRoot 'check-windows-path.ps1')
        if ($LASTEXITCODE -ne 0) { throw "Windows proxy path failed" }
        $off = Invoke-RestMethod -NoProxy -TimeoutSec 20 -Method Post -Uri $api -ContentType 'application/json' -Body '{"enable":false}'
        if ($off.systemProxy.pointingToGate -or $off.systemProxy.managedByGate) { throw "WinINet restore failed" }
        $restored = Get-ItemProperty -LiteralPath $key
        foreach ($name in $fixture.Keys) {
            if ($restored.$name -cne $fixture[$name]) { throw "WinINet restore mismatch for $name" }
        }
        Write-Host "PASS: WinINet takeover, system HTTP request through gate, HTTPS proxy selection, exact restore"
    } finally {
        foreach ($name in @('ProxyEnable', 'ProxyServer', 'ProxyOverride')) {
            if ($null -eq $original.$name) {
                Remove-ItemProperty -LiteralPath $key -Name $name -ErrorAction SilentlyContinue
            } else {
                Set-ItemProperty -LiteralPath $key -Name $name -Value $original.$name
            }
        }
    }
}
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
    Test-SystemProxy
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
