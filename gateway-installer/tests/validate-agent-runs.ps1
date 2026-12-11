<#
  .SYNOPSIS
    Proves the staged Gateway agent RUNS as it will be installed: every
    production dependency loads with the shipped node.exe, and the agent
    starts and opens its local port. Run by build-agent-bundle.ps1 before
    the installer is compiled; also runnable by hand.

  .DESCRIPTION
    Isolated: a temporary state folder and config file, a free local port, no
    DPDP connection (the agent starts un-enrolled) and no vault. Nothing on
    this computer's installed Gateway is read or changed.

    Why: Gateway 0.2.0 passed every file-level audit and still exited with
    code 1 on every start once installed (a pnpm junction layout that Inno
    Setup flattens; pdfkit could no longer find '@noble/hashes/utils').

  .PARAMETER StagingDir
    The staging folder (contains runtime\node.exe and agent\).
#>
param(
  [Parameter(Mandatory = $true)][string]$StagingDir,
  [int]$TimeoutSeconds = 90
)
$ErrorActionPreference = 'Stop'

$node = Join-Path $StagingDir 'runtime\node.exe'
$agent = Join-Path $StagingDir 'agent'
foreach ($p in @($node, (Join-Path $agent 'dist\index.js'), (Join-Path $agent 'package.json'))) {
  if (-not (Test-Path -LiteralPath $p)) { Write-Host "FAIL: missing $p"; exit 1 }
}

$work = Join-Path ([IO.Path]::GetTempPath()) ("dpdp-agent-run-" + [Guid]::NewGuid().ToString('N').Substring(0, 12))
New-Item -ItemType Directory -Path (Join-Path $work 'state') -Force | Out-Null
try {
  # --- 1. Every production dependency loads -------------------------------------
  $probe = Join-Path $work 'load-deps.js'
  @'
const path = require('path');
const dir = process.argv[2];
const pkg = require(path.join(dir, 'package.json'));
const req = require('module').createRequire(path.join(dir, 'dist', 'index.js'));
let failed = 0;
for (const name of Object.keys(pkg.dependencies || {})) {
  try { req(name); console.log('  loads: ' + name); }
  catch (e) { failed++; console.log('  FAILS: ' + name + ' - ' + String(e.message).split('\n')[0]); }
}
process.exit(failed ? 1 : 0);
'@ | Set-Content -LiteralPath $probe -Encoding ASCII
  Write-Host 'Production dependencies (as installed):'
  & $node $probe $agent
  if ($LASTEXITCODE -ne 0) { Write-Host 'FAIL: a production dependency cannot be loaded.'; exit 1 }

  # --- 2. The agent starts and listens ------------------------------------------
  $listener = New-Object System.Net.Sockets.TcpListener([System.Net.IPAddress]::Loopback, 0)
  $listener.Start(); $port = $listener.LocalEndpoint.Port; $listener.Stop()
  $config = Join-Path $work 'config.json'
  ('{"bindPort":' + $port + '}') | Set-Content -LiteralPath $config -Encoding ASCII
  $out = Join-Path $work 'out.log'
  $err = Join-Path $work 'err.log'

  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $node
  $psi.Arguments = '"' + (Join-Path $agent 'dist\index.js') + '"'
  $psi.WorkingDirectory = $StagingDir
  $psi.UseShellExecute = $false
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.CreateNoWindow = $true
  $psi.EnvironmentVariables['GATEWAY_STATE_DIR'] = (Join-Path $work 'state')
  $psi.EnvironmentVariables['GATEWAY_CONFIG_PATH'] = $config
  foreach ($v in @('GATEWAY_ENROLLMENT_CODE', 'GATEWAY_CONTROL_PLANE_URL', 'GATEWAY_SOURCES', 'GATEWAY_STORAGE_ROOTS')) {
    if ($psi.EnvironmentVariables.ContainsKey($v)) { $psi.EnvironmentVariables.Remove($v) }
  }
  $proc = [System.Diagnostics.Process]::Start($psi)
  $stdoutTask = $proc.StandardOutput.ReadToEndAsync()
  $stderrTask = $proc.StandardError.ReadToEndAsync()

  $started = $false
  $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
  while ((Get-Date) -lt $deadline -and -not $proc.HasExited) {
    try {
      $r = Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$port/health" -TimeoutSec 3
      if ($r.StatusCode -eq 200 -and $r.Content -match '"agentVersion"') { $started = $true; break }
    } catch {}
    Start-Sleep -Milliseconds 500
  }
  $exitedEarly = $proc.HasExited
  if (-not $proc.HasExited) { $proc.Kill(); $proc.WaitForExit(10000) | Out-Null }
  [IO.File]::WriteAllText($out, $stdoutTask.Result)
  [IO.File]::WriteAllText($err, $stderrTask.Result)

  if (-not $started) {
    Write-Host ("FAIL: the agent did not answer /health within {0}s{1}." -f $TimeoutSeconds, $(if ($exitedEarly) { " (it exited with code $($proc.ExitCode))" } else { '' }))
    Write-Host '--- agent stderr (last lines) ---'
    Get-Content -LiteralPath $err -Tail 25 | ForEach-Object { Write-Host "  $_" }
    Write-Host '--- agent stdout (last lines) ---'
    Get-Content -LiteralPath $out -Tail 10 | ForEach-Object { Write-Host "  $_" }
    exit 1
  }
  Write-Host "PASS: the staged agent starts and answers /health (isolated state, port $port)."
  exit 0
} finally {
  Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
}
