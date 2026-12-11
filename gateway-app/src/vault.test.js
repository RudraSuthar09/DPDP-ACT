'use strict';
const assert = require('node:assert/strict');
const { validateVaultRoot, buildExportArgs, DEFAULT_VAULT_ROOT } = require('./vault');

let n = 0;
const ok = (name, fn) => {
  fn();
  n += 1;
  console.log(`  ok  ${name}`);
};

ok('default vault root is C:\\DPDP_Vault and is valid', () => {
  assert.equal(DEFAULT_VAULT_ROOT, 'C:\\DPDP_Vault');
  assert.deepEqual(validateVaultRoot(DEFAULT_VAULT_ROOT), {
    ok: true,
    vaultRoot: 'C:\\DPDP_Vault',
  });
});

ok('accepts drive and UNC folders, trims a trailing separator', () => {
  assert.equal(validateVaultRoot('D:\\Hotel_DPDP_Vault\\').vaultRoot, 'D:\\Hotel_DPDP_Vault');
  assert.equal(validateVaultRoot('\\\\server\\share\\CA_Vault').ok, true);
});

ok('refuses relative paths, empty input and a drive root', () => {
  for (const bad of ['', 'vault', '..\\x', 'D:', 'D:\\', null])
    assert.equal(validateVaultRoot(bad).ok, false, String(bad));
});

ok('register export args: only xlsx/csv/pdf', () => {
  assert.deepEqual(buildExportArgs({ kind: 'register', format: 'pdf' }).args, [
    'export',
    'register',
    '--format',
    'pdf',
  ]);
  assert.equal(buildExportArgs({ kind: 'register', format: 'exe' }).ok, false);
});

ok('person export args: fixed flags only, no option injection', () => {
  assert.deepEqual(buildExportArgs({ kind: 'person', by: 'ref', value: ' CR-7K3M9QXA ' }).args, [
    'export',
    'person',
    '--ref',
    'CR-7K3M9QXA',
  ]);
  assert.equal(buildExportArgs({ kind: 'person', by: 'subject', value: 'x' }).ok, false);
  assert.equal(buildExportArgs({ kind: 'person', by: 'ref', value: '--format' }).ok, false);
  assert.equal(buildExportArgs({ kind: 'other' }).ok, false);
});

ok(
  'vault state comes only from the running service: Ready needs a real write AND the backup key',
  () => {
    const { describeVaultState } = require('./vault');
    const h = (vault) => ({ reachable: true, health: { gateway: { vault } } });
    assert.equal(
      describeVaultState({ reachable: false }),
      'Unknown (the Gateway service is not running)',
    );
    assert.equal(describeVaultState(h({ configured: false })), 'Not set');
    assert.equal(
      describeVaultState(
        h({ configured: true, writable: true, backupKeyReady: true, ready: true }),
      ),
      'Ready',
    );
    assert.match(
      describeVaultState(
        h({ configured: true, writable: false, backupKeyReady: true, ready: false }),
      ),
      /cannot write/,
    );
    assert.match(
      describeVaultState(
        h({ configured: true, writable: true, backupKeyReady: false, ready: false }),
      ),
      /backup encryption key/,
    );
    assert.equal(
      describeVaultState(
        h({ configured: true, writable: null, backupKeyReady: null, ready: false }),
      ),
      'Checking...',
    );
    // an older agent (no `ready`) is never shown as Ready
    assert.equal(
      describeVaultState(h({ configured: true, writable: true })),
      'Not confirmed (update DPDP Gateway)',
    );
  },
);

console.log(`\n${n} vault checks passed.`);
