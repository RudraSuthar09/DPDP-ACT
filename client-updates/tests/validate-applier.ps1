<#
  Non-elevated validation of the update applier (dpdp-update-lib.ps1) against
  a THROWAWAY installation: fake Program Files folders, fake Gateway state
  (credential, backup key, config), a fake vault, a fake uninstall registry
  and a fake service -- all under a temp folder. Never touches a real
  installation, the real registry, a real service, or a real vault.

  Run: powershell -NoProfile -ExecutionPolicy Bypass -File client-updates\tests\validate-applier.ps1
  Keep ASCII.
#>
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$Here = Split-Path -Parent $PSCommandPath
$Src = Split-Path -Parent $Here
. (Join-Path $Src 'dpdp-update-lib.ps1')
$Tool = Join-Path $Src 'scripts\release-tool.mjs'

$pass = 0; $fail = 0
function Check([string]$Name, [bool]$Cond, [string]$Detail = '') {
  if ($Cond) { $script:pass++; Write-Host "PASS  $Name" } else { $script:fail++; Write-Host "FAIL  $Name $Detail" }
}

$Root = Join-Path ([IO.Path]::GetTempPath()) ("dpdp-applier-test-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory -Path $Root | Out-Null
$Utf8 = New-Object System.Text.UTF8Encoding($false)
function Write-Text([string]$Path, [string]$Text) {
  $d = Split-Path -Parent $Path
  if (-not (Test-Path $d)) { New-Item -ItemType Directory -Path $d -Force | Out-Null }
  [IO.File]::WriteAllText($Path, $Text, $Utf8)
}
function Read-Text([string]$Path) { [IO.File]::ReadAllText($Path, $Utf8) }
function Hash-Tree([string]$Dir) {
  (Get-ChildItem -LiteralPath $Dir -Recurse -File | Sort-Object FullName | ForEach-Object { "$($_.FullName.Substring($Dir.Length))=$(Get-DpdpFileSha256 $_.FullName)" }) -join "`n"
}

try {
  # --- trust: a key pair made for this test only --------------------------------
  $Trust = Join-Path $Root 'trust'
  New-Item -ItemType Directory -Path $Trust | Out-Null
  Copy-Item (Join-Path $Src 'components.json') $Trust
  Copy-Item (Join-Path $Src 'release-config.json') $Trust
  $PrivKey = Join-Path $Root 'test-private.pem'
  $null = & node $Tool keygen --private-out $PrivKey --public-out (Join-Path $Trust 'release-public-key.json') --purpose test --key-id applier-test
  if ($LASTEXITCODE -ne 0) { throw 'keygen failed' }

  function New-Envelope([hashtable]$Payload) {
    $p = Join-Path $Root ("payload-" + [guid]::NewGuid().ToString('N') + '.json')
    $o = Join-Path $Root ("manifest-" + [guid]::NewGuid().ToString('N') + '.json')
    Write-Text $p ($Payload | ConvertTo-Json -Depth 8)
    $null = & node $Tool sign --key $PrivKey --key-id applier-test --payload $p --out $o
    if ($LASTEXITCODE -ne 0) { throw 'sign failed' }
    return (Read-Text $o).Trim()
  }

  # --- fake machine ----------------------------------------------------------
  $PF = Join-Path $Root 'ProgramFiles'
  $GwDir = Join-Path $PF 'DPDP Gateway'
  $DtDir = Join-Path $PF 'DPDP Platform'
  $GwState = Join-Path $Root 'ProgramData\DPDP Gateway'
  $Vault = Join-Path $Root 'Vault'
  $UpdState = Join-Path $Root 'ProgramData\DPDP Updates'
  $UserTemp = Join-Path $Root 'UserTemp'
  $Machine = Join-Path $Root 'machine.json'

  function Reset-Machine {
    foreach ($d in @($PF, $GwState, $Vault, $UpdState, $UserTemp)) { if (Test-Path $d) { Remove-Item $d -Recurse -Force } }
    Write-Text (Join-Path $GwDir 'version.txt') '0.1.0'
    Write-Text (Join-Path $GwDir 'agent\dist\index.js') 'old agent'
    Write-Text (Join-Path $GwDir 'gateway-app\app\src\main.js') 'old setup app'
    Write-Text (Join-Path $DtDir 'version.txt') '1.1.0'
    Write-Text (Join-Path $DtDir 'app\src\main.js') 'old desktop'
    # Persistent state that an update must never touch.
    Write-Text (Join-Path $GwState 'state\device-credential.json') '{"deviceId":"dev-1","protected":"DPAPI-BLOB"}'
    Write-Text (Join-Path $GwState 'state\vault-backup-key.json') '{"keyId":"k1","protected":"DPAPI-LOCALMACHINE"}'
    Write-Text (Join-Path $GwState 'config\config.json') '{"controlPlaneUrl":"https://api.hhgoa.work","vaultRoot":"V"}'
    Write-Text (Join-Path $GwState 'state\pending-erasure-task.pending.json') '{"taskId":"t1"}'
    Write-Text (Join-Path $Vault '01_Registers\Consent\Consent_Register.xlsx') 'WORKBOOK-BYTES'
    Write-Text (Join-Path $Vault '03_Backups\Consent_Register_1.xlsx.enc') 'ENCRYPTED'
    New-Item -ItemType Directory -Path $UserTemp | Out-Null
    $m = @{ registry = @{ gateway = '0.1.0'; desktop = '1.1.0' }; service = @{ running = $true; enrolled = $true; deviceId = 'dev-1'; heartbeat = 'connected' } }
    Write-Text $Machine ($m | ConvertTo-Json -Depth 5)
  }
  function Get-Machine { Read-Text $Machine | ConvertFrom-Json }
  function Set-Machine($m) { Write-Text $Machine ($m | ConvertTo-Json -Depth 5) }

  $script:Calls = New-Object System.Collections.ArrayList
  $Ctx = @{
    TrustDir = $Trust
    StateDir = $UpdState
    NowUtc = [DateTime]::Parse('2026-12-11T00:00:00Z').ToUniversalTime()
    InstallDirs = @{ gateway = $GwDir; desktop = $DtDir }
    HealthTimeoutSeconds = 3
    ReconnectTimeoutSeconds = 2
    Log = { param($line) [void]$script:Calls.Add("log: $line") }
    GetInstalledVersion = { param($c) $v = (Get-Machine).registry.$c; if ($v) { [string]$v } else { $null } }
    StopService = { param($c) [void]$script:Calls.Add("stop $c"); $m = Get-Machine; $m.service.running = $false; Set-Machine $m }
    StartService = { param($c) [void]$script:Calls.Add("start $c"); $m = Get-Machine; $m.service.running = $true; Set-Machine $m }
    GetHealth = {
      param($c)
      if ($c -eq 'gateway') {
        $m = Get-Machine
        if (-not $m.service.running) { return $null }
        # A faulty new binary may misreport the (untouched) enrollment; that
        # behaviour lives in the program files, so a rollback undoes it.
        $override = Join-Path $GwDir 'reported-device.txt'
        $dev = if (Test-Path $override) { Read-Text $override } else { $m.service.deviceId }
        return [pscustomobject]@{ version = (Read-Text (Join-Path $GwDir 'version.txt')); enrolled = $m.service.enrolled; deviceId = $dev; heartbeat = $m.service.heartbeat }
      }
      return [pscustomobject]@{ version = (Read-Text (Join-Path $DtDir 'version.txt')) }
    }
    # The fake "installer": a JSON description of what the real one would do.
    RunInstaller = {
      param($c, $exe, $logFile)
      [void]$script:Calls.Add("install $c")
      $spec = Read-Text $exe | ConvertFrom-Json
      $dir = if ($c -eq 'gateway') { $GwDir } else { $DtDir }
      foreach ($f in $spec.files.PSObject.Properties) { Write-Text (Join-Path $dir $f.Name) ([string]$f.Value) }
      if ($spec.exitCode -ne 0) { return [int]$spec.exitCode }
      Write-Text (Join-Path $dir 'version.txt') $spec.version
      $m = Get-Machine
      $m.registry.$c = $spec.version
      if ($c -eq 'gateway') {
        $m.service.running = [bool]$spec.serviceStarts
        if ($spec.PSObject.Properties['deviceId']) { Write-Text (Join-Path $GwDir 'reported-device.txt') $spec.deviceId }
        if ($spec.PSObject.Properties['heartbeat']) { $m.service.heartbeat = $spec.heartbeat }
      }
      Set-Machine $m
      return 0
    }
    ExportRegistry = { param($c, $file) Write-Text $file ([string](Get-Machine).registry.$c) }
    ImportRegistry = { param($c, $file) $m = Get-Machine; $m.registry.$c = (Read-Text $file); Set-Machine $m }
    WaitForExit = { param($procId, $seconds) [void]$script:Calls.Add("wait $procId"); $true }
    ProtectDirectory = { param($d) }
    FreeBytes = { param($d) [long]100GB }
  }

  function New-Package([string]$Component, [string]$Version, [hashtable]$Spec) {
    $Spec.version = $Version
    if (-not $Spec.ContainsKey('exitCode')) { $Spec.exitCode = 0 }
    if (-not $Spec.ContainsKey('serviceStarts')) { $Spec.serviceStarts = $true }
    if (-not $Spec.ContainsKey('files')) { $Spec.files = @{ 'agent\dist\index.js' = "agent $Version"; 'new-file.txt' = 'added by the update' } }
    $name = if ($Component -eq 'gateway') { "DPDPGatewaySetup-$Version.exe" } else { "DPDP-Platform-Update-$Version.exe" }
    return @{ name = $name; text = ($Spec | ConvertTo-Json -Depth 5) }
  }

  $script:Seq = 0
  function New-Request {
    param([hashtable]$Packages, [string[]]$Components, [hashtable]$Overrides = @{}, [int]$Sequence = 0, [string]$CallerComponent = 'desktop', [string]$EnvelopeOverride = $null, [hashtable]$Requires = @{}, [string]$Rollback = 'safe')
    $id = [guid]::NewGuid().ToString('N')
    $dl = Join-Path $UserTemp "dpdp-update-$id"
    New-Item -ItemType Directory -Path $dl | Out-Null
    if ($Sequence -eq 0) { $script:Seq++; $Sequence = $script:Seq }
    $comps = @{}
    $paths = @{}
    foreach ($c in $Packages.Keys) {
      $p = $Packages[$c]
      $file = Join-Path $dl $p.pkg.name
      Write-Text $file $p.pkg.text
      $hash = Get-DpdpFileSha256 $file
      $size = (Get-Item $file).Length
      $comps[$c] = @{ version = $p.version; minimumVersion = '0.1.0'; releasedAt = '2026-12-01T00:00:00Z'; notes = ''; rollback = $Rollback; package = @{ file = "packages/$c/$($p.version)/$($p.pkg.name)"; size = $size; sha256 = $hash } }
      if ($Requires.ContainsKey($c)) { $comps[$c].requires = $Requires[$c] }
      if ($Overrides.ContainsKey($c)) { Write-Text $file $Overrides[$c] }  # tamper AFTER publishing the hash
      $paths[$c] = $file
    }
    $payload = @{ schema = 1; product = 'dpdp-client'; channel = 'stable'; sequence = $Sequence; release = '1.2.0'; publishedAt = '2026-12-01T00:00:00Z'; expiresAt = '2027-12-01T00:00:00Z'; sourceCommit = 'abc'; notes = 'n'; components = $comps }
    $envelope = if ($EnvelopeOverride) { $EnvelopeOverride } else { New-Envelope $payload }
    $req = @{ envelope = $envelope; components = $Components; packages = $paths; callerPid = 4242; callerComponent = $CallerComponent }
    $reqPath = Join-Path $UserTemp "dpdp-update-request-$id.json"
    Write-Text $reqPath ($req | ConvertTo-Json -Depth 6)
    return @{ path = $reqPath; status = (Join-Path $UserTemp "dpdp-update-status-$id.json"); dl = $dl; envelope = $envelope; payload = $payload }
  }

  function Get-Status($r) { Read-Text $r.status | ConvertFrom-Json }
  $persistent = { "$(Hash-Tree $GwState)`n$(Hash-Tree $Vault)" }

  # 1. Update All: Gateway then Platform, state + vault untouched, reconnected.
  Reset-Machine
  $before = & $persistent
  $r = New-Request -Packages @{ gateway = @{ version = '0.2.0'; pkg = (New-Package 'gateway' '0.2.0' @{}) }; desktop = @{ version = '1.2.0'; pkg = (New-Package 'desktop' '1.2.0' @{ files = @{ 'app\src\main.js' = 'new desktop' } }) } } -Components @('desktop', 'gateway')
  $res = Invoke-DpdpUpdate -RequestFile $r.path -Ctx $Ctx
  $m = Get-Machine
  Check 'update all: done' ($res.state -eq 'done') ($res | ConvertTo-Json -Depth 5)
  Check 'update all: Gateway installed before Platform' ((@($script:Calls | Where-Object { $_ -like 'install *' }) -join ',') -eq 'install gateway,install desktop')
  Check 'update all: versions updated' ($m.registry.gateway -eq '0.2.0' -and $m.registry.desktop -eq '1.2.0')
  Check 'update all: app waited for (its own files replaced)' (@($script:Calls | Where-Object { $_ -eq 'wait 4242' }).Count -eq 1)
  Check 'update all: Gateway state, credential, keys, pending erasure and vault unchanged' ((& $persistent) -eq $before)
  Check 'update all: same enrollment, reconnected' ($m.service.deviceId -eq 'dev-1' -and (@($res.results)[0].reconnected -eq $true))
  Check 'update all: request file and downloads removed' (-not (Test-Path $r.path) -and -not (Test-Path $r.dl))
  Check 'update all: staging and rollback copies cleaned' (@(Get-ChildItem (Join-Path $UpdState 'staging')).Count -eq 0 -and @(Get-ChildItem (Join-Path $UpdState 'rollback')).Count -eq 0)
  Check 'update all: status file says done' ((Get-Status $r).state -eq 'done')
  Check 'update all: sequence remembered' ((Read-DpdpUpdateState $UpdState).lastSequence -eq $script:Seq)
  $logText = ($script:Calls | Where-Object { $_ -like 'log:*' }) -join "`n"
  Check 'update all: log has no user paths' (-not ($logText -match [regex]::Escape($UserTemp)) -and -not ($logText -match 'Users\\'))

  # 2. Only the changed component is installed (Gateway only, Platform app not closed).
  Reset-Machine; $script:Calls.Clear()
  $r = New-Request -Packages @{ gateway = @{ version = '0.2.0'; pkg = (New-Package 'gateway' '0.2.0' @{}) } } -Components @('gateway') -CallerComponent 'desktop'
  $res = Invoke-DpdpUpdate -RequestFile $r.path -Ctx $Ctx
  Check 'gateway only: done' ($res.state -eq 'done')
  Check 'gateway only: Platform untouched and not closed' ((Get-Machine).registry.desktop -eq '1.1.0' -and (Read-Text (Join-Path $DtDir 'app\src\main.js')) -eq 'old desktop' -and @($script:Calls | Where-Object { $_ -like 'wait *' }).Count -eq 0)

  # 3. Tampered package rejected; nothing installed.
  Reset-Machine; $script:Calls.Clear()
  $r = New-Request -Packages @{ gateway = @{ version = '0.2.0'; pkg = (New-Package 'gateway' '0.2.0' @{}) } } -Components @('gateway') -Overrides @{ gateway = '{"version":"0.2.0","exitCode":0,"files":{"agent\\dist\\index.js":"MALICIOUS"}}' }
  $res = Invoke-DpdpUpdate -RequestFile $r.path -Ctx $Ctx
  Check 'tampered package: rejected' ($res.state -eq 'failed' -and $res.code -match 'HASH_MISMATCH|SIZE_MISMATCH') $res.code
  Check 'tampered package: nothing installed' ((Get-Machine).registry.gateway -eq '0.1.0' -and @($script:Calls | Where-Object { $_ -like 'install *' }).Count -eq 0 -and (Read-Text (Join-Path $GwDir 'agent\dist\index.js')) -eq 'old agent')
  Check 'tampered package: download deleted' (-not (Test-Path $r.dl))

  # 4. Forged manifest (signature does not match) rejected.
  Reset-Machine; $script:Calls.Clear()
  $good = New-Request -Packages @{ gateway = @{ version = '0.2.0'; pkg = (New-Package 'gateway' '0.2.0' @{}) } } -Components @('gateway')
  $envObj = $good.envelope | ConvertFrom-Json
  $p = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($envObj.payload)) -replace '"0\.1\.0"', '"0.0.1"'
  $envObj.payload = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($p))
  Remove-Item $good.path
  $r = New-Request -Packages @{ gateway = @{ version = '0.2.0'; pkg = (New-Package 'gateway' '0.2.0' @{}) } } -Components @('gateway') -EnvelopeOverride ($envObj | ConvertTo-Json -Compress)
  $res = Invoke-DpdpUpdate -RequestFile $r.path -Ctx $Ctx
  Check 'forged manifest: rejected' ($res.code -eq 'UPDATE_MANIFEST_SIGNATURE_INVALID') $res.code
  Check 'forged manifest: nothing installed' (@($script:Calls | Where-Object { $_ -like 'install *' }).Count -eq 0)

  # 5. Replay of an older (validly signed) release rejected.
  Reset-Machine; $script:Calls.Clear()
  $r1 = New-Request -Packages @{ gateway = @{ version = '0.2.0'; pkg = (New-Package 'gateway' '0.2.0' @{}) } } -Components @('gateway') -Sequence 50
  $null = Invoke-DpdpUpdate -RequestFile $r1.path -Ctx $Ctx
  $m = Get-Machine; $m.registry.gateway = '0.1.0'; Set-Machine $m   # pretend an attacker restored the old version
  $r = New-Request -Packages @{ gateway = @{ version = '0.1.5'; pkg = (New-Package 'gateway' '0.1.5' @{}) } } -Components @('gateway') -Sequence 49
  $res = Invoke-DpdpUpdate -RequestFile $r.path -Ctx $Ctx
  Check 'replayed older release: rejected' ($res.code -eq 'UPDATE_MANIFEST_REPLAYED') $res.code

  # 6. Downgrade refused.
  Reset-Machine; $script:Calls.Clear()
  $r = New-Request -Packages @{ gateway = @{ version = '0.1.0'; pkg = (New-Package 'gateway' '0.1.0' @{}) } } -Components @('gateway') -Sequence 60
  $res = Invoke-DpdpUpdate -RequestFile $r.path -Ctx $Ctx
  Check 'same/older version: refused' ($res.code -eq 'UPDATE_DOWNGRADE_REFUSED') $res.code

  # 7. New version fails its health check -> automatic rollback.
  Reset-Machine; $script:Calls.Clear()
  $before = & $persistent
  $r = New-Request -Packages @{ gateway = @{ version = '0.2.0'; pkg = (New-Package 'gateway' '0.2.0' @{ serviceStarts = $false }) } } -Components @('gateway') -Sequence 70
  $res = Invoke-DpdpUpdate -RequestFile $r.path -Ctx $Ctx
  $m = Get-Machine
  Check 'failed update: reported as rolled back' ($res.state -eq 'rolled-back' -and (Get-Status $r).state -eq 'rolled-back') ($res | ConvertTo-Json -Depth 5)
  Check 'failed update: previous files restored, added files removed' ((Read-Text (Join-Path $GwDir 'agent\dist\index.js')) -eq 'old agent' -and -not (Test-Path (Join-Path $GwDir 'new-file.txt')))
  Check 'failed update: previous version registered and service running again' ($m.registry.gateway -eq '0.1.0' -and $m.service.running)
  Check 'failed update: persistent state and vault untouched' ((& $persistent) -eq $before)

  # 8. Installer error -> rollback.
  Reset-Machine; $script:Calls.Clear()
  $r = New-Request -Packages @{ gateway = @{ version = '0.2.0'; pkg = (New-Package 'gateway' '0.2.0' @{ exitCode = 5 }) } } -Components @('gateway') -Sequence 80
  $res = Invoke-DpdpUpdate -RequestFile $r.path -Ctx $Ctx
  Check 'installer error: rolled back' ($res.state -eq 'rolled-back' -and (Read-Text (Join-Path $GwDir 'agent\dist\index.js')) -eq 'old agent' -and (Get-Machine).service.running)

  # 9. Enrollment lost after update -> treated as failure, rolled back.
  Reset-Machine; $script:Calls.Clear()
  $r = New-Request -Packages @{ gateway = @{ version = '0.2.0'; pkg = (New-Package 'gateway' '0.2.0' @{ deviceId = 'dev-NEW' }) } } -Components @('gateway') -Sequence 90
  $res = Invoke-DpdpUpdate -RequestFile $r.path -Ctx $Ctx
  Check 'enrollment changed: refused and rolled back' ($res.state -eq 'rolled-back' -and @($res.results)[0].error -eq 'UPDATE_ENROLLMENT_LOST') ($res | ConvertTo-Json -Depth 5)

  # 10. Release marked not safe to roll back (e.g. irreversible migration): no blind binary rollback.
  Reset-Machine; $script:Calls.Clear()
  $r = New-Request -Packages @{ gateway = @{ version = '0.2.0'; pkg = (New-Package 'gateway' '0.2.0' @{ serviceStarts = $false }) } } -Components @('gateway') -Sequence 100 -Rollback 'unsafe'
  $res = Invoke-DpdpUpdate -RequestFile $r.path -Ctx $Ctx
  Check 'rollback unsafe: failed without restoring old binaries' ($res.state -eq 'failed' -and @($res.results)[0].rolledBack -eq $false -and (Read-Text (Join-Path $GwDir 'agent\dist\index.js')) -eq 'agent 0.2.0')

  # 11. Unmet compatibility requirement refused.
  Reset-Machine; $script:Calls.Clear()
  $r = New-Request -Packages @{ desktop = @{ version = '1.2.0'; pkg = (New-Package 'desktop' '1.2.0' @{}) } } -Components @('desktop') -Sequence 110 -Requires @{ desktop = @{ gateway = '0.2.0' } }
  $res = Invoke-DpdpUpdate -RequestFile $r.path -Ctx $Ctx
  Check 'missing dependency: refused' ($res.code -eq 'UPDATE_DEPENDENCY_MISSING') $res.code

  # 12. A component that is not installed is never installed (SaaS machine without Gateway).
  Reset-Machine; $script:Calls.Clear()
  $m = Get-Machine; $m.registry.gateway = $null; Set-Machine $m
  $r = New-Request -Packages @{ gateway = @{ version = '0.2.0'; pkg = (New-Package 'gateway' '0.2.0' @{}) } } -Components @('gateway') -Sequence 120
  $res = Invoke-DpdpUpdate -RequestFile $r.path -Ctx $Ctx
  Check 'not installed: refused' ($res.code -eq 'UPDATE_COMPONENT_NOT_INSTALLED') $res.code

  # 13. A package path outside the request's own download folder is refused.
  Reset-Machine; $script:Calls.Clear()
  $r = New-Request -Packages @{ gateway = @{ version = '0.2.0'; pkg = (New-Package 'gateway' '0.2.0' @{}) } } -Components @('gateway') -Sequence 130
  $req = Read-Text $r.path | ConvertFrom-Json
  $elsewhere = Join-Path $Root 'elsewhere.exe'; Copy-Item $req.packages.gateway $elsewhere
  $req.packages.gateway = $elsewhere
  Write-Text $r.path ($req | ConvertTo-Json -Depth 6)
  $res = Invoke-DpdpUpdate -RequestFile $r.path -Ctx $Ctx
  Check 'package outside download folder: refused' ($res.code -eq 'UPDATE_REQUEST_REJECTED') $res.code

  # 14. Not enough disk space.
  Reset-Machine; $script:Calls.Clear()
  $small = $Ctx.Clone(); $small.FreeBytes = { param($d) [long]1MB }
  $r = New-Request -Packages @{ gateway = @{ version = '0.2.0'; pkg = (New-Package 'gateway' '0.2.0' @{}) } } -Components @('gateway') -Sequence 140
  $res = Invoke-DpdpUpdate -RequestFile $r.path -Ctx $small
  Check 'low disk space: refused before any change' ($res.code -eq 'UPDATE_DISK_SPACE' -and (Get-Machine).registry.gateway -eq '0.1.0') $res.code

  # 15. Expired release information refused.
  Reset-Machine; $script:Calls.Clear()
  $late = $Ctx.Clone(); $late.NowUtc = [DateTime]::Parse('2028-01-01T00:00:00Z').ToUniversalTime()
  $r = New-Request -Packages @{ gateway = @{ version = '0.2.0'; pkg = (New-Package 'gateway' '0.2.0' @{}) } } -Components @('gateway') -Sequence 150
  $res = Invoke-DpdpUpdate -RequestFile $r.path -Ctx $late
  Check 'expired manifest: refused' ($res.code -eq 'UPDATE_MANIFEST_EXPIRED') $res.code
} finally {
  Remove-Item -LiteralPath $Root -Recurse -Force -ErrorAction SilentlyContinue
}

Write-Host ""
Write-Host "$pass passed, $fail failed"
if ($fail -gt 0) { exit 1 }
