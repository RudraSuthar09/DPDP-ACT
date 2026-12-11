<#
  .SYNOPSIS
    Read-only check, run by installer\DPDP-Setup.iss after it has run the
    bundled DPDP Gateway installer: is the DPDPGatewayAgent Windows service
    registered, configured for automatic start under its own virtual account,
    and running?

  .DESCRIPTION
    Changes nothing. The Gateway's own installer (gateway-installer\setup.iss)
    exits 0 even when its service step fails (it reports that in a dialog,
    which a silent install suppresses), so DPDP-Setup must not trust its exit
    code alone. Exit codes (mapped to messages by DPDP-Setup.iss):
      0   registered, Automatic start, NT SERVICE\DPDPGatewayAgent, Running
      10  service not registered
      11  start type is not Automatic
      12  service account is not NT SERVICE\DPDPGatewayAgent
      13  not Running within the wait period
      14  unexpected error while checking
      15  the service is Running but the Gateway agent itself does not answer
          its local /health endpoint (it fails at start; 0.2.0 crash-looped
          like this while the service looked Running)
#>
param(
  [int]$WaitSeconds = 60
)

$ErrorActionPreference = 'Stop'
$name = 'DPDPGatewayAgent'

try {
  $svc = Get-CimInstance -ClassName Win32_Service -Filter "Name='$name'"
  if (-not $svc) { Write-Output "Service $name is not registered."; exit 10 }

  if ($svc.StartMode -ne 'Auto') { Write-Output "Service $name start type is '$($svc.StartMode)', expected Auto."; exit 11 }

  if ($svc.StartName -ne "NT SERVICE\$name") { Write-Output "Service $name runs as '$($svc.StartName)', expected NT SERVICE\$name."; exit 12 }

  $deadline = (Get-Date).AddSeconds($WaitSeconds)
  while ($true) {
    $state = (Get-CimInstance -ClassName Win32_Service -Filter "Name='$name'").State
    if ($state -eq 'Running') { break }
    if ((Get-Date) -ge $deadline) { Write-Output "Service $name is '$state', expected Running."; exit 13 }
    Start-Sleep -Seconds 2
  }

  # Running is only the WinSW wrapper. The agent itself must answer /health
  # (on the port config.json sets) and still be up a few seconds later.
  $port = 7071
  $cfg = Join-Path $env:ProgramData 'DPDP Gateway\config\config.json'
  if (Test-Path -LiteralPath $cfg) {
    try { $c = Get-Content -Raw -LiteralPath $cfg | ConvertFrom-Json; if ($c.PSObject.Properties['bindPort'] -and [int]$c.bindPort -gt 0) { $port = [int]$c.bindPort } } catch {}
  }
  $url = "http://127.0.0.1:$port/health"
  function Test-AgentUp([int]$Seconds) {
    $until = (Get-Date).AddSeconds($Seconds)
    do {
      try { $r = Invoke-WebRequest -UseBasicParsing -Uri $url -TimeoutSec 3; if ($r.StatusCode -eq 200 -and $r.Content -match '"agentVersion"') { return $true } } catch {}
      Start-Sleep -Seconds 1
    } while ((Get-Date) -lt $until)
    return $false
  }
  if (-not (Test-AgentUp $WaitSeconds)) { Write-Output "Service $name is Running but the Gateway agent does not answer $url."; exit 15 }
  Start-Sleep -Seconds 5
  if ((Get-CimInstance -ClassName Win32_Service -Filter "Name='$name'").State -ne 'Running' -or -not (Test-AgentUp 10)) {
    Write-Output "The Gateway agent answered once and then stopped."; exit 15
  }

  Write-Output "Service $name is registered, Automatic, NT SERVICE\$name, Running; the agent answers $url."
  exit 0
} catch {
  Write-Output "Could not check service ${name}: $($_.Exception.Message)"
  exit 14
}
