$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot

Write-Host 'Installing frontend and native dependencies...' -ForegroundColor Cyan
npm install
if ($LASTEXITCODE -ne 0) { throw 'npm install failed.' }

Write-Host 'Building TouchlessMed web assets...' -ForegroundColor Cyan
npm run build
if ($LASTEXITCODE -ne 0) { throw 'npm run build failed.' }

if (-not (Test-Path '.\android')) {
  Write-Host 'Creating the Capacitor Android project...' -ForegroundColor Cyan
  npx cap add android
  if ($LASTEXITCODE -ne 0) { throw 'npx cap add android failed.' }
}

$manifestPath = Join-Path $PSScriptRoot 'android\app\src\main\AndroidManifest.xml'
if (-not (Test-Path $manifestPath)) { throw "Android manifest not found: $manifestPath" }
[xml]$manifest = Get-Content -Raw $manifestPath
$root = $manifest.DocumentElement
$androidNs = 'http://schemas.android.com/apk/res/android'
$permissions = @(
  'android.permission.CAMERA',
  'android.permission.RECORD_AUDIO',
  'android.permission.MODIFY_AUDIO_SETTINGS',
  'android.permission.INTERNET'
)
foreach ($permission in $permissions) {
  $exists = $false
  foreach ($node in $root.SelectNodes('uses-permission')) {
    if ($node.GetAttribute('name', $androidNs) -eq $permission) { $exists = $true; break }
  }
  if (-not $exists) {
    $node = $manifest.CreateElement('uses-permission')
    $node.SetAttribute('name', $androidNs, $permission)
    [void]$root.InsertBefore($node, $root.FirstChild)
  }
}
$manifest.Save($manifestPath)

Write-Host 'Syncing Capacitor Android plugins and assets...' -ForegroundColor Cyan
npx cap sync android
if ($LASTEXITCODE -ne 0) { throw 'npx cap sync android failed.' }

Write-Host ''
Write-Host 'Android project prepared. Open it in Android Studio with:' -ForegroundColor Green
Write-Host '  npx cap open android'
