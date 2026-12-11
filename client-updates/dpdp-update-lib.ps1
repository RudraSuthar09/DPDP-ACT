<#
  .SYNOPSIS
    Function library of the DPDP client update applier (dot-sourced by
    dpdp-update.ps1). Every machine-specific operation (registry, services,
    installers, health probes, directory ACLs) is passed in through a
    context hashtable, so the whole flow is testable non-elevated against a
    throwaway install root (client-updates\tests\validate-applier.ps1). The
    production context is built ONLY by dpdp-update.ps1, from fixed paths.

    Keep this file ASCII (Windows PowerShell 5.1 reads BOM-less files as ANSI).
#>

Set-StrictMode -Version Latest

$script:DpdpVersionRe = '^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$'
$script:DpdpPackageFileRe = '^packages/([a-z]+)/(\d+\.\d+\.\d+)/([A-Za-z0-9][A-Za-z0-9._-]{0,120}\.exe)$'
$script:DpdpUtf8 = New-Object System.Text.UTF8Encoding($false)

function ConvertFrom-DpdpBase64Url([string]$Text) {
  $s = $Text.Replace('-', '+').Replace('_', '/')
  switch ($s.Length % 4) { 2 { $s += '==' } 3 { $s += '=' } }
  return [Convert]::FromBase64String($s)
}

function Compare-DpdpVersion([string]$A, [string]$B) {
  if ($A -notmatch $script:DpdpVersionRe) { throw "UPDATE_VERSION_INVALID" }
  $pa = @([int]$Matches[1], [int]$Matches[2], [int]$Matches[3])
  if ($B -notmatch $script:DpdpVersionRe) { throw "UPDATE_VERSION_INVALID" }
  $pb = @([int]$Matches[1], [int]$Matches[2], [int]$Matches[3])
  for ($i = 0; $i -lt 3; $i++) {
    if ($pa[$i] -ne $pb[$i]) { if ($pa[$i] -lt $pb[$i]) { return -1 } else { return 1 } }
  }
  return 0
}

function Read-DpdpJsonFile([string]$Path) {
  return ([System.IO.File]::ReadAllText($Path, $script:DpdpUtf8).TrimStart([char]0xFEFF) | ConvertFrom-Json)
}

function Get-DpdpProp($Object, [string]$Name) {
  if ($null -eq $Object) { return $null }
  $p = $Object.PSObject.Properties[$Name]
  if ($p) { return $p.Value } else { return $null }
}

<#
  Verifies the signed envelope with the public key shipped beside the
  applier (Program Files: admin-only) and returns the parsed payload.
#>
function Test-DpdpManifest {
  param([string]$EnvelopeText, [string]$TrustDir, [DateTime]$NowUtc, [long]$MinSequence)
  if ($EnvelopeText.Length -gt 262144) { throw 'UPDATE_MANIFEST_INVALID' }
  $key = Read-DpdpJsonFile (Join-Path $TrustDir 'release-public-key.json')
  $config = Read-DpdpJsonFile (Join-Path $TrustDir 'release-config.json')
  $catalog = Read-DpdpJsonFile (Join-Path $TrustDir 'components.json')
  $envelope = $EnvelopeText | ConvertFrom-Json
  if ((Get-DpdpProp $envelope 'format') -ne 'dpdp-signed-manifest-1' -or (Get-DpdpProp $envelope 'algorithm') -ne 'RS256') { throw 'UPDATE_MANIFEST_INVALID' }
  if ((Get-DpdpProp $envelope 'keyId') -ne $key.keyId) { throw 'UPDATE_MANIFEST_UNKNOWN_KEY' }

  $payload = [Convert]::FromBase64String([string]$envelope.payload)
  $signature = [Convert]::FromBase64String([string]$envelope.signature)
  Add-Type -AssemblyName System.Core
  $rsa = New-Object System.Security.Cryptography.RSACng
  try {
    $params = New-Object System.Security.Cryptography.RSAParameters
    $params.Modulus = ConvertFrom-DpdpBase64Url $key.n
    $params.Exponent = ConvertFrom-DpdpBase64Url $key.e
    $rsa.ImportParameters($params)
    if ($rsa.KeySize -lt 3072) { throw 'UPDATE_TRUST_KEY_TOO_SMALL' }
    $ok = $rsa.VerifyData($payload, $signature, [System.Security.Cryptography.HashAlgorithmName]::SHA256, [System.Security.Cryptography.RSASignaturePadding]::Pkcs1)
  } finally {
    $rsa.Dispose()
  }
  if (-not $ok) { throw 'UPDATE_MANIFEST_SIGNATURE_INVALID' }

  $m = $script:DpdpUtf8.GetString($payload) | ConvertFrom-Json
  if ((Get-DpdpProp $m 'schema') -ne 1 -or (Get-DpdpProp $m 'product') -ne 'dpdp-client') { throw 'UPDATE_MANIFEST_INVALID' }
  if ((Get-DpdpProp $m 'channel') -ne $config.channel) { throw 'UPDATE_MANIFEST_INVALID' }
  $seq = Get-DpdpProp $m 'sequence'
  if (-not ($seq -is [int] -or $seq -is [long]) -or $seq -lt 1) { throw 'UPDATE_MANIFEST_INVALID' }
  if ($seq -lt $MinSequence) { throw 'UPDATE_MANIFEST_REPLAYED' }
  $expires = [DateTimeOffset]::Parse([string](Get-DpdpProp $m 'expiresAt'), [Globalization.CultureInfo]::InvariantCulture).UtcDateTime
  if ($NowUtc -gt $expires) { throw 'UPDATE_MANIFEST_EXPIRED' }

  foreach ($prop in $m.components.PSObject.Properties) {
    $name = $prop.Name
    $c = $prop.Value
    if (-not $catalog.PSObject.Properties[$name]) { throw 'UPDATE_MANIFEST_INVALID' }
    if ([string]$c.version -notmatch $script:DpdpVersionRe -or [string]$c.minimumVersion -notmatch $script:DpdpVersionRe) { throw 'UPDATE_MANIFEST_INVALID' }
    if ([string]$c.package.file -notmatch $script:DpdpPackageFileRe) { throw 'UPDATE_MANIFEST_INVALID' }
    if ($Matches[1] -ne $name -or $Matches[2] -ne $c.version) { throw 'UPDATE_MANIFEST_INVALID' }
    if ($Matches[3] -notmatch $catalog.$name.packagePattern) { throw 'UPDATE_MANIFEST_INVALID' }
    if ([string]$c.package.sha256 -notmatch '^[0-9a-f]{64}$') { throw 'UPDATE_MANIFEST_INVALID' }
    if ($c.rollback -ne 'safe' -and $c.rollback -ne 'unsafe') { throw 'UPDATE_MANIFEST_INVALID' }
  }
  return $m
}

function Read-DpdpUpdateState([string]$StateDir) {
  $file = Join-Path $StateDir 'state.json'
  if (Test-Path -LiteralPath $file) {
    try { return Read-DpdpJsonFile $file } catch {}
  }
  return [pscustomobject]@{ lastSequence = 0; history = @() }
}

function Save-DpdpUpdateState([string]$StateDir, $State) {
  $file = Join-Path $StateDir 'state.json'
  $tmp = "$file.tmp"
  [System.IO.File]::WriteAllText($tmp, ($State | ConvertTo-Json -Depth 6), $script:DpdpUtf8)
  Move-Item -LiteralPath $tmp -Destination $file -Force
}

<#
  The request file written by the (non-elevated) app in the user's own temp
  directory: dpdp-update-request-<32 hex>.json, not a link, <= 1 MiB. It is
  read once and deleted. Package paths must be regular files inside the
  sibling download folder dpdp-update-<same hex>. Returns the request plus
  the derived status-file path.
#>
function Read-DpdpUpdateRequest([string]$Path) {
  $leaf = Split-Path -Leaf $Path
  if ($leaf -notmatch '^dpdp-update-request-([0-9a-f]{32})\.json$') { throw 'UPDATE_REQUEST_REJECTED' }
  $id = $Matches[1]
  $item = Get-Item -LiteralPath $Path -Force
  if ($item.PSIsContainer -or ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -or $item.Length -gt 1048576) {
    throw 'UPDATE_REQUEST_REJECTED'
  }
  $dir = $item.DirectoryName
  try {
    $req = [System.IO.File]::ReadAllText($item.FullName, $script:DpdpUtf8) | ConvertFrom-Json
  } finally {
    Remove-Item -LiteralPath $item.FullName -Force -ErrorAction SilentlyContinue
  }
  $downloadDir = Join-Path $dir "dpdp-update-$id"
  $packages = @{}
  foreach ($prop in @($req.packages.PSObject.Properties)) {
    $p = [string]$prop.Value
    $full = [System.IO.Path]::GetFullPath($p)
    if ((Split-Path -Parent $full) -ne $downloadDir) { throw 'UPDATE_REQUEST_REJECTED' }
    $f = Get-Item -LiteralPath $full -Force
    if ($f.PSIsContainer -or ($f.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) { throw 'UPDATE_REQUEST_REJECTED' }
    $packages[$prop.Name] = $full
  }
  $components = @($req.components | ForEach-Object { [string]$_ })
  $callerPid = 0
  if ($req.PSObject.Properties['callerPid'] -and $req.callerPid -is [int]) { $callerPid = [int]$req.callerPid }
  $callerComponent = [string](Get-DpdpProp $req 'callerComponent')
  return [pscustomobject]@{
    Id = $id
    Envelope = [string]$req.envelope
    Components = $components
    Packages = $packages
    CallerPid = $callerPid
    CallerComponent = $callerComponent
    StatusPath = Join-Path $dir "dpdp-update-status-$id.json"
    DownloadDir = $downloadDir
  }
}

function Write-DpdpStatus([string]$Path, [string]$State, [string]$Message, $Results, [string]$Component) {
  if (-not $Path) { return }
  $o = [ordered]@{ state = $State; message = $Message; at = [DateTime]::UtcNow.ToString('o') }
  if ($Component) { $o.component = $Component }
  if ($Results) { $o.results = $Results }
  try { [System.IO.File]::WriteAllText($Path, ($o | ConvertTo-Json -Depth 5 -Compress), $script:DpdpUtf8) } catch {}
}

function Get-DpdpFileSha256([string]$Path) {
  $sha = [System.Security.Cryptography.SHA256]::Create()
  $fs = [System.IO.File]::OpenRead($Path)
  try { return (($sha.ComputeHash($fs) | ForEach-Object { $_.ToString('x2') }) -join '') } finally { $fs.Dispose(); $sha.Dispose() }
}

<#
  Copies one package into the admin-only staging folder and verifies it
  THERE (file name, size, SHA-256, and Authenticode when the manifest asks
  for it). Verifying the copy -- not the user-writable download -- closes the
  swap-after-check window.
#>
function Copy-DpdpVerifiedPackage {
  param([string]$Source, [string]$StagingDir, [string]$Component, $Entry, $Catalog)
  $name = Split-Path -Leaf $Entry.package.file
  if ($name -notmatch $Catalog.$Component.packagePattern) { throw 'UPDATE_PACKAGE_REJECTED' }
  $dest = Join-Path $StagingDir $name
  Copy-Item -LiteralPath $Source -Destination $dest -Force
  $len = (Get-Item -LiteralPath $dest).Length
  if ($len -ne [long]$Entry.package.size) { throw 'UPDATE_PACKAGE_SIZE_MISMATCH' }
  if ((Get-DpdpFileSha256 $dest) -ne [string]$Entry.package.sha256) { throw 'UPDATE_PACKAGE_HASH_MISMATCH' }
  $auth = Get-DpdpProp $Entry 'authenticode'
  if ($auth -and (Get-DpdpProp $auth 'thumbprint')) {
    $sig = Get-AuthenticodeSignature -LiteralPath $dest
    if ($sig.Status -ne 'Valid' -or -not $sig.SignerCertificate -or $sig.SignerCertificate.Thumbprint -ne ([string]$auth.thumbprint).ToUpperInvariant()) {
      throw 'UPDATE_PACKAGE_SIGNATURE_INVALID'
    }
  }
  return $dest
}

function Get-DpdpDirectorySize([string]$Path) {
  if (-not (Test-Path -LiteralPath $Path)) { return 0 }
  $sum = (Get-ChildItem -LiteralPath $Path -Recurse -Force -File -ErrorAction SilentlyContinue | Measure-Object -Property Length -Sum).Sum
  if ($sum) { return [long]$sum } else { return 0 }
}

function Invoke-DpdpRobocopy([string]$From, [string]$To) {
  $null = & robocopy.exe $From $To /MIR /R:2 /W:2 /NFL /NDL /NJH /NJS /NP /XJ
  if ($LASTEXITCODE -ge 8) { throw "UPDATE_COPY_FAILED ($LASTEXITCODE)" }
}

<#
  The whole update. $Ctx keys:
    TrustDir, StateDir, NowUtc, InstallDirs (@{component=dir}),
    GetInstalledVersion {param($component)}, RunInstaller {param($component,$exe,$logFile) -> exit code},
    StopService / StartService {param($component)}, GetHealth {param($component) -> object|null},
    ExportRegistry / ImportRegistry {param($component,$file)},
    WaitForExit {param($pid,$seconds) -> bool}, ProtectDirectory {param($dir)},
    FreeBytes {param($dir) -> long}, HealthTimeoutSeconds, ReconnectTimeoutSeconds, Log {param($line)}
  Returns the final status object (also written to the status file).
#>
function Invoke-DpdpUpdate {
  param([string]$RequestFile, [hashtable]$Ctx)
  $log = $Ctx.Log
  $req = $null
  $results = New-Object System.Collections.ArrayList
  $statusPath = $null
  $stagingDir = $null
  try {
    $req = Read-DpdpUpdateRequest $RequestFile
    $statusPath = $req.StatusPath
    Write-DpdpStatus $statusPath 'verifying' 'Checking the update.' $null $null

    foreach ($d in @($Ctx.StateDir, (Join-Path $Ctx.StateDir 'staging'), (Join-Path $Ctx.StateDir 'rollback'), (Join-Path $Ctx.StateDir 'logs'))) {
      if (-not (Test-Path -LiteralPath $d)) { New-Item -ItemType Directory -Path $d | Out-Null }
    }
    & $Ctx.ProtectDirectory $Ctx.StateDir

    $state = Read-DpdpUpdateState $Ctx.StateDir
    $manifest = Test-DpdpManifest -EnvelopeText $req.Envelope -TrustDir $Ctx.TrustDir -NowUtc $Ctx.NowUtc -MinSequence ([long]$state.lastSequence)
    $catalog = Read-DpdpJsonFile (Join-Path $Ctx.TrustDir 'components.json')
    & $log "manifest ok: sequence $($manifest.sequence), release $($manifest.release)"
    # Replay protection: remember the newest verified manifest at once.
    if ([long]$manifest.sequence -gt [long]$state.lastSequence) {
      $state.lastSequence = [long]$manifest.sequence
      Save-DpdpUpdateState $Ctx.StateDir $state
    }

    # Re-plan from scratch: never trust the caller's idea of what is newer.
    $wanted = @($req.Components | Select-Object -Unique)
    if ($wanted.Count -eq 0) { throw 'UPDATE_NOTHING_REQUESTED' }
    $installed = @{}
    foreach ($n in $catalog.PSObject.Properties.Name) { $installed[$n] = & $Ctx.GetInstalledVersion $n }
    foreach ($n in $wanted) {
      if (-not $catalog.PSObject.Properties[$n]) { throw 'UPDATE_REQUEST_REJECTED' }
      $entry = Get-DpdpProp $manifest.components $n
      if (-not $entry) { throw 'UPDATE_NOT_IN_RELEASE' }
      if (-not $installed[$n]) { throw 'UPDATE_COMPONENT_NOT_INSTALLED' }
      if ((Compare-DpdpVersion $entry.version $installed[$n]) -le 0) { throw 'UPDATE_DOWNGRADE_REFUSED' }
      if (-not $req.Packages.ContainsKey($n)) { throw 'UPDATE_REQUEST_REJECTED' }
      $requires = Get-DpdpProp $entry 'requires'
      if ($requires) {
        foreach ($dep in $requires.PSObject.Properties) {
          if ($installed[$dep.Name] -and (Compare-DpdpVersion $installed[$dep.Name] $dep.Value) -lt 0 -and ($wanted -notcontains $dep.Name)) {
            throw 'UPDATE_DEPENDENCY_MISSING'
          }
        }
      }
    }
    $ordered = @($catalog.PSObject.Properties | Sort-Object { $_.Value.order } | ForEach-Object { $_.Name } | Where-Object { $wanted -contains $_ })

    # Disk space: packages twice (download + staging) + a full backup of each
    # component's program folder + 200 MB margin.
    $need = 200MB
    foreach ($n in $ordered) { $need += 2 * [long](Get-DpdpProp $manifest.components $n).package.size + (Get-DpdpDirectorySize $Ctx.InstallDirs[$n]) }
    if ((& $Ctx.FreeBytes $Ctx.StateDir) -lt $need) { throw 'UPDATE_DISK_SPACE' }

    $stagingDir = Join-Path (Join-Path $Ctx.StateDir 'staging') $req.Id
    New-Item -ItemType Directory -Path $stagingDir -Force | Out-Null
    & $Ctx.ProtectDirectory $stagingDir
    $staged = @{}
    foreach ($n in $ordered) {
      $staged[$n] = Copy-DpdpVerifiedPackage -Source $req.Packages[$n] -StagingDir $stagingDir -Component $n -Entry (Get-DpdpProp $manifest.components $n) -Catalog $catalog
      & $log "package verified: $n $((Get-DpdpProp $manifest.components $n).version) sha256 $((Get-DpdpProp $manifest.components $n).package.sha256)"
    }

    # The app that asked closes itself when it sees this state, if the update
    # replaces its own files.
    if ($req.CallerPid -gt 0 -and $ordered -contains $req.CallerComponent) {
      Write-DpdpStatus $statusPath 'waiting-for-app' 'Closing the app to update it.' $null $null
      if (-not (& $Ctx.WaitForExit $req.CallerPid 120)) { throw 'UPDATE_APP_STILL_OPEN' }
    }

    foreach ($n in $ordered) {
      $entry = Get-DpdpProp $manifest.components $n
      $r = [ordered]@{ component = $n; from = $installed[$n]; to = $entry.version; outcome = 'pending'; rolledBack = $false; reconnected = $null }
      [void]$results.Add($r)
      Write-DpdpStatus $statusPath 'installing' "Installing $($catalog.$n.displayName) $($entry.version)." $results $n

      $before = & $Ctx.GetHealth $n
      $rollbackDir = Join-Path (Join-Path $Ctx.StateDir 'rollback') $n
      $backupOk = $false
      try {
        if (Test-Path -LiteralPath $rollbackDir) { Remove-Item -LiteralPath $rollbackDir -Recurse -Force }
        New-Item -ItemType Directory -Path (Join-Path $rollbackDir 'files') -Force | Out-Null
        if ($catalog.$n.serviceName) { & $Ctx.StopService $n }
        Invoke-DpdpRobocopy $Ctx.InstallDirs[$n] (Join-Path $rollbackDir 'files')
        & $Ctx.ExportRegistry $n (Join-Path $rollbackDir 'uninstall-key.reg')
        $backupOk = $true
        & $log "backup taken: $n $($installed[$n])"

        $stamp = [DateTime]::UtcNow.ToString('yyyyMMdd-HHmmss')
        $code = & $Ctx.RunInstaller $n $staged[$n] (Join-Path (Join-Path $Ctx.StateDir 'logs') "$n-setup-$stamp.log")
        & $log "installer exit code: $n $code"
        if ($code -ne 0) { throw "UPDATE_INSTALLER_FAILED ($code)" }

        Write-DpdpStatus $statusPath 'checking' "Checking $($catalog.$n.displayName)." $results $n
        $check = Test-DpdpComponentHealth -Component $n -Target $entry.version -Before $before -Ctx $Ctx
        $r.reconnected = $check.Reconnected
        $r.outcome = 'updated'
        & $log "health ok: $n $($entry.version) reconnected=$($check.Reconnected)"
      } catch {
        $reason = [string]$_.Exception.Message
        & $log "update failed: $n $reason"
        $r.outcome = 'failed'
        $r.error = $reason
        if ($backupOk -and $entry.rollback -eq 'safe') {
          Write-DpdpStatus $statusPath 'rolling-back' "Restoring the previous $($catalog.$n.displayName)." $results $n
          try {
            if ($catalog.$n.serviceName) { & $Ctx.StopService $n }
            Invoke-DpdpRobocopy (Join-Path $rollbackDir 'files') $Ctx.InstallDirs[$n]
            & $Ctx.ImportRegistry $n (Join-Path $rollbackDir 'uninstall-key.reg')
            if ($catalog.$n.serviceName) { & $Ctx.StartService $n }
            $null = Test-DpdpComponentHealth -Component $n -Target $installed[$n] -Before $before -Ctx $Ctx
            $r.rolledBack = $true
            & $log "rolled back: $n -> $($installed[$n])"
          } catch {
            $r.rollbackError = [string]$_.Exception.Message
            & $log "ROLLBACK FAILED: $n $($r.rollbackError)"
          }
        } elseif ($backupOk) {
          $r.rollbackError = 'This release cannot be rolled back automatically.'
          if ($catalog.$n.serviceName) { try { & $Ctx.StartService $n } catch {} }
        } elseif ($catalog.$n.serviceName) {
          try { & $Ctx.StartService $n } catch {}
        }
        throw "UPDATE_COMPONENT_FAILED:$n"
      }
      # Success: the backup is no longer needed.
      Remove-Item -LiteralPath $rollbackDir -Recurse -Force -ErrorAction SilentlyContinue
    }

    $state.history = @(@($state.history) + @([pscustomobject]@{ at = [DateTime]::UtcNow.ToString('o'); sequence = $manifest.sequence; release = $manifest.release; results = @($results | ForEach-Object { "$($_.component) $($_.from)->$($_.to) $($_.outcome)" }) }) | Select-Object -Last 20)
    Save-DpdpUpdateState $Ctx.StateDir $state
    $final = @{ state = 'done'; message = 'The update was installed.'; results = $results }
    Write-DpdpStatus $statusPath 'done' 'The update was installed.' $results $null
    return $final
  } catch {
    $msg = [string]$_.Exception.Message
    & $log "update stopped: $msg"
    $state2 = if ($results.Count -gt 0 -and @($results | Where-Object { $_.rolledBack }).Count -gt 0) { 'rolled-back' } else { 'failed' }
    $friendly = ConvertTo-DpdpFriendlyMessage $msg
    Write-DpdpStatus $statusPath $state2 $friendly $results $null
    return @{ state = $state2; message = $friendly; code = $msg; results = $results }
  } finally {
    if ($stagingDir -and (Test-Path -LiteralPath $stagingDir)) { Remove-Item -LiteralPath $stagingDir -Recurse -Force -ErrorAction SilentlyContinue }
    if ($req -and (Test-Path -LiteralPath $req.DownloadDir)) { Remove-Item -LiteralPath $req.DownloadDir -Recurse -Force -ErrorAction SilentlyContinue }
  }
}

<#
  Gateway: the service runs, reports the target version, and keeps the SAME
  enrollment (device id) it had before; reconnection is waited for and
  reported, but a slow network alone does not roll back an update.
  Desktop: the installed version is the target.
#>
function Test-DpdpComponentHealth {
  param([string]$Component, [string]$Target, $Before, [hashtable]$Ctx)
  $deadline = [DateTime]::UtcNow.AddSeconds($Ctx.HealthTimeoutSeconds)
  $h = $null
  do {
    $h = & $Ctx.GetHealth $Component
    if ($h -and $h.version -eq $Target) { break }
    Start-Sleep -Milliseconds 500
  } while ([DateTime]::UtcNow -lt $deadline)
  if (-not $h -or $h.version -ne $Target) { throw 'UPDATE_HEALTH_CHECK_FAILED' }
  if ((& $Ctx.GetInstalledVersion $Component) -ne $Target) { throw 'UPDATE_HEALTH_CHECK_FAILED' }
  $reconnected = $null
  if ($Before -and (Get-DpdpProp $Before 'enrolled')) {
    if (-not (Get-DpdpProp $h 'enrolled') -or (Get-DpdpProp $h 'deviceId') -ne (Get-DpdpProp $Before 'deviceId')) { throw 'UPDATE_ENROLLMENT_LOST' }
    $reconnected = $false
    $deadline = [DateTime]::UtcNow.AddSeconds($Ctx.ReconnectTimeoutSeconds)
    do {
      if ((Get-DpdpProp $h 'heartbeat') -eq 'connected') { $reconnected = $true; break }
      Start-Sleep -Milliseconds 500
      $h = & $Ctx.GetHealth $Component
    } while ($h -and [DateTime]::UtcNow -lt $deadline)
  }
  return [pscustomobject]@{ Reconnected = $reconnected }
}

function ConvertTo-DpdpFriendlyMessage([string]$Code) {
  switch -Regex ($Code) {
    'SIGNATURE_INVALID|UNKNOWN_KEY' { return 'The update was rejected: its release information is not signed by DPDP. Nothing was changed.' }
    'HASH_MISMATCH|SIZE_MISMATCH|PACKAGE_REJECTED|PACKAGE_SIGNATURE' { return 'The update was rejected: the downloaded file did not match the published release. Nothing was changed.' }
    'REPLAYED|DOWNGRADE' { return 'The update was rejected because it is older than what this computer already has. Nothing was changed.' }
    'EXPIRED' { return 'The release information has expired. Check for updates again later. Nothing was changed.' }
    'DISK_SPACE' { return 'There is not enough free disk space for the update. Nothing was changed.' }
    'APP_STILL_OPEN' { return 'The app did not close, so the update was not installed. Nothing was changed.' }
    'COMPONENT_FAILED' { return 'The update could not be completed. See the details below.' }
    default { return 'The update could not be installed. Nothing was changed.' }
  }
}
