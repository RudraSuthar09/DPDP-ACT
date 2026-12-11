<#
  .SYNOPSIS
    The ONE elevation-gated action the Gateway Setup app (gateway-app/) ever
    runs. Installed to {app} (Program Files, writable only by
    Administrators). Started via Start-Process -Verb RunAs, so every
    invocation is a UAC consent the user sees.

  .DESCRIPTION
    Actions:
      pair        queue a pairing code + workspace URL for the service
      add-source  queue one data source (may contain a database password)
      authorize-folder  queue one folder the administrator approved (no secret)
      remove      ask the service to de-enrol and clear its credential
      restart     restart the service
      set-vault   set the ONE local compliance vault folder: create it and its
                  fixed sub-folders, then lock it down (vault-acl.ps1):
                  SYSTEM + Administrators full, the service account Modify,
                  the signed-in Windows user who asked (the owner of the
                  request file) Modify -- nobody else; 03_Backups service +
                  Administrators only. Then restart

    Security properties:
      - Self-locating: the install directory is derived from this script's
        own path, never taken from the caller, so a caller cannot point it
        at a different node.exe or script.
      - Secrets never appear on any command line (visible to process
        listings and to Windows process-creation auditing). They arrive in
        a request file in the CALLER's temp directory (owner-only ACL),
        whose name must match dpdp-gw-request-<32 hex>.json, which must not
        be a link, must be <= 64 KiB, and which is overwritten and deleted
        as soon as it has been read. The secret is then handed to
        cli-pair.js on stdin.
      - It writes only through agent/dist/cli-pair.js, which validates
        everything with the same code the service uses. It never decrypts
        anything: the service account encrypted the credentials, and this
        process runs as the consenting administrator, a different account.
      - The outcome (ok / error text, never a secret) is written to
        dpdp-gw-result-<same hex>.json beside the request, because an
        elevated process's stdout cannot be captured by its non-elevated
        caller.
#>
#Requires -RunAsAdministrator
param(
  [Parameter(Mandatory = $true)]
  [ValidateSet('pair', 'add-source', 'authorize-folder', 'remove', 'restart', 'set-vault')]
  [string]$Action,

  [Parameter(Mandatory = $true)]
  [string]$RequestFile
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$ServiceName = 'DPDPGatewayAgent'
$InstallDir = Split-Path -Parent $PSCommandPath
$NodeExe = Join-Path $InstallDir 'runtime\node.exe'
$CliScript = Join-Path $InstallDir 'agent\dist\cli-pair.js'
$Utf8 = New-Object System.Text.UTF8Encoding($false)
$ResultFile = $null
$RequestOwnerSid = $null
. (Join-Path $InstallDir 'vault-acl.ps1')

function Write-Result([bool]$Ok, [string]$ErrorText) {
  if (-not $ResultFile) { return }
  $payload = if ($Ok) { @{ ok = $true } } else { @{ ok = $false; error = $ErrorText } }
  [System.IO.File]::WriteAllText($ResultFile, (ConvertTo-Json $payload -Compress), $Utf8)
}

function Read-RequestFile([string]$Path) {
  $leaf = Split-Path -Leaf $Path
  if ($leaf -notmatch '^dpdp-gw-request-([0-9a-f]{32})\.json$') {
    throw 'The request file name was rejected.'
  }
  $id = $Matches[1]
  $item = Get-Item -LiteralPath $Path -Force
  if ($item.PSIsContainer) { throw 'The request file is a directory.' }
  if ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { throw 'The request file must not be a link.' }
  if ($item.Length -gt 65536) { throw 'The request file is too large.' }

  $script:ResultFile = Join-Path $item.DirectoryName "dpdp-gw-result-$id.json"
  # Who asked: the (non-elevated) Setup app wrote this file as the signed-in
  # user, so its owner is that user even when UAC elevated another account.
  try {
    $script:RequestOwnerSid = (Get-Acl -LiteralPath $item.FullName).GetOwner([System.Security.Principal.SecurityIdentifier]).Value
  } catch {
    $script:RequestOwnerSid = $null
  }
  try {
    return [System.IO.File]::ReadAllText($item.FullName, $Utf8)
  } finally {
    try { [System.IO.File]::WriteAllBytes($item.FullName, (New-Object byte[] ([int]$item.Length))) } catch {}
    Remove-Item -LiteralPath $item.FullName -Force -ErrorAction SilentlyContinue
  }
}

function Invoke-Cli([string]$CliAction, [string]$StdinText) {
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $NodeExe
  # Constant arguments only -- no caller data is ever placed here.
  $psi.Arguments = "`"$CliScript`" $CliAction" + $(if ($null -ne $StdinText) { ' --stdin' } else { '' })
  $psi.WorkingDirectory = $InstallDir
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.RedirectStandardInput = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.StandardOutputEncoding = $Utf8
  $psi.StandardErrorEncoding = $Utf8

  $proc = [System.Diagnostics.Process]::Start($psi)
  # Write raw UTF-8 bytes to the BASE stream and close THAT: closing the
  # StreamWriter wrapper would flush its encoding preamble (a BOM) after our
  # bytes.
  $stdin = $proc.StandardInput.BaseStream
  if ($null -ne $StdinText) {
    $bytes = $Utf8.GetBytes($StdinText)
    $stdin.Write($bytes, 0, $bytes.Length)
    $stdin.Flush()
  }
  $stdin.Close()
  $stdout = $proc.StandardOutput.ReadToEnd()
  $stderr = $proc.StandardError.ReadToEnd()
  $proc.WaitForExit()

  $line = (($stdout, $stderr) -join "`n").Trim().Split("`n") | Where-Object { $_.Trim().StartsWith('{') } | Select-Object -Last 1
  $parsed = $null
  if ($line) { try { $parsed = $line | ConvertFrom-Json } catch {} }
  if ($proc.ExitCode -ne 0 -or -not $parsed -or -not $parsed.ok) {
    if ($parsed -and $parsed.PSObject.Properties['error']) { throw [string]$parsed.error }
    throw "The Gateway configuration step failed (exit $($proc.ExitCode))."
  }
  return $parsed
}

<# The agent's local /health URL (config.json bindPort/bindHost; default
   127.0.0.1:7071) -- the same rule install-service.ps1 uses. #>
function Get-AgentHealthUrl([string]$ConfigFile) {
  $hostName = '127.0.0.1'; $port = 7071
  if (Test-Path -LiteralPath $ConfigFile -PathType Leaf) {
    try {
      $c = Get-Content -Raw -LiteralPath $ConfigFile | ConvertFrom-Json
      if ($c.PSObject.Properties['bindPort'] -and [int]$c.bindPort -gt 0) { $port = [int]$c.bindPort }
      if ($c.PSObject.Properties['bindHost'] -and $c.bindHost -and @('0.0.0.0', '::', '[::]') -notcontains [string]$c.bindHost) { $hostName = [string]$c.bindHost }
    } catch {}
  }
  return "http://${hostName}:$port/health"
}

<# After a vault change and restart: waits until the (new) agent process
   reports the vault configured, WRITTEN to (a real file write) and its backup
   key usable. Throws the reason otherwise -- never reports success on a vault
   the service cannot use. #>
function Wait-VaultReady([string]$ConfigFile, [int]$TimeoutSeconds) {
  $url = Get-AgentHealthUrl $ConfigFile
  $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
  $last = $null
  do {
    try {
      $h = Invoke-RestMethod -UseBasicParsing -Uri $url -TimeoutSec 3
      $v = $h.gateway.vault
      if ($v) {
        $last = $v
        if ($v.PSObject.Properties['ready'] -and $v.ready -eq $true) { return }
        if ($v.writable -eq $false) { throw "The Gateway service could not write to this folder (Windows refused access for NT SERVICE\$ServiceName)." }
        if ($v.PSObject.Properties['backupKeyReady'] -and $v.backupKeyReady -eq $false) { throw 'The Gateway could not load its backup encryption key.' }
      }
    } catch [System.Net.WebException] {
      # not listening yet
    }
    Start-Sleep -Milliseconds 750
  } while ((Get-Date) -lt $deadline)
  if ($null -eq $last) { throw "The Gateway service did not answer at $url after the restart." }
  throw 'The Gateway did not report the vault as ready in time.'
}

function Restart-Gateway {
  $svc = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
  if (-not $svc) { throw "The '$ServiceName' service is not installed. Reinstall DPDP Gateway." }
  Restart-Service -Name $ServiceName -Force
  $svc.WaitForStatus('Running', [TimeSpan]::FromSeconds(30))
}

try {
  foreach ($required in @($NodeExe, $CliScript)) {
    if (-not (Test-Path -LiteralPath $required -PathType Leaf)) { throw "A Gateway file is missing ($required). Reinstall DPDP Gateway." }
  }

  $requestText = Read-RequestFile $RequestFile

  switch ($Action) {
    'pair'       { Invoke-Cli 'pair' $requestText | Out-Null; Restart-Gateway }
    'add-source' { Invoke-Cli 'add-source' $requestText | Out-Null; Restart-Gateway }
    'authorize-folder' { Invoke-Cli 'authorize-folder' $requestText | Out-Null; Restart-Gateway }
    'remove'     { Invoke-Cli 'remove' $null | Out-Null; Restart-Gateway }
    'restart'    { Restart-Gateway }
    'set-vault'  {
      # Order matters (0.2.2): the new folder is validated, created and
      # secured BEFORE config.json names it, and the change only counts once
      # the restarted service has proved it can write there. Any failure after
      # saving puts the previous config.json back byte-for-byte and restarts
      # the service on it. Nothing in either folder is moved or deleted.
      # 1. Validate the path and create the final-layout folders (no config).
      $prep = Invoke-Cli 'prepare-vault' $requestText
      $vaultRoot = ([string]$prep.vaultRoot).TrimEnd('\', '/')
      $configFile = [string]$prep.configFilePath
      $previousVault = if ($prep.PSObject.Properties['previousVaultRoot'] -and $prep.previousVaultRoot) { [string]$prep.previousVaultRoot } else { $null }
      if (-not (Test-Path -LiteralPath $vaultRoot -PathType Container)) { throw 'The vault folder could not be created.' }
      # 2. Permissions: service, owner, SYSTEM, Administrators (repairs files
      #    an older Gateway left without an Administrators entry).
      $owner = Resolve-VaultOwnerSid $RequestOwnerSid
      if (-not $owner) { $owner = Get-ConsoleUserSid }
      Set-DpdpVaultAcl -VaultRoot $vaultRoot -ServiceName $ServiceName -OwnerSids @($owner | Where-Object { $_ })
      # 3. Save, restart, and require the service to report the vault ready.
      $previousConfig = if (Test-Path -LiteralPath $configFile -PathType Leaf) { [System.IO.File]::ReadAllBytes($configFile) } else { $null }
      Invoke-Cli 'set-vault' $requestText | Out-Null
      try {
        Restart-Gateway
        Wait-VaultReady $configFile 90
      } catch {
        $reason = [string]$_.Exception.Message
        if ($null -ne $previousConfig) { [System.IO.File]::WriteAllBytes($configFile, $previousConfig) }
        else { Remove-Item -LiteralPath $configFile -Force -ErrorAction SilentlyContinue }
        try { Restart-Gateway } catch {}
        $kept = if ($previousVault) { "The previous vault folder ($previousVault) is still in use." } else { 'No vault folder is set.' }
        throw "The Gateway could not use $vaultRoot -- $reason $kept"
      }
    }
  }

  Write-Result $true $null
  exit 0
} catch {
  Write-Result $false ([string]$_.Exception.Message)
  exit 1
} finally {
  if (Get-Variable -Name requestText -ErrorAction SilentlyContinue) { $requestText = $null }
}
