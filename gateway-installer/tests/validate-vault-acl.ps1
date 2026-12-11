<#
  .SYNOPSIS
    Non-elevated validation of service\vault-acl.ps1 on a temp folder (no
    admin rights; never touches a real vault). Repeatable.

  .DESCRIPTION
    Builds a vault with the permissions an OLDER Gateway left (inherited from
    %TEMP% + Users:Read on the vault + Users:Modify on the exports folder),
    applies Set-DpdpVaultAcl, then checks the resulting ACLs and REAL access
    from this (non-elevated) process:
      1. owner = this user: workbook/documents/exports readable+writable,
         03_Backups NOT readable (not even listable);
      2. owner = nobody: this user (a non-admin, unelevated account, i.e. an
         "other Windows user" as far as the vault is concerned) is refused
         everything.
    The service account must exist (the installed Gateway's
    NT SERVICE\DPDPGatewayAgent; pass -ServiceName for another service).
#>
param([string]$ServiceName = 'DPDPGatewayAgent')
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

. (Join-Path $PSScriptRoot '..\service\vault-acl.ps1')
$me = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$work = Join-Path ([System.IO.Path]::GetTempPath()) ("dpdp-vault-acl-" + [guid]::NewGuid().ToString('N'))
$failures = 0
function Check([bool]$Cond, [string]$What) {
  if ($Cond) { Write-Host "  PASS $What" } else { Write-Host "  FAIL $What"; $script:failures += 1 }
}
function Can([scriptblock]$Action) { try { & $Action | Out-Null; return $true } catch { return $false } }
function Sids([string]$Path, [switch]$InheritedOnly) {
  (Get-Acl -LiteralPath $Path).Access |
    Where-Object { -not $InheritedOnly -or $_.IsInherited } |
    ForEach-Object { $_.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value }
}
function New-OldVault([string]$Root) {
  foreach ($d in @('01_Registers\Consent\Customers\Asha_Verma__CR-7K3M9QXA', '02_Exports', '03_Backups\Consent', '04_System')) {
    New-Item -ItemType Directory -Force -Path (Join-Path $Root $d) | Out-Null
  }
  Set-Content -LiteralPath (Join-Path $Root '01_Registers\Consent\Consent_Register.xlsx') -Value 'workbook'
  Set-Content -LiteralPath (Join-Path $Root '01_Registers\Consent\Customers\Asha_Verma__CR-7K3M9QXA\stay_billing__ID.png') -Value 'doc'
  Set-Content -LiteralPath (Join-Path $Root '02_Exports\export.csv') -Value 'export'
  Set-Content -LiteralPath (Join-Path $Root '03_Backups\Consent\Consent_Register_20261211-000000000.xlsx.enc') -Value 'backup'
  # What older versions granted:
  & icacls.exe $Root /grant '*S-1-5-32-545:(OI)(CI)RX' /Q | Out-Null
  & icacls.exe (Join-Path $Root '02_Exports') /grant '*S-1-5-32-545:(OI)(CI)M' /Q | Out-Null
}

try {
  & sc.exe showsid $ServiceName | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "Service $ServiceName is not installed here; pass -ServiceName." }
  Write-Host "vault-acl.ps1 validation (work dir: $work)"

  # --- 1. owner = this user -------------------------------------------------------
  $v1 = Join-Path $work 'owner\DPDP_Vault'
  New-OldVault $v1
  Check (@(Sids $v1) -contains 'S-1-5-32-545') 'before: the old vault lets Users read it'
  Set-DpdpVaultAcl -VaultRoot $v1 -ServiceName $ServiceName -OwnerSids @($me)

  $root = @(Sids $v1)
  Check (@(Sids $v1 -InheritedOnly).Count -eq 0) 'vault root inherits nothing (drive/parent permissions cut off)'
  Check (-not ($root | Where-Object { $_ -in @('S-1-5-32-545', 'S-1-5-11', 'S-1-1-0', 'S-1-5-4') })) 'no Users / Authenticated Users / Everyone / INTERACTIVE on the vault'
  Check (($root -contains 'S-1-5-18') -and ($root -contains 'S-1-5-32-544') -and ($root -contains $me)) 'SYSTEM, Administrators and the owner are granted'
  Check (@($root | Where-Object { $_ -like 'S-1-5-80-*' }).Count -eq 1) 'the Gateway service account is granted'
  $exp = @((Get-Acl (Join-Path $v1 '02_Exports')).Access | Where-Object { -not $_.IsInherited })
  Check ($exp.Count -eq 0) 'the old explicit Users:Modify on the exports folder is gone'
  $bk = @(Sids (Join-Path $v1 '03_Backups'))
  Check (-not ($bk -contains $me) -and -not ($bk -contains 'S-1-5-32-545')) '03_Backups: no owner, no Users'

  Check (Can { Get-Content -LiteralPath (Join-Path $v1 '01_Registers\Consent\Consent_Register.xlsx') }) 'owner can open the workbook'
  Check (Can { Add-Content -LiteralPath (Join-Path $v1 '02_Exports\export.csv') -Value 'more' }) 'owner can write exports'
  Check (Can { Get-Content -LiteralPath (Join-Path $v1 '01_Registers\Consent\Customers\Asha_Verma__CR-7K3M9QXA\stay_billing__ID.png') }) 'owner can open customer documents'
  Check (-not (Can { Get-ChildItem -LiteralPath (Join-Path $v1 '03_Backups\Consent') })) 'owner (non-elevated) cannot even list 03_Backups'
  Check (-not (Can { Get-Content -LiteralPath (Join-Path $v1 '03_Backups\Consent\Consent_Register_20261211-000000000.xlsx.enc') })) 'owner cannot read a backup'

  # Re-applying keeps a second owner granted earlier. (The real helper runs
  # elevated and can traverse 03_Backups; this non-elevated test first gives
  # itself access back, as it does for cleanup.)
  & icacls.exe (Join-Path $v1 '03_Backups') /grant "*${me}:(OI)(CI)F" /Q | Out-Null
  Set-DpdpVaultAcl -VaultRoot $v1 -ServiceName $ServiceName -OwnerSids @()
  Check (@(Sids $v1) -contains $me) 're-applying (e.g. on upgrade) keeps owners granted earlier'

  # --- 2. this user is NOT an owner -> refused everything ------------------------
  $v2 = Join-Path $work 'other\DPDP_Vault'
  New-OldVault $v2
  Check (Can { Get-Content -LiteralPath (Join-Path $v2 '01_Registers\Consent\Consent_Register.xlsx') }) 'before: any local user could read the workbook'
  # Secure it, then drop this user's own grant: from here on this process is
  # just "another Windows user" (non-admin, unelevated). (The elevated helper
  # can apply an owner-less ACL in one go; a non-elevated test cannot.)
  Set-DpdpVaultAcl -VaultRoot $v2 -ServiceName $ServiceName -OwnerSids @($me)
  & icacls.exe $v2 /remove:g "*$me" /Q | Out-Null
  Check (-not (@(Sids $v2) -contains $me)) 'this user is no longer granted'
  Check (-not (Can { Get-Content -LiteralPath (Join-Path $v2 '01_Registers\Consent\Consent_Register.xlsx') })) 'another Windows user cannot read the workbook'
  Check (-not (Can { Get-ChildItem -LiteralPath (Join-Path $v2 '01_Registers\Consent\Customers') })) 'another Windows user cannot list customer folders'
  Check (-not (Can { Get-Content -LiteralPath (Join-Path $v2 '02_Exports\export.csv') })) 'another Windows user cannot read exports'
  Check (-not (Can { Set-Content -LiteralPath (Join-Path $v2 'planted.txt') -Value 'x' })) 'another Windows user cannot write into the vault'

  # Refusals.
  Check (-not (Can { Set-DpdpVaultAcl -VaultRoot ([System.IO.Path]::GetPathRoot($work)) -ServiceName $ServiceName })) 'refuses a whole drive'
  Check ((Resolve-VaultOwnerSid 'S-1-5-32-545') -eq $null -and (Resolve-VaultOwnerSid 'S-1-5-18') -eq $null) 'groups/SYSTEM are never added as an owner'
} finally {
  # Take this user's access back (we are still the folders' owner) and clean up.
  foreach ($v in @((Join-Path $work 'owner\DPDP_Vault'), (Join-Path $work 'other\DPDP_Vault'))) {
    if (Test-Path -LiteralPath $v) {
      & icacls.exe $v /grant "*${me}:(OI)(CI)F" /Q | Out-Null
      $b = Join-Path $v '03_Backups'
      if (Test-Path -LiteralPath $b) { & icacls.exe $b /grant "*${me}:(OI)(CI)F" /Q | Out-Null }
    }
  }
  Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
  if (Test-Path -LiteralPath $work) { Write-Host "  NOTE could not remove $work" }
}
Write-Host "RESULT failures=$failures"
if ($failures -gt 0) { exit 1 }
