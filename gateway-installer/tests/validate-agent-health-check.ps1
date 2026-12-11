<#
  Validates the agent health checks install-service.ps1 uses to decide whether
  an install SUCCEEDED (0.2.1+). Before 0.2.1 the script only checked that
  WinSW reported the service "Running" -- which it does for a node process
  that crashes one second later (the 0.2.0 '@noble/hashes/utils' crash loop
  was reported as "installed and verified").

  No admin, no service: the three helper functions are extracted from the
  real script (PowerShell AST) and run against
    - a throwaway local HTTP server (node) answering /health,
    - a port nothing listens on,
    - a server that answers without an agentVersion,
    - temporary config and error-log files.

    powershell -NoProfile -ExecutionPolicy Bypass -File gateway-installer\tests\validate-agent-health-check.ps1
#>
Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'

$Source = Join-Path $PSScriptRoot '..\service\install-service.ps1'
$passed = 0; $failed = 0
function Check([string]$Name, [scriptblock]$Test) {
  try {
    if (& $Test) { $script:passed++; Write-Host "  ok    $Name" } else { $script:failed++; Write-Host "  FAIL  $Name" }
  } catch { $script:failed++; Write-Host "  FAIL  $Name -- $($_.Exception.Message)" }
}

# --- Load ONLY the three functions from the real script -----------------------
$tokens = $null; $errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile((Resolve-Path $Source).Path, [ref]$tokens, [ref]$errors)
if ($errors.Count -gt 0) { throw "install-service.ps1 does not parse: $($errors[0].Message)" }
foreach ($name in @('Get-AgentHealthUrl', 'Wait-AgentHealthy', 'Get-NewAgentErrors')) {
  $fn = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $name }, $true)
  if (-not $fn) { throw "install-service.ps1 has no function $name" }
  . ([scriptblock]::Create($fn.Extent.Text))
}

function Get-FreePort {
  $l = New-Object System.Net.Sockets.TcpListener([System.Net.IPAddress]::Loopback, 0)
  $l.Start(); $p = $l.LocalEndpoint.Port; $l.Stop(); return $p
}

$root = Join-Path ([IO.Path]::GetTempPath()) ('dpdp-healthcheck-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $root | Out-Null
$servers = @()
try {
  # --- Get-AgentHealthUrl ------------------------------------------------------
  $cfg = Join-Path $root 'config.json'
  Check 'no config file -> default http://127.0.0.1:7071/health' { (Get-AgentHealthUrl $cfg) -eq 'http://127.0.0.1:7071/health' }
  Set-Content -LiteralPath $cfg -Value '{"controlPlaneUrl":"https://x","bindPort":7123}' -Encoding ASCII
  Check 'bindPort from config is used' { (Get-AgentHealthUrl $cfg) -eq 'http://127.0.0.1:7123/health' }
  Set-Content -LiteralPath $cfg -Value '{"bindPort":7124,"bindHost":"0.0.0.0"}' -Encoding ASCII
  Check 'a wildcard bindHost is probed on loopback' { (Get-AgentHealthUrl $cfg) -eq 'http://127.0.0.1:7124/health' }
  Set-Content -LiteralPath $cfg -Value '{"bindPort":7125,"bindHost":"192.168.1.20"}' -Encoding ASCII
  Check 'a specific bindHost is probed as configured' { (Get-AgentHealthUrl $cfg) -eq 'http://192.168.1.20:7125/health' }
  Set-Content -LiteralPath $cfg -Value '{ not json' -Encoding ASCII
  Check 'an unreadable config falls back to the default' { (Get-AgentHealthUrl $cfg) -eq 'http://127.0.0.1:7071/health' }

  # --- Wait-AgentHealthy -------------------------------------------------------
  $node = (Get-Command node -ErrorAction Stop).Source
  $serverJs = Join-Path $root 'server.js'
  Set-Content -LiteralPath $serverJs -Encoding ASCII -Value @'
const [port, body] = [Number(process.argv[2]), process.argv[3]];
require('http').createServer((req, res) => {
  res.writeHead(req.url === '/health' ? 200 : 404, { 'content-type': 'application/json' });
  res.end(req.url === '/health' ? body : '{}');
}).listen(port, '127.0.0.1');
setTimeout(() => process.exit(0), 60000);
'@
  $okPort = Get-FreePort
  $servers += Start-Process -FilePath $node -ArgumentList @("`"$serverJs`"", $okPort, '"{\"status\":\"ok\",\"agentVersion\":\"9.9.9\"}"') -PassThru -WindowStyle Hidden
  $badPort = Get-FreePort
  $servers += Start-Process -FilePath $node -ArgumentList @("`"$serverJs`"", $badPort, '"{\"status\":\"ok\"}"') -PassThru -WindowStyle Hidden

  Check 'a healthy agent is detected and its version returned' { (Wait-AgentHealthy "http://127.0.0.1:$okPort/health" 20) -eq '9.9.9' }
  $deadPort = Get-FreePort
  $started = Get-Date
  Check 'nothing listening -> $null after the timeout (not success)' { $null -eq (Wait-AgentHealthy "http://127.0.0.1:$deadPort/health" 4) }
  Check '... and it waited for the timeout, not forever' { ((Get-Date) - $started).TotalSeconds -lt 30 }
  Check 'an answer without agentVersion is not treated as the agent' { $null -eq (Wait-AgentHealthy "http://127.0.0.1:$badPort/health" 4) }

  # --- Get-NewAgentErrors ------------------------------------------------------
  $log = Join-Path $root 'DPDPGatewayAgent.err.log'
  Check 'missing error log -> empty text' { (Get-NewAgentErrors $log 0) -eq '' }
  Set-Content -LiteralPath $log -Encoding ASCII -Value 'Error: an OLD failure from a previous run'
  $offset = (Get-Item -LiteralPath $log).Length
  Add-Content -LiteralPath $log -Encoding ASCII -Value @(
    'node:internal/modules/cjs/loader:1228',
    "Error: Cannot find module '@noble/hashes/utils'",
    '    at Module._resolveFilename (node:internal/modules/cjs/loader:1225:15)',
    '    at require (node:internal/modules/helpers:177:18)')
  $new = Get-NewAgentErrors $log $offset
  Check 'only errors written AFTER the start are reported' { $new -notmatch 'OLD failure' }
  Check 'the real agent error is surfaced' { $new -match "Cannot find module '@noble/hashes/utils'" }
  Check 'stack frames are left out' { $new -notmatch 'Module\._resolveFilename' }
  Check 'an offset past the end (log rotated) reads from the start' { (Get-NewAgentErrors $log 99999999) -match 'Cannot find module' }
} finally {
  foreach ($s in $servers) { try { Stop-Process -Id $s.Id -Force -ErrorAction SilentlyContinue } catch {} }
  Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue
}

Write-Host ''
Write-Host "Agent health check: $passed passed, $failed failed"
if ($failed -gt 0) { exit 1 }
exit 0
