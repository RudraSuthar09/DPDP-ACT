<#
  .SYNOPSIS
    Stages the shared update manager into an app's staging folder:
      <OutDir>\client-updates\  (update-core.js, update-controller.js,
      electron-updates.js, components.json, release-config.json,
      release-public-key.json, dpdp-update.ps1, dpdp-update-lib.ps1)
    Called by desktop\scripts\package.ps1 and gateway-app\scripts\package.ps1,
    so both apps ship the SAME update manager.

  .PARAMETER RequireProductionKey
    Fail unless release-public-key.json is the production key (the release
    workflow passes this). Without it, a TEST key is allowed with a warning:
    such a build can only install updates signed with the test key.
#>
param(
  [Parameter(Mandatory = $true)][string]$OutDir,
  [switch]$RequireProductionKey
)
$ErrorActionPreference = 'Stop'
$Src = Resolve-Path (Join-Path $PSScriptRoot '..')
$Dest = Join-Path $OutDir 'client-updates'
$files = @('update-core.js', 'update-controller.js', 'electron-updates.js', 'components.json', 'release-config.json', 'release-public-key.json', 'dpdp-update.ps1', 'dpdp-update-lib.ps1')

Remove-Item $Dest -Recurse -Force -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force -Path $Dest | Out-Null
foreach ($f in $files) { Copy-Item (Join-Path $Src $f) (Join-Path $Dest $f) -Force }

$key = Get-Content -Raw (Join-Path $Dest 'release-public-key.json') | ConvertFrom-Json
if ($key.PSObject.Properties['d'] -or $key.PSObject.Properties['p']) { throw 'release-public-key.json contains PRIVATE key material. Refusing to stage it.' }
if ($key.kty -ne 'RSA' -or -not $key.n -or -not $key.keyId) { throw 'release-public-key.json is not a valid RSA public key.' }
if ($key.purpose -ne 'production') {
  if ($RequireProductionKey) { throw "release-public-key.json is a '$($key.purpose)' key (keyId $($key.keyId)). A release build needs the production public key." }
  Write-Warning "Update signing key '$($key.keyId)' is a TEST key: this build accepts only test-signed updates. Do not distribute it."
}
foreach ($ps in @('dpdp-update.ps1', 'dpdp-update-lib.ps1')) {
  $bytes = [IO.File]::ReadAllBytes((Join-Path $Dest $ps))
  if (@($bytes | Where-Object { $_ -gt 127 }).Count -gt 0) { throw "$ps must be ASCII (Windows PowerShell 5.1 reads BOM-less files as ANSI)." }
}
Write-Host "Update manager staged in $Dest (signing key $($key.keyId), $($key.purpose))."
