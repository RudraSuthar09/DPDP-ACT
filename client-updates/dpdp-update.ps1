<#
  .SYNOPSIS
    DPDP client update applier -- the ONLY privileged step of the unified
    update system. Installed beside the app that uses it, in Program Files
    (admin-only):
      DPDP Platform: {app}\client-updates\dpdp-update.ps1
      DPDP Gateway:  {app}\gateway-app\client-updates\dpdp-update.ps1
    Started by the app through ONE UAC prompt (Start-Process -Verb RunAs).

  .DESCRIPTION
    It trusts nothing the calling app computed. From the request file it
    takes only: the signed release manifest (re-verified here with the public
    key installed beside this script), which components to update, the paths
    of the downloaded packages, and the caller's process id. Then it:
      1. verifies the manifest signature, channel, expiry and sequence
         (replay protection: %ProgramData%\DPDP Updates\state.json);
      2. refuses anything not installed, not newer (no downgrade), or with an
         unmet compatibility requirement;
      3. checks free disk space;
      4. copies each package into an admin-only staging folder and checks
         its size, SHA-256 (and Authenticode signer, when the release
         declares one) THERE;
      5. waits for the calling app to close if its own files are replaced;
      6. per component, in dependency order: backs up the program folder and
         its uninstall registry entry, runs the component's own installer
         in place (same AppId: an upgrade, never a fresh install), and
         checks health (Gateway: service running, new version, SAME device
         enrollment, reconnection); on failure restores the backup when the
         release says that is safe.
    Persistent state is never part of a backup or restore: the Gateway's
    %ProgramData%\DPDP Gateway (credentials, keys, config, pending work), the
    vault, and the desktop app's per-user profile (sign-in, settings) are
    outside the program folders and are not touched.

    Logs (%ProgramData%\DPDP Updates\logs) contain versions, hashes, step
    names and exit codes only -- no paths under a user profile, no customer
    data, no credentials.
#>
#Requires -RunAsAdministrator
param(
  [Parameter(Mandatory = $true)]
  [string]$RequestFile
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$TrustDir = $PSScriptRoot
. (Join-Path $TrustDir 'dpdp-update-lib.ps1')

$ProgramFilesRoot = [Environment]::GetFolderPath('ProgramFiles')
$StateDir = Join-Path $env:ProgramData 'DPDP Updates'
$Stamp = [DateTime]::UtcNow.ToString('yyyyMMdd-HHmmss')
$LogFile = $null

function Write-UpdateLog([string]$Line) {
  if (-not $script:LogFile) { return }
  try { [System.IO.File]::AppendAllText($script:LogFile, "$([DateTime]::UtcNow.ToString('o')) $Line`r`n") } catch {}
}

function Get-UninstallKeyPath([string]$Component, $Catalog) {
  return "SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\$($Catalog.$Component.appId)_is1"
}

function Open-Hklm64 {
  return [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::LocalMachine, [Microsoft.Win32.RegistryView]::Registry64)
}

function Get-RegistryValue([string]$Component, [string]$Name) {
  $base = Open-Hklm64
  try {
    $k = $base.OpenSubKey((Get-UninstallKeyPath $Component $Catalog))
    if (-not $k) { return $null }
    try { return [string]$k.GetValue($Name) } finally { $k.Dispose() }
  } finally { $base.Dispose() }
}

function Get-InstallDir([string]$Component) {
  $loc = Get-RegistryValue $Component 'InstallLocation'
  if (-not $loc) { return $null }
  $full = [System.IO.Path]::GetFullPath($loc.TrimEnd('\'))
  # Only a folder directly under Program Files is ever backed up/restored.
  if ((Split-Path -Parent $full) -ne $ProgramFilesRoot) { throw 'UPDATE_INSTALL_LOCATION_UNEXPECTED' }
  return $full
}

function Get-GatewayHealth {
  $svc = Get-Service -Name $Catalog.gateway.serviceName -ErrorAction SilentlyContinue
  if (-not $svc -or $svc.Status -ne 'Running') { return $null }
  try {
    $h = Invoke-RestMethod -Uri 'http://127.0.0.1:7071/health' -TimeoutSec 3 -UseBasicParsing
  } catch { return $null }
  $g = Get-DpdpProp $h 'gateway'
  return [pscustomobject]@{
    version = [string](Get-DpdpProp $h 'agentVersion')
    enrolled = [bool](Get-DpdpProp $g 'enrolled')
    deviceId = [string](Get-DpdpProp $g 'deviceId')
    heartbeat = [string](Get-DpdpProp $g 'heartbeat')
  }
}

function Get-DesktopHealth {
  $dir = Get-InstallDir 'desktop'
  if (-not $dir) { return $null }
  $pkg = Join-Path $dir 'app\package.json'
  if (-not (Test-Path -LiteralPath (Join-Path $dir 'electron\electron.exe')) -or -not (Test-Path -LiteralPath $pkg)) { return $null }
  return [pscustomobject]@{ version = [string](Read-DpdpJsonFile $pkg).version }
}

function Protect-AdminOnlyDirectory([string]$Dir) {
  $item = Get-Item -LiteralPath $Dir -Force
  if ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { throw 'UPDATE_STATE_DIR_IS_LINK' }
  # A standard user could have pre-created the folder: take ownership, drop
  # inherited and explicit grants, then SYSTEM + Administrators only.
  foreach ($a in @(@($Dir, '/setowner', '*S-1-5-32-544', '/T', '/C', '/Q'), @($Dir, '/inheritance:r', '/Q'), @($Dir, '/grant:r', '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F', '/Q'))) {
    $null = & icacls.exe @a 2>&1
    if ($LASTEXITCODE -ne 0) { throw "UPDATE_STATE_DIR_ACL ($LASTEXITCODE)" }
  }
  if (Get-ChildItem -LiteralPath $Dir -Force -ErrorAction SilentlyContinue) {
    $null = & icacls.exe "$Dir\*" /reset /T /C /Q 2>&1
  }
}

$mutex = New-Object System.Threading.Mutex($false, 'Global\DPDPClientUpdate')
$haveMutex = $false
try {
  if ((Split-Path -Parent (Split-Path -Parent $TrustDir)) -notlike "$ProgramFilesRoot*") { throw 'The update applier must run from its installed location.' }
  $Catalog = Read-DpdpJsonFile (Join-Path $TrustDir 'components.json')

  if (-not (Test-Path -LiteralPath $StateDir)) { New-Item -ItemType Directory -Path $StateDir | Out-Null }
  Protect-AdminOnlyDirectory $StateDir
  $logs = Join-Path $StateDir 'logs'
  if (-not (Test-Path -LiteralPath $logs)) { New-Item -ItemType Directory -Path $logs | Out-Null }
  $LogFile = Join-Path $logs "update-$Stamp.log"
  Get-ChildItem -LiteralPath $logs -Filter '*.log' | Sort-Object LastWriteTime -Descending | Select-Object -Skip 40 | Remove-Item -Force -ErrorAction SilentlyContinue

  $haveMutex = $mutex.WaitOne(0)
  if (-not $haveMutex) { throw 'Another DPDP update is already running.' }

  $installDirs = @{}
  foreach ($n in $Catalog.PSObject.Properties.Name) { $installDirs[$n] = Get-InstallDir $n }

  $ctx = @{
    TrustDir = $TrustDir
    StateDir = $StateDir
    NowUtc = [DateTime]::UtcNow
    InstallDirs = $installDirs
    HealthTimeoutSeconds = 90
    ReconnectTimeoutSeconds = 90
    Log = { param($line) Write-UpdateLog $line }
    GetInstalledVersion = { param($c) $v = Get-RegistryValue $c 'DisplayVersion'; if ($v) { $v } else { $null } }
    GetHealth = { param($c) if ($c -eq 'gateway') { Get-GatewayHealth } else { Get-DesktopHealth } }
    StopService = {
      param($c)
      $name = $Catalog.$c.serviceName
      $svc = Get-Service -Name $name -ErrorAction SilentlyContinue
      if ($svc -and $svc.Status -ne 'Stopped') {
        # The agent finishes an in-flight vault write before it exits (its
        # stop handler waits for the current delivery tick).
        Stop-Service -Name $name -Force
        $svc.WaitForStatus('Stopped', [TimeSpan]::FromSeconds(60))
      }
    }
    StartService = {
      param($c)
      $name = $Catalog.$c.serviceName
      Start-Service -Name $name
      (Get-Service -Name $name).WaitForStatus('Running', [TimeSpan]::FromSeconds(60))
    }
    RunInstaller = {
      param($c, $exe, $logFile)
      $quiet = if ($c -eq 'desktop') { '/SILENT' } else { '/VERYSILENT' }
      $argsLine = "$quiet /SUPPRESSMSGBOXES /NORESTART /SP- /CLOSEAPPLICATIONS /LOG=`"$logFile`""
      $p = Start-Process -FilePath $exe -ArgumentList $argsLine -Wait -PassThru
      $p.ExitCode
    }
    ExportRegistry = {
      param($c, $file)
      $null = & reg.exe export "HKLM\$(Get-UninstallKeyPath $c $Catalog)" $file /y /reg:64 2>&1
      if ($LASTEXITCODE -ne 0) { throw 'UPDATE_REGISTRY_BACKUP_FAILED' }
    }
    ImportRegistry = {
      param($c, $file)
      $null = & reg.exe import $file /reg:64 2>&1
      if ($LASTEXITCODE -ne 0) { throw 'UPDATE_REGISTRY_RESTORE_FAILED' }
    }
    WaitForExit = {
      param($procId, $seconds)
      $p = Get-Process -Id $procId -ErrorAction SilentlyContinue
      if (-not $p) { return $true }
      $p.WaitForExit($seconds * 1000)
    }
    ProtectDirectory = { param($d) Protect-AdminOnlyDirectory $d }
    FreeBytes = { param($d) (New-Object System.IO.DriveInfo ([System.IO.Path]::GetPathRoot($d))).AvailableFreeSpace }
  }

  $result = Invoke-DpdpUpdate -RequestFile $RequestFile -Ctx $ctx
  if ($result.state -eq 'done') { exit 0 } else { exit 1 }
} catch {
  Write-UpdateLog "applier error: $($_.Exception.Message)"
  # A status file the app can read, when the request could be identified.
  if ((Split-Path -Leaf $RequestFile) -match '^dpdp-update-request-([0-9a-f]{32})\.json$') {
    Write-DpdpStatus (Join-Path (Split-Path -Parent $RequestFile) "dpdp-update-status-$($Matches[1]).json") 'failed' 'The update could not be started. Nothing was changed.' $null $null
  }
  exit 1
} finally {
  if ($haveMutex) { $mutex.ReleaseMutex() }
  $mutex.Dispose()
}
