<#
  .SYNOPSIS
    REAL Windows test of "choose a compliance vault folder" with the PACKAGED
    Gateway (gateway-installer\build\staging), end to end, in isolation.

  .DESCRIPTION
    Run it NON-elevated; it asks for ONE UAC approval and then:
      - installs the staged agent as a separate test service
        (DPDPGatewayVaultTest, its own config/state folders, port 17191,
        no workspace connection) -- the real DPDPGatewayAgent, its config
        and its vault are never touched;
      - drives the REAL packaged elevated-helper.ps1 'set-vault' (copied with
        only the service name changed) through these scenarios:
          S1 new folder with spaces on C:
          S2 the field failure: an older vault on another drive whose
             01_consent_records\consent_events.jsonl is owned by the service
             with no Administrators entry. The PREVIOUS vault-acl.ps1 (from
             294cc35, -PreviousAclRef) is first shown to fail on an identical copy with
             "Access is denied"; then the fixed helper must succeed, keep the
             file's content, and not delete the old layout
          S3 switching back to the S1 vault (existing data untouched)
          S4 refusal BEFORE saving (a file instead of a folder): config.json
             unchanged, service still ready
          S5 failure AFTER saving (backup key made unreadable): the previous
             config.json restored byte-for-byte, the error shown
          S6 service restart afterwards: still ready
      - pauses while the NON-elevated part checks owner access as the
        signed-in user (write registers, no access to 03_Backups);
      - removes the test service and every folder it created.
    Results: <WorkDir>\results.txt. Exit 0 only if every check passed.

    powershell -NoProfile -ExecutionPolicy Bypass -File gateway-installer\tests\validate-vault-selection-elevated.ps1
#>
param(
  [ValidateSet('driver', 'elevated')][string]$Mode = 'driver',
  [string]$WorkDir,
  [string]$StagingDir = (Join-Path $PSScriptRoot '..\build\staging'),
  [string]$SecondDrive = 'E:',
  # The last commit whose vault-acl.ps1 still had the "Access is denied" bug.
  [string]$PreviousAclRef = '294cc35'
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2.0

$TestService = 'DPDPGatewayVaultTest'
$Port = 17191
$Utf8 = New-Object System.Text.UTF8Encoding($false)

function Write-Line([string]$Text) {
  Write-Host $Text
  if ($WorkDir) { [System.IO.File]::AppendAllText((Join-Path $WorkDir 'results.txt'), $Text + "`r`n", $Utf8) }
}
$script:passed = 0; $script:failed = 0
function Check([string]$Name, [scriptblock]$Test) {
  try {
    if (& $Test) { $script:passed++; Write-Line "  PASS  $Name" } else { $script:failed++; Write-Line "  FAIL  $Name" }
  } catch { $script:failed++; Write-Line "  FAIL  $Name -- $($_.Exception.Message)" }
}

# ============================================================================
# Non-elevated driver
# ============================================================================
if ($Mode -eq 'driver') {
  $StagingDir = (Resolve-Path $StagingDir).Path
  foreach ($f in @('runtime\node.exe', 'agent\dist\index.js', 'agent\dist\cli-pair.js', 'DPDPGatewayAgent.exe', 'DPDPGatewayAgent.xml', 'elevated-helper.ps1', 'vault-acl.ps1')) {
    if (-not (Test-Path -LiteralPath (Join-Path $StagingDir $f))) { throw "Build first (missing $f in $StagingDir)." }
  }
  if (Get-Service -Name $TestService -ErrorAction SilentlyContinue) { throw "A service named $TestService already exists; refusing to run." }
  $id = [Guid]::NewGuid().ToString('N').Substring(0, 8)
  $WorkDir = Join-Path ([IO.Path]::GetTempPath()) "dpdp-vault-selection-$id"
  New-Item -ItemType Directory -Path $WorkDir | Out-Null
  $requests = Join-Path $WorkDir 'requests'
  New-Item -ItemType Directory -Path $requests | Out-Null

  $paths = [ordered]@{
    S1 = "C:\DPDP-VT-$id\New Vault With Spaces"
    S2 = "$SecondDrive\DPDP-VT-$id\Legacy Vault"
    S2old = "$SecondDrive\DPDP-VT-$id\Legacy Vault (old script)"
    S4 = "C:\DPDP-VT-$id\not-a-folder.txt"
    S5 = "C:\DPDP-VT-$id\Rollback Vault"
  }
  # Request files are written HERE, as the signed-in user -- exactly as Gateway
  # Setup does -- so the helper sees this user as the person who asked.
  $manifest = [ordered]@{ id = $id; staging = $StagingDir; paths = $paths; requests = [ordered]@{} }
  foreach ($k in @('S1', 'S2', 'S3', 'S4', 'S5')) {
    $target = if ($k -eq 'S3') { $paths.S1 } else { $paths[$k] }
    $file = Join-Path $requests ("dpdp-gw-request-" + [Guid]::NewGuid().ToString('N') + '.json')
    [System.IO.File]::WriteAllText($file, (ConvertTo-Json @{ vaultRoot = $target } -Compress), $Utf8)
    $manifest.requests[$k] = $file
  }
  # The PREVIOUS vault-acl.ps1, to prove the field failure is reproduced.
  $old = & git -C (Join-Path $PSScriptRoot '..\..') show "${PreviousAclRef}:gateway-installer/service/vault-acl.ps1"
  [System.IO.File]::WriteAllText((Join-Path $WorkDir 'old-vault-acl.ps1'), ($old -join "`r`n"), $Utf8)
  [System.IO.File]::WriteAllText((Join-Path $WorkDir 'manifest.json'), (ConvertTo-Json $manifest -Depth 5), $Utf8)

  Write-Host "Work dir: $WorkDir"
  Write-Host 'Asking Windows for administrator permission (one UAC prompt)...'
  $p = Start-Process -FilePath 'powershell.exe' -Verb RunAs -PassThru -WindowStyle Hidden -ArgumentList @(
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$PSCommandPath`"", '-Mode', 'elevated', '-WorkDir', "`"$WorkDir`"", '-SecondDrive', $SecondDrive)

  # While the elevated part waits: owner access checks as THIS (non-elevated) user.
  $deadline = (Get-Date).AddMinutes(20)
  while (-not (Test-Path (Join-Path $WorkDir 'awaiting-user-checks')) -and -not $p.HasExited -and (Get-Date) -lt $deadline) { Start-Sleep -Seconds 1 }
  if (Test-Path (Join-Path $WorkDir 'awaiting-user-checks')) {
    Write-Line 'User checks (non-elevated, as the signed-in owner):'
    $v = $paths.S1
    Check 'owner can create and read a file in 01_Registers' {
      $f = Join-Path $v '01_Registers\Consent\owner-check.txt'
      [System.IO.File]::WriteAllText($f, 'x'); $ok = ([System.IO.File]::ReadAllText($f) -eq 'x'); Remove-Item -LiteralPath $f; $ok
    }
    Check 'owner can open 02_Exports' { $null = Get-ChildItem -LiteralPath (Join-Path $v '02_Exports'); $true }
    Check 'owner cannot list 03_Backups (service + Administrators only)' {
      try { $null = [System.IO.Directory]::GetFileSystemEntries((Join-Path $v '03_Backups')); $false } catch [System.UnauthorizedAccessException] { $true }
    }
    Check 'owner can read the repaired legacy file in the S2 vault' {
      $null = [System.IO.File]::ReadAllText((Join-Path $paths.S2 '01_consent_records\consent_events.jsonl')); $true
    }
    New-Item -ItemType File -Path (Join-Path $WorkDir 'user-checks-done') | Out-Null
  }
  $p.WaitForExit()
  Write-Host ''
  Write-Host "Full results: $(Join-Path $WorkDir 'results.txt')"
  $userFails = $script:failed
  $text = [System.IO.File]::ReadAllText((Join-Path $WorkDir 'results.txt'))
  $elevFails = ([regex]::Matches($text, '(?m)^  FAIL')).Count
  if ($p.ExitCode -ne 0 -or $elevFails -gt 0) { Write-Host "RESULT: FAILED (elevated exit $($p.ExitCode), failures $elevFails)"; exit 1 }
  Write-Host 'RESULT: all checks passed'
  exit 0
}

# ============================================================================
# Elevated part
# ============================================================================
$m = Get-Content -Raw -LiteralPath (Join-Path $WorkDir 'manifest.json') | ConvertFrom-Json
$id = $m.id
$TestRoot = "C:\DPDP-VT-$id-app"
$App = Join-Path $TestRoot 'app'
$ConfigFile = Join-Path $TestRoot 'config\config.json'
$StateDir = Join-Path $TestRoot 'state'
$healthUrl = "http://127.0.0.1:$Port/health"
$serviceAccount = "NT SERVICE\$TestService"

function Get-Health { try { Invoke-RestMethod -UseBasicParsing -Uri $healthUrl -TimeoutSec 3 } catch { $null } }
function Wait-Health([int]$Seconds) {
  $deadline = (Get-Date).AddSeconds($Seconds)
  do { $h = Get-Health; if ($h -and ($h.gateway.vault.configured -eq $false -or $null -ne $h.gateway.vault.writable)) { return $h }; Start-Sleep -Milliseconds 750 } while ((Get-Date) -lt $deadline)
  return (Get-Health)
}
function Get-VaultRootInConfig { ([string]((Get-Content -Raw -LiteralPath $ConfigFile | ConvertFrom-Json).vaultRoot)) }
function Invoke-Helper([string]$RequestFile) {
  $out = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $App 'elevated-helper.ps1') -Action set-vault -RequestFile $RequestFile 2>&1
  $code = $LASTEXITCODE
  $resultFile = $RequestFile -replace 'dpdp-gw-request-', 'dpdp-gw-result-'
  $result = if (Test-Path -LiteralPath $resultFile) { Get-Content -Raw -LiteralPath $resultFile | ConvertFrom-Json } else { $null }
  return [pscustomobject]@{ ExitCode = $code; Result = $result; Output = ($out -join ' ') }
}
function Get-SidSet([string]$Path) {
  @((Get-Acl -LiteralPath $Path).Access | ForEach-Object { $_.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value })
}
$SidSystem = 'S-1-5-18'; $SidAdmins = 'S-1-5-32-544'; $Broad = @('S-1-5-32-545', 'S-1-5-11', 'S-1-1-0', 'S-1-5-4')
$me = $null

function New-LegacyVault([string]$Root, [string]$ServiceSid) {
  foreach ($d in @('01_consent_records\receipts', '02_notices', '03_purpose_records', '05_exports')) { New-Item -ItemType Directory -Force -Path (Join-Path $Root $d) | Out-Null }
  $legacy = Join-Path $Root '01_consent_records'
  $file = Join-Path $legacy 'consent_events.jsonl'
  [System.IO.File]::WriteAllText($file, '{"consentRefId":"CR-7K3M9QXA","status":"GRANTED"}' + "`n", $Utf8)
  # What an older Gateway left: inheritance cut, Users read, the service Modify,
  # and NO Administrators / SYSTEM entry.
  & icacls.exe $legacy /inheritance:r /grant:r '*S-1-5-32-545:(OI)(CI)RX' "*${ServiceSid}:(OI)(CI)M" /Q | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "Could not build the legacy fixture ACL on $legacy." }
  & icacls.exe $file /reset /Q | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "Could not reset the fixture file ACL on $file." }
  # Owned by the service, as when the service created it.
  [DpdpVaultPrivilege]::Enable('SeRestorePrivilege')
  $sec = New-Object System.Security.AccessControl.FileSecurity
  $sec.SetOwner((New-Object System.Security.Principal.SecurityIdentifier($ServiceSid)))
  [System.IO.File]::SetAccessControl($file, $sec)
}

$exit = 1
try {
  Write-Line "Vault selection test (elevated) -- $(Get-Date -Format s) -- staging $($m.staging)"
  $me = (Get-Acl -LiteralPath (Join-Path $WorkDir 'manifest.json')).GetOwner([System.Security.Principal.SecurityIdentifier]).Value

  # --- isolated test service from the staged package -------------------------
  New-Item -ItemType Directory -Force -Path $TestRoot, (Join-Path $TestRoot 'config'), $StateDir, (Join-Path $StateDir 'logs') | Out-Null
  & robocopy.exe $m.staging $App /E /NFL /NDL /NJH /NJS /NP | Out-Null
  if ($LASTEXITCODE -ge 8) { throw "Copying the staged package failed (robocopy $LASTEXITCODE)." }
  Copy-Item -LiteralPath (Join-Path $App 'DPDPGatewayAgent.exe') -Destination (Join-Path $App "$TestService.exe")
  $xml = [System.IO.File]::ReadAllText((Join-Path $App 'DPDPGatewayAgent.xml'))
  $xml = $xml.Replace('<id>DPDPGatewayAgent</id>', "<id>$TestService</id>").Replace('<name>DPDP Gateway Agent</name>', '<name>DPDP Gateway VAULT TEST</name>')
  $xml = $xml.Replace('<logpath>%ProgramData%\DPDP Gateway\state\logs</logpath>', "<logpath>$StateDir\logs</logpath>")
  $xml = $xml.Replace('<startmode>Automatic</startmode>', "<startmode>Manual</startmode>`r`n  <env name=`"GATEWAY_CONFIG_PATH`" value=`"$ConfigFile`"/>`r`n  <env name=`"GATEWAY_STATE_DIR`" value=`"$StateDir`"/>")
  if ($xml -notmatch "<id>$TestService</id>" -or $xml -notmatch 'GATEWAY_STATE_DIR' -or $xml -match '<logpath>%ProgramData%') { throw 'Could not point the test service at its own folders; refusing to run.' }
  [System.IO.File]::WriteAllText((Join-Path $App "$TestService.xml"), $xml, $Utf8)
  # The packaged helper, with ONLY the service name changed.
  $helper = [System.IO.File]::ReadAllText((Join-Path $App 'elevated-helper.ps1'))
  if ($helper -notmatch "\`$ServiceName = 'DPDPGatewayAgent'") { throw 'The staged helper does not declare its service name as expected.' }
  [System.IO.File]::WriteAllText((Join-Path $App 'elevated-helper.ps1'), $helper.Replace("`$ServiceName = 'DPDPGatewayAgent'", "`$ServiceName = '$TestService'"), $Utf8)
  [System.IO.File]::WriteAllText($ConfigFile, "{`"bindPort`":$Port}", $Utf8)

  $null = & (Join-Path $App "$TestService.exe") install 2>&1
  if (-not (Get-Service -Name $TestService -ErrorAction SilentlyContinue)) { throw 'The test service could not be registered.' }
  $null = & sc.exe config $TestService obj= $serviceAccount
  $null = & sc.exe failure $TestService reset= 0 actions= '""'
  $serviceSid = ((& sc.exe showsid $TestService) | Select-String 'S-1-5-80-[0-9-]+').Matches[0].Value
  & icacls.exe $StateDir /inheritance:r /grant:r "*${SidSystem}:(OI)(CI)F" "*${SidAdmins}:(OI)(CI)F" "*${serviceSid}:(OI)(CI)M" /T /Q | Out-Null
  & icacls.exe (Join-Path $TestRoot 'config') /grant "*${serviceSid}:(OI)(CI)RX" /T /Q | Out-Null
  Start-Service -Name $TestService
  $h = Wait-Health 60
  Check "the packaged agent runs as $serviceAccount and answers /health (version $($h.agentVersion))" { $h -and $h.status -eq 'ok' -and (Get-CimInstance Win32_Service -Filter "Name='$TestService'").StartName -eq $serviceAccount }
  Check 'no vault configured yet' { $h.gateway.vault.configured -eq $false }

  $env:GATEWAY_CONFIG_PATH = $ConfigFile
  $env:GATEWAY_STATE_DIR = $StateDir
  . (Join-Path $App 'vault-acl.ps1')
  Enable-VaultTakeOwnership   # also loads [DpdpVaultPrivilege] for the legacy fixture

  # --- S1 new folder with spaces on C: --------------------------------------
  Write-Line "S1 new empty folder with spaces: $($m.paths.S1)"
  New-Item -ItemType Directory -Force -Path (Split-Path -Parent $m.paths.S1) | Out-Null
  $r = Invoke-Helper $m.requests.S1
  Check 'helper reports success' { $r.ExitCode -eq 0 -and $r.Result.ok -eq $true }
  if (-not ($r.Result.ok)) { Write-Line "    helper said: $($r.Result.error) $($r.Output)" }
  $h = Get-Health
  Check 'service restarted and reports the vault READY (real write + backup key)' { $h.gateway.vault.ready -eq $true }
  Check 'config.json names the new vault' { (Get-VaultRootInConfig) -eq $m.paths.S1 }
  Check 'only the final layout was created' { (@(Get-ChildItem -LiteralPath $m.paths.S1 -Force | ForEach-Object Name) | Sort-Object) -join ',' -eq '01_Registers,02_Exports,03_Backups,04_System' }
  $sids = Get-SidSet $m.paths.S1
  Check 'vault: SYSTEM, Administrators, the service and the requesting user granted' { ($sids -contains $SidSystem) -and ($sids -contains $SidAdmins) -and ($sids -contains $serviceSid) -and ($sids -contains $me) }
  Check 'vault: no Users / Authenticated Users / Everyone / INTERACTIVE, inheritance cut' { -not ($sids | Where-Object { $Broad -contains $_ }) -and (Get-Acl -LiteralPath $m.paths.S1).AreAccessRulesProtected }
  $bsids = Get-SidSet (Join-Path $m.paths.S1 '03_Backups')
  Check '03_Backups: service + Administrators + SYSTEM only (not the owner)' { ($bsids -notcontains $me) -and ($bsids -contains $serviceSid) -and -not ($bsids | Where-Object { $Broad -contains $_ }) }
  [System.IO.File]::WriteAllText((Join-Path $m.paths.S1 '01_Registers\Consent\existing-data-marker.txt'), 'keep me', $Utf8)

  # --- S2 the field failure -------------------------------------------------
  Write-Line "S2 legacy vault on $SecondDrive (file owned by the service, no Administrators entry): $($m.paths.S2)"
  New-LegacyVault $m.paths.S2old $serviceSid
  New-LegacyVault $m.paths.S2 $serviceSid
  $legacyFile = Join-Path $m.paths.S2 '01_consent_records\consent_events.jsonl'
  $hashBefore = (Get-FileHash -LiteralPath $legacyFile).Hash
  $oldOut = & powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "`$ErrorActionPreference='Stop'; . '$(Join-Path $WorkDir 'old-vault-acl.ps1')'; try { Set-DpdpVaultAcl -VaultRoot '$($m.paths.S2old)' -ServiceName '$TestService' -OwnerSids @('$me'); 'OLD-OK' } catch { 'OLD-FAILED: ' + `$_.Exception.Message }" 2>&1
  $oldText = $oldOut -join ' '
  Write-Line "    previous vault-acl.ps1 said: $oldText"
  Check 'REPRODUCED: the previous vault-acl.ps1 fails with Access is denied on consent_events.jsonl' { $oldText -match 'OLD-FAILED' -and $oldText -match 'consent_events\.jsonl' -and $oldText -match 'denied' }
  $r = Invoke-Helper $m.requests.S2
  if (-not ($r.Result.ok)) { Write-Line "    helper said: $($r.Result.error) $($r.Output)" }
  Check 'FIXED: the helper now succeeds on the same kind of vault' { $r.ExitCode -eq 0 -and $r.Result.ok -eq $true }
  $h = Get-Health
  Check 'service reports the legacy vault READY' { $h.gateway.vault.ready -eq $true }
  Check 'the legacy file now inherits the vault permissions (Administrators, SYSTEM, service, owner)' { $s = Get-SidSet $legacyFile; ($s -contains $SidAdmins) -and ($s -contains $SidSystem) -and ($s -contains $serviceSid) -and ($s -contains $me) -and -not ($s | Where-Object { $Broad -contains $_ }) }
  Check 'the legacy file content is unchanged' { (Get-FileHash -LiteralPath $legacyFile).Hash -eq $hashBefore }
  Check 'the old layout was NOT deleted, and the final layout was added' { (Test-Path (Join-Path $m.paths.S2 '02_notices')) -and (Test-Path (Join-Path $m.paths.S2 '05_exports')) -and (Test-Path (Join-Path $m.paths.S2 '04_System')) }

  # --- S3 switch back --------------------------------------------------------
  Write-Line 'S3 switch back to the S1 vault'
  $r = Invoke-Helper $m.requests.S3
  Check 'helper reports success' { $r.ExitCode -eq 0 -and $r.Result.ok -eq $true }
  Check 'READY again, config names S1, existing data untouched' { (Get-Health).gateway.vault.ready -eq $true -and (Get-VaultRootInConfig) -eq $m.paths.S1 -and [System.IO.File]::ReadAllText((Join-Path $m.paths.S1 '01_Registers\Consent\existing-data-marker.txt')) -eq 'keep me' }
  Check 'the S2 vault was left in place (switching never moves or deletes data)' { (Get-FileHash -LiteralPath $legacyFile).Hash -eq $hashBefore }

  # --- S4 refused before saving ---------------------------------------------
  Write-Line 'S4 a file instead of a folder (refused before anything is saved)'
  [System.IO.File]::WriteAllText($m.paths.S4, 'not a folder', $Utf8)
  $cfgBefore = [System.IO.File]::ReadAllBytes($ConfigFile)
  $r = Invoke-Helper $m.requests.S4
  Write-Line "    helper said: $($r.Result.error)"
  Check 'helper reports failure with a reason' { $r.ExitCode -ne 0 -and $r.Result.ok -eq $false -and $r.Result.error }
  Check 'config.json unchanged and the S1 vault still READY' { ([Convert]::ToBase64String([System.IO.File]::ReadAllBytes($ConfigFile)) -eq [Convert]::ToBase64String($cfgBefore)) -and (Get-Health).gateway.vault.ready -eq $true }

  # --- S5 failure after saving -> rollback -----------------------------------
  Write-Line 'S5 failure after saving (backup key unreadable): rollback'
  $keyFile = Get-ChildItem -LiteralPath $StateDir -Filter 'vault-backup-key*.json' | Select-Object -First 1
  Check 'the backup key exists in the test state folder' { $null -ne $keyFile }
  & icacls.exe $keyFile.FullName /deny "*${serviceSid}:(R)" /Q | Out-Null
  $cfgBefore = [System.IO.File]::ReadAllBytes($ConfigFile)
  $r = Invoke-Helper $m.requests.S5
  Write-Line "    helper said: $($r.Result.error)"
  Check 'helper reports failure and names the previous vault as still in use' { $r.ExitCode -ne 0 -and $r.Result.error -match 'backup' -and $r.Result.error -match [regex]::Escape($m.paths.S1) }
  Check 'config.json restored byte-for-byte' { [Convert]::ToBase64String([System.IO.File]::ReadAllBytes($ConfigFile)) -eq [Convert]::ToBase64String($cfgBefore) }
  & icacls.exe $keyFile.FullName /remove:d "*${serviceSid}" /Q | Out-Null
  Restart-Service -Name $TestService -Force
  $h = Wait-Health 60
  Check 'after the key is readable again, the previous vault is READY' { $h.gateway.vault.ready -eq $true -and (Get-VaultRootInConfig) -eq $m.paths.S1 }

  # --- S6 restart -------------------------------------------------------------
  Write-Line 'S6 service restart keeps the configured vault'
  Restart-Service -Name $TestService -Force
  $h = Wait-Health 60
  Check 'READY after a plain restart' { $h.gateway.vault.ready -eq $true }

  # --- owner checks run by the non-elevated driver ---------------------------
  New-Item -ItemType File -Path (Join-Path $WorkDir 'awaiting-user-checks') | Out-Null
  $deadline = (Get-Date).AddMinutes(5)
  while (-not (Test-Path (Join-Path $WorkDir 'user-checks-done')) -and (Get-Date) -lt $deadline) { Start-Sleep -Seconds 1 }
  $exit = 0
} catch {
  Write-Line "  FAIL  test stopped: $($_.Exception.Message)"
  $script:failed++
} finally {
  Write-Line 'Cleanup'
  try { Stop-Service -Name $TestService -Force -ErrorAction SilentlyContinue } catch {}
  if (Test-Path (Join-Path $App "$TestService.exe")) { $null = & (Join-Path $App "$TestService.exe") uninstall 2>&1 }
  Start-Sleep -Seconds 2
  foreach ($dir in @($TestRoot, "C:\DPDP-VT-$id", "$SecondDrive\DPDP-VT-$id")) {
    if (Test-Path -LiteralPath $dir) {
      $null = & takeown.exe /F $dir /R /A /D Y 2>&1
      $null = & icacls.exe $dir /reset /T /C /Q 2>&1
      Remove-Item -LiteralPath $dir -Recurse -Force -ErrorAction SilentlyContinue
    }
  }
  Check 'test service removed' { -not (Get-Service -Name $TestService -ErrorAction SilentlyContinue) }
  Check 'test folders removed' { -not (Test-Path -LiteralPath $TestRoot) -and -not (Test-Path -LiteralPath "C:\DPDP-VT-$id") -and -not (Test-Path -LiteralPath "$SecondDrive\DPDP-VT-$id") }
  Write-Line "RESULT (elevated): $($script:passed) passed, $($script:failed) failed"
}
if ($script:failed -gt 0) { exit 1 }
exit $exit
