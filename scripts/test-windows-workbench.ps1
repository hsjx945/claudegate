param(
  [Parameter(Mandatory=$true)][string]$ZipPath,
  [switch]$WithWebView,
  [switch]$WithCodex
)
$ErrorActionPreference='Stop'
$root=(Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$zip=(Resolve-Path -LiteralPath $ZipPath).Path
$folder=Join-Path $root ('build\verify-'+[guid]::NewGuid().ToString('N'))
Push-Location $root
try {
  Expand-Archive -LiteralPath $zip -DestinationPath $folder
  $compiler=Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
  $probe=Join-Path $folder Probe.exe
  & $compiler /nologo /codepage:65001 /target:exe /main:Probe "/reference:$folder\Microsoft.Web.WebView2.Core.dll" "/reference:$folder\Microsoft.Web.WebView2.WinForms.dll" /reference:System.Windows.Forms.dll,System.Drawing.dll,System.Web.Extensions.dll,System.Security.dll "/out:$probe" windows\*.cs tests\WindowsAccounts.cs tests\WindowsWorkbench.cs
  if ($LASTEXITCODE -ne 0) { throw "Could not build native tests" }
  $options=@('--worker','--layout')
  if ($WithCodex) { $options+='--cli' }
  if ($WithWebView) { $options+='--web' }
  & $probe @options
  if ($LASTEXITCODE -ne 0) { throw "Workbench tests failed" }
  foreach($relative in @('DevDock.exe','engine\sync.mjs','README.txt','Microsoft.Web.WebView2.Core.dll','Microsoft.Web.WebView2.WinForms.dll','WebView2Loader.dll')) {
    if ((Get-FileHash (Join-Path $folder $relative)).Hash -ne (Get-FileHash (Join-Path 'build\win\DevDock' $relative)).Hash) {
      throw "Archive mismatch: $relative"
    }
  }
  Write-Host 'PASS: packaged workbench'
} finally {
  Pop-Location
}
