// Pure validation + argument building for the vault screen (no Electron
// dependency, same convention as workspace-url.js). The agent re-validates
// everything (cli-pair.ts set-vault, vault-cli.ts), so this is a fast,
// friendly pre-check and the one place the CLI arguments are assembled.
'use strict';

const DEFAULT_VAULT_ROOT = 'C:\\DPDP_Vault';

/** `raw` -> { ok:true, vaultRoot } | { ok:false, reason } */
function validateVaultRoot(raw) {
  const value = typeof raw === 'string' ? raw.trim().replace(/[\\/]+$/, '') : '';
  if (!value) return { ok: false, reason: 'Choose a folder for the vault.' };
  if (!/^([a-zA-Z]:\\|\\\\[^\\]+\\[^\\]+)/.test(value + '\\')) {
    return {
      ok: false,
      reason: 'Choose a full folder path on this computer, e.g. C:\\DPDP_Vault.',
    };
  }
  if (/^[a-zA-Z]:$/.test(value))
    return { ok: false, reason: 'Choose a folder, not the root of a drive (e.g. D:\\DPDP_Vault).' };
  if (value.length > 200 || value.includes('\0'))
    return { ok: false, reason: 'That folder path is too long.' };
  return { ok: true, vaultRoot: value };
}

const FORMATS = new Set(['xlsx', 'csv', 'pdf']);
const PERSON_FLAGS = { ref: '--ref', contact: '--contact', local: '--local' };

/** `request` -> { ok:true, args:string[] } | { ok:false, reason } — the
 *  arguments for agent/dist/vault-cli.js. Never passes anything but these. */
function buildExportArgs(request) {
  const r = request && typeof request === 'object' ? request : {};
  if (r.kind === 'register') {
    if (!FORMATS.has(r.format)) return { ok: false, reason: 'Choose Excel, CSV or PDF.' };
    return { ok: true, args: ['export', 'register', '--format', r.format] };
  }
  if (r.kind === 'person') {
    const flag = PERSON_FLAGS[r.by];
    const value = typeof r.value === 'string' ? r.value.trim() : '';
    if (!flag)
      return { ok: false, reason: 'Search by consent reference, mobile/email or local reference.' };
    if (!value || value.length > 254 || /^-/.test(value))
      return { ok: false, reason: 'Enter what to search for.' };
    return { ok: true, args: ['export', 'person', flag, value] };
  }
  return { ok: false, reason: 'Unknown export.' };
}

module.exports = { DEFAULT_VAULT_ROOT, validateVaultRoot, buildExportArgs };
