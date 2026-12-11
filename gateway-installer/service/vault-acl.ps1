<#
  .SYNOPSIS
    Access control for the local compliance vault folder. Dot-sourced (from
    {app}, writable only by Administrators) by elevated-helper.ps1 (set-vault)
    and install-service.ps1 (re-applied on install/upgrade). Runs elevated.

  .DESCRIPTION
    The vault holds customer personal data (Consent_Register.xlsx, customer
    documents). Only these may open it:
      SYSTEM, Administrators              Full control
      NT SERVICE\DPDPGatewayAgent         Modify   (the Gateway writes it)
      the business owner account(s)       Modify   (Excel, documents, exports)
    Everything else is removed:
      - inherited permissions (a folder on a data drive otherwise inherits
        "Authenticated Users: Modify" from the drive root), and
      - any explicit Users / Authenticated Users / Everyone entry (older
        Gateway versions granted Users read on the whole vault).
    03_Backups (encrypted workbook backups, rollback archives) is narrower:
    SYSTEM, Administrators and the service only -- the owner never needs it.
    Owner accounts already granted (e.g. by running set-vault from a second
    Windows account) are kept.
#>

$script:SidSystem = 'S-1-5-18'
$script:SidAdmins = 'S-1-5-32-544'
# Removed from the vault: Users, Authenticated Users, Everyone, INTERACTIVE.
$script:BroadSids = @('S-1-5-32-545', 'S-1-5-11', 'S-1-1-0', 'S-1-5-4')

function Invoke-VaultIcacls([string[]]$Arguments) {
  $out = & icacls.exe @Arguments 2>&1
  if ($LASTEXITCODE -ne 0) { throw "Could not set permissions on the vault folder (icacls $($Arguments[1])): $($out -join ' ')" }
}

<# The SID of an account that may use the vault, or $null for one that must
   not be added as an "owner" (SYSTEM, Administrators group, broad groups). #>
function Resolve-VaultOwnerSid([string]$Sid) {
  if (-not $Sid) { return $null }
  if ($Sid -notmatch '^S-1-5-21-\d+-\d+-\d+-\d+$') { return $null } # a real local/domain user only
  return $Sid
}

<# The account signed in at the console (the person running the installer),
   as a SID; $null when nobody is (e.g. a remote session). #>
function Get-ConsoleUserSid {
  try {
    $name = (Get-CimInstance -ClassName Win32_ComputerSystem).UserName
    if (-not $name) { return $null }
    $sid = (New-Object System.Security.Principal.NTAccount($name)).Translate([System.Security.Principal.SecurityIdentifier]).Value
    return Resolve-VaultOwnerSid $sid
  } catch {
    return $null
  }
}

function Set-DpdpVaultAcl {
  param(
    [Parameter(Mandatory = $true)][string]$VaultRoot,
    [Parameter(Mandatory = $true)][string]$ServiceName,
    [string[]]$OwnerSids = @()
  )
  $VaultRoot = $VaultRoot.TrimEnd('\', '/')
  $item = Get-Item -LiteralPath $VaultRoot -Force
  if (-not $item.PSIsContainer) { throw 'The vault path is not a folder.' }
  if ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { throw 'Refusing to secure a vault folder that is a link/junction.' }
  if ([System.IO.Path]::GetPathRoot($item.FullName).TrimEnd('\') -eq $item.FullName.TrimEnd('\')) { throw 'Refusing to secure a whole drive as the vault.' }

  $service = "NT SERVICE\${ServiceName}"
  $grants = @("*${SidSystem}:(OI)(CI)F", "*${SidAdmins}:(OI)(CI)F", "${service}:(OI)(CI)M")
  foreach ($sid in $OwnerSids) {
    $ok = Resolve-VaultOwnerSid $sid
    if ($ok) { $grants += "*${ok}:(OI)(CI)M" }
  }

  # 1. Stop inheriting (keeping nothing inherited), grant the allowed accounts.
  Invoke-VaultIcacls @($VaultRoot, '/inheritance:r', '/Q')
  Invoke-VaultIcacls (@($VaultRoot, '/grant:r') + $grants + @('/Q'))
  foreach ($sid in $BroadSids) { Invoke-VaultIcacls @($VaultRoot, '/remove:g', "*$sid", '/Q') }

  # 2. Everything inside inherits from the root only (drops old explicit grants
  #    such as the Users:Modify older versions put on the exports folder).
  if (Get-ChildItem -LiteralPath $VaultRoot -Force -ErrorAction SilentlyContinue) {
    foreach ($child in Get-ChildItem -LiteralPath $VaultRoot -Recurse -Force) {
      if ($child.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { throw "Refusing to continue: $($child.FullName) is a link/junction." }
    }
    Invoke-VaultIcacls @("$VaultRoot\*", '/reset', '/T', '/C', '/Q')
  }

  # 3. 03_Backups: SYSTEM, Administrators and the service only.
  $backups = Join-Path $VaultRoot '03_Backups'
  if (-not (Test-Path -LiteralPath $backups -PathType Container)) { New-Item -ItemType Directory -Path $backups | Out-Null }
  Invoke-VaultIcacls @($backups, '/inheritance:r', '/Q')
  Invoke-VaultIcacls @($backups, '/grant:r', "*${SidSystem}:(OI)(CI)F", "*${SidAdmins}:(OI)(CI)F", "${service}:(OI)(CI)M", '/Q')
  if (Get-ChildItem -LiteralPath $backups -Force -ErrorAction SilentlyContinue) {
    Invoke-VaultIcacls @("$backups\*", '/reset', '/T', '/C', '/Q')
  }
}
