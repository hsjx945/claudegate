param(
  [string]$Version
)

$ErrorActionPreference = "Stop"

$RootDir = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$AppVersion = (Get-Content -Raw -Encoding UTF8 (Join-Path $RootDir "package.json") | ConvertFrom-Json).version
if ($AppVersion -notmatch '^\d+\.\d+\.\d+$') { throw "Invalid app version" }
if (!$Version) { $Version = $AppVersion }
$StageDir = Join-Path $RootDir "build\win\DevDock"
$EngineDir = Join-Path $StageDir "engine"
$RuntimeDir = Join-Path $StageDir "runtime"
$ZipPath = Join-Path $RootDir "build\DevDock-$Version-windows-x64.zip"

Write-Host "1) Building TypeScript engine..."
Push-Location $RootDir
try {
  npm run build
  if ($LASTEXITCODE -ne 0) { throw "npm run build failed" }
} finally {
  Pop-Location
}

Write-Host "2) Preparing staging directory $StageDir..."
if (Test-Path $StageDir) { Remove-Item -Recurse -Force $StageDir }
New-Item -ItemType Directory -Force -Path $StageDir, $EngineDir, $RuntimeDir | Out-Null

Write-Host "3) Generating DevDock.ico..."
$IcoPath = Join-Path $RootDir "build\win\DevDock.ico"
Add-Type -AssemblyName System.Drawing
$bmp = New-Object System.Drawing.Bitmap 64, 64
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
$g.Clear([System.Drawing.Color]::Transparent)
$pts = [System.Drawing.Point[]]@(
  (New-Object System.Drawing.Point 32, 4),
  (New-Object System.Drawing.Point 56, 14),
  (New-Object System.Drawing.Point 54, 34),
  (New-Object System.Drawing.Point 32, 58),
  (New-Object System.Drawing.Point 10, 34),
  (New-Object System.Drawing.Point 8, 14)
)
$path = New-Object System.Drawing.Drawing2D.GraphicsPath
$path.AddPolygon($pts)
$brush = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(15, 23, 42))
$g.FillPath($brush, $path)
$pen = New-Object System.Drawing.Pen ([System.Drawing.Color]::FromArgb(56, 189, 248)), 3
$g.DrawPath($pen, $path)
$dotBrush = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(16, 185, 129))
$g.FillEllipse($dotBrush, 22, 22, 20, 20)
$g.Dispose()
$icon = [System.Drawing.Icon]::FromHandle($bmp.GetHicon())
$fs = New-Object System.IO.FileStream($IcoPath, [System.IO.FileMode]::Create)
$icon.Save($fs)
$fs.Close()
$bmp.Dispose()

Write-Host "4) Compiling native Windows Tray executable (DevDock.exe)..."
$csc = "$env:SystemRoot\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
if (-not (Test-Path $csc)) {
  throw "C# compiler not found at $csc"
}
# Pin WebView2 and validate the NuGet archive before consuming the WinForms SDK.
$sdkZip = Join-Path $RootDir 'build\webview2.zip'
$sdk = Join-Path $RootDir 'build\win\sdk-1.0.2903.40'
if (!(Test-Path $sdkZip)) {
  Invoke-WebRequest -UseBasicParsing 'https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/1.0.2903.40/microsoft.web.webview2.1.0.2903.40.nupkg' -OutFile $sdkZip
}
if ((Get-FileHash $sdkZip).Hash -ne 'EF128016DD1E51C59178C827ED5B8AA3322C57AFA8675D930F8109505542AD74') { throw 'WebView2 SDK hash mismatch' }
Expand-Archive -LiteralPath $sdkZip -DestinationPath $sdk -Force
$core = Join-Path $sdk 'lib\net462\Microsoft.Web.WebView2.Core.dll'
$forms = Join-Path $sdk 'lib\net462\Microsoft.Web.WebView2.WinForms.dll'
Copy-Item -LiteralPath $core,$forms,(Join-Path $sdk 'runtimes\win-x64\native\WebView2Loader.dll') -Destination $StageDir
foreach ($doc in 'LICENSE','NOTICE') { Copy-Item (Join-Path $sdk "$doc.txt") (Join-Path $StageDir "WebView2-$doc.txt") }
$exeOut = Join-Path $StageDir "DevDock.exe"
$versionFile = Join-Path $RootDir "build\win\Version.cs"
@"
[assembly: System.Reflection.AssemblyVersion("$AppVersion.0")]
[assembly: System.Reflection.AssemblyFileVersion("$AppVersion.0")]
[assembly: System.Reflection.AssemblyInformationalVersion("$AppVersion")]
"@ | Set-Content -Encoding UTF8 -LiteralPath $versionFile
& $csc /nologo /codepage:65001 /target:winexe /platform:x64 /optimize+ "/reference:$core" "/reference:$forms" "/win32icon:$IcoPath" `
  /reference:System.Windows.Forms.dll,System.Drawing.dll,System.Web.Extensions.dll,System.Security.dll `
  "/out:$exeOut" $versionFile `
  (Join-Path $RootDir "windows\ClaudeGateTray.cs") (Join-Path $RootDir "windows\CodexAccounts.cs") (Join-Path $RootDir "windows\Workspace.cs") (Join-Path $RootDir "windows\Usage.cs") `
  (Join-Path $RootDir "windows\Automation.cs") (Join-Path $RootDir "windows\Cloud.cs") (Join-Path $RootDir "windows\MacLayout.cs")
if ($LASTEXITCODE -ne 0) { throw "csc.exe compilation failed" }
if ((Get-Item $exeOut).VersionInfo.ProductVersion -ne $AppVersion) { throw "Incorrect Windows product version" }

Write-Host "5) Copying engine & bundling portable node.exe..."
New-Item -ItemType Directory -Force -Path (Join-Path $EngineDir "dist") | Out-Null
Copy-Item -Recurse (Join-Path $RootDir "dist\src") (Join-Path $EngineDir "dist\src")
Copy-Item -Recurse (Join-Path $RootDir "public") (Join-Path $EngineDir "public")
Copy-Item (Join-Path $RootDir "windows\sync.mjs") (Join-Path $EngineDir "sync.mjs")
Copy-Item (Join-Path $RootDir "package.json") (Join-Path $EngineDir "package.json")
Copy-Item (Join-Path $RootDir "windows\README.txt") (Join-Path $StageDir "README.txt")
Copy-Item (Join-Path $RootDir "LICENSE") (Join-Path $StageDir "LICENSE.txt")

$nodeSrc = (Get-Command node.exe).Source
Copy-Item $nodeSrc (Join-Path $RuntimeDir "node.exe")
& (Join-Path $RuntimeDir "node.exe") -e "import('node:sqlite').then(() => console.log('SQLITE_OK'))"
if ($LASTEXITCODE -ne 0) { throw "Portable node.exe node:sqlite verification failed" }

Write-Host "6) Creating Windows release archive $ZipPath..."
if (Test-Path $ZipPath) { Remove-Item -Force $ZipPath }
Compress-Archive -Path "$StageDir\*" -DestinationPath $ZipPath -CompressionLevel Optimal
Write-Host "Built $ZipPath"
