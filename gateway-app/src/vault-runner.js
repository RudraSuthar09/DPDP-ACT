// Runs agent/dist/vault/vault-cli.js with the Gateway's OWN bundled node.exe, as
// the signed-in user (never elevated, never PowerShell). The arguments come
// only from vault.js's buildExportArgs (or the fixed 'status'), so nothing a
// renderer sends reaches a command line unvalidated.
'use strict';

const path = require('node:path');
const { spawn } = require('node:child_process');

/** Resolves to the CLI's one JSON line, or { ok:false, error }. */
function runVaultCli(installRoot, args) {
  if (!installRoot)
    return Promise.resolve({
      ok: false,
      error: 'Exports are only available in an installed DPDP Gateway.',
    });
  const nodeExe = path.join(installRoot, 'runtime', 'node.exe');
  const cli = path.join(installRoot, 'agent', 'dist', 'vault', 'vault-cli.js');
  return new Promise((resolve) => {
    let out = '';
    let child;
    try {
      child = spawn(nodeExe, [cli, ...args], { windowsHide: true, cwd: installRoot, shell: false });
    } catch {
      resolve({ ok: false, error: 'Could not start the export.' });
      return;
    }
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('error', () => resolve({ ok: false, error: 'Could not start the export.' }));
    child.on('close', () => {
      const line = out
        .trim()
        .split('\n')
        .reverse()
        .find((l) => l.trim().startsWith('{'));
      try {
        resolve(
          line ? JSON.parse(line) : { ok: false, error: 'The export did not report a result.' },
        );
      } catch {
        resolve({ ok: false, error: 'The export did not report a result.' });
      }
    });
  });
}

module.exports = { runVaultCli };
