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

<# Enables SeTakeOwnershipPrivilege in THIS (elevated) process and sets the
   owner of one file or folder to BUILTIN\Administrators. An administrator
   holds that privilege but Windows keeps it disabled until a program turns it
   on -- the same thing takeown.exe does, without takeown's language-specific
   Y/N prompt. Used only for items an administrator cannot otherwise change. #>
function Enable-VaultTakeOwnership {
  if (-not ('DpdpVaultPrivilege' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class DpdpVaultPrivilege {
  [StructLayout(LayoutKind.Sequential, Pack = 4)]
  struct LUID_AND_ATTRIBUTES { public long Luid; public int Attributes; }
  [StructLayout(LayoutKind.Sequential, Pack = 4)]
  struct TOKEN_PRIVILEGES { public int Count; public LUID_AND_ATTRIBUTES Privilege; }
  [DllImport("advapi32.dll", SetLastError = true)]
  static extern bool OpenProcessToken(IntPtr process, int access, out IntPtr token);
  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool LookupPrivilegeValue(string system, string name, out long luid);
  [DllImport("advapi32.dll", SetLastError = true)]
  static extern bool AdjustTokenPrivileges(IntPtr token, bool disableAll, ref TOKEN_PRIVILEGES state, int len, IntPtr prev, IntPtr retLen);
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  public static void Enable(string name) {
    IntPtr token;
    if (!OpenProcessToken(GetCurrentProcess(), 0x0028, out token)) throw new System.ComponentModel.Win32Exception();
    try {
      TOKEN_PRIVILEGES tp = new TOKEN_PRIVILEGES();
      tp.Count = 1;
      if (!LookupPrivilegeValue(null, name, out tp.Privilege.Luid)) throw new System.ComponentModel.Win32Exception();
      tp.Privilege.Attributes = 2; // SE_PRIVILEGE_ENABLED
      if (!AdjustTokenPrivileges(token, false, ref tp, 0, IntPtr.Zero, IntPtr.Zero)) throw new System.ComponentModel.Win32Exception();
      if (Marshal.GetLastWin32Error() != 0) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error()); // ERROR_NOT_ALL_ASSIGNED
    } finally { CloseHandle(token); }
  }
}
'@
  }
  [DpdpVaultPrivilege]::Enable('SeTakeOwnershipPrivilege')
}

function Set-VaultItemOwnerToAdmins([System.IO.FileSystemInfo]$Item) {
  $admins = New-Object System.Security.Principal.SecurityIdentifier($script:SidAdmins)
  if ($Item -is [System.IO.DirectoryInfo]) {
    $sec = New-Object System.Security.AccessControl.DirectorySecurity
    $sec.SetOwner($admins)
    [System.IO.Directory]::SetAccessControl($Item.FullName, $sec)
  } else {
    $sec = New-Object System.Security.AccessControl.FileSecurity
    $sec.SetOwner($admins)
    [System.IO.File]::SetAccessControl($Item.FullName, $sec)
  }
}

<# Makes everything inside $Dir inherit from $Dir (dropping explicit/stale
   entries). Normally one `icacls /reset /T`. If Windows refuses some items --
   files a previous Gateway version created as the service account in a
   folder whose permissions did not include Administrators (the old layout's
   01_consent_records\consent_events.jsonl, for example), which even an
   elevated administrator may not re-permission -- Administrators take
   ownership of the items inside $Dir (top-down, so every folder becomes
   listable before its contents are visited) and the reset is repeated. Data
   is never read, moved or deleted; only owner and permissions change. #>
function Reset-VaultChildren([string]$Dir) {
  if (-not (Get-ChildItem -LiteralPath $Dir -Force -ErrorAction SilentlyContinue)) { return }
  $first = & icacls.exe "$Dir\*" /reset /T /C /Q 2>&1
  if ($LASTEXITCODE -eq 0) { return }

  Enable-VaultTakeOwnership
  $queue = New-Object System.Collections.Generic.Queue[System.IO.FileSystemInfo]
  foreach ($c in (Get-Item -LiteralPath $Dir -Force).GetFileSystemInfos()) { $queue.Enqueue($c) }
  $failed = @()
  while ($queue.Count -gt 0) {
    $item = $queue.Dequeue()
    if ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { throw "Refusing to continue: $($item.FullName) is a link/junction." }
    try {
      Set-VaultItemOwnerToAdmins $item
      if ($item -is [System.IO.DirectoryInfo]) {
        # Inherit from the (already fixed) parent so its contents can be listed.
        $null = & icacls.exe $item.FullName /reset /Q 2>&1
        foreach ($c in $item.GetFileSystemInfos()) { $queue.Enqueue($c) }
      }
    } catch {
      $failed += "$($item.FullName): $($_.Exception.Message)"
    }
  }
  $second = & icacls.exe "$Dir\*" /reset /T /C /Q 2>&1
  if ($LASTEXITCODE -ne 0 -or $failed.Count -gt 0) {
    $detail = @($failed) + @($second | Where-Object { $_ -match ':' -and $_ -notmatch '^\s*Successfully' })
    throw "Could not set permissions inside the vault folder even after taking ownership: $(($detail | Select-Object -First 5) -join ' ; ')"
  }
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
    foreach ($child in Get-ChildItem -LiteralPath $VaultRoot -Recurse -Force -ErrorAction SilentlyContinue) {
      if ($child.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { throw "Refusing to continue: $($child.FullName) is a link/junction." }
    }
    Reset-VaultChildren $VaultRoot
  }

  # 3. 03_Backups: SYSTEM, Administrators and the service only.
  $backups = Join-Path $VaultRoot '03_Backups'
  if (-not (Test-Path -LiteralPath $backups -PathType Container)) { New-Item -ItemType Directory -Path $backups | Out-Null }
  Invoke-VaultIcacls @($backups, '/inheritance:r', '/Q')
  Invoke-VaultIcacls @($backups, '/grant:r', "*${SidSystem}:(OI)(CI)F", "*${SidAdmins}:(OI)(CI)F", "${service}:(OI)(CI)M", '/Q')
  Reset-VaultChildren $backups
}
