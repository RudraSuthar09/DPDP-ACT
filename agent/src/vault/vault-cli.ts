/**
 * Vault command line, run by Gateway Setup as the signed-in Windows user (NOT
 * elevated, NOT the service). Reads the vault folder from config.json and
 * prints one JSON line:
 *
 *   node vault-cli.js status
 *   node vault-cli.js export register --format xlsx|csv|pdf
 *   node vault-cli.js export person --ref CR-XXXXXXXX | --contact <mobile/email> | --subject <key> | --local <ref>
 *
 * Exports are written into <vault>/02_Exports/ — or, while the installed
 * Gateway's installer still grants Windows users write access to the old
 * folder only (gateway-installer/service/elevated-helper.ps1), 05_exports.
 *
 * Migration (needs write access to the whole vault: run elevated, e.g. from an
 * administrator prompt with the Gateway's bundled node.exe; --vault overrides
 * the configured folder):
 *
 *   node vault-cli.js migrate [--vault <folder>]           copy + verify (non-destructive)
 *   node vault-cli.js migrate --retire [--vault <folder>]  ... then move the old folders
 *                                                          into 03_Backups/Pre_Migration_<time>
 *   node vault-cli.js migrate --rollback [--vault <folder>] move the newest archive back
 */
import { defaultStateDir } from '../config-paths';
import { resolveAgentConfig } from '../config-resolve';
import { loadOrCreateBackupKey, setBackupKey } from './backup-crypto';
import { loadConsentStoreReadOnly } from './consent-workbook';
import { exportRegister, exportSubject, type RegisterFormat } from './vault-export';
import { migrateLegacyVault, rollbackMigration } from './vault-migrate';

function out(obj: Record<string, unknown>, code = 0): never {
  (code === 0 ? process.stdout : process.stderr).write(JSON.stringify(obj) + '\n');
  process.exit(code);
}

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

export function vaultRootFromConfig(env: NodeJS.ProcessEnv = process.env): string | null {
  const { fileConfig } = resolveAgentConfig(env, process.platform);
  return fileConfig?.vaultRoot ?? null;
}

/**
 * The 03_Backups key, from the Gateway state folder (never the vault). Only an
 * administrator can read it there: `migrate` (run elevated) needs it and
 * creates it if the service has not yet; status/export work without it (they
 * just cannot fall back to an encrypted backup).
 */
function useBackupKey(create: boolean): boolean {
  const stateDir =
    process.env.GATEWAY_STATE_DIR?.trim() || defaultStateDir(process.platform, process.env);
  try {
    setBackupKey(loadOrCreateBackupKey(stateDir, { create }));
    return true;
  } catch {
    setBackupKey(null);
    return false;
  }
}

async function main(): Promise<void> {
  const [cmd, sub, ...rest] = process.argv.slice(2);
  const all = process.argv.slice(2);
  const root = flag(all, '--vault') ?? vaultRootFromConfig();
  if (cmd === 'migrate') {
    if (!useBackupKey(true))
      return out(
        {
          ok: false,
          error:
            'The vault backup key cannot be read. Run this from an administrator prompt on the Gateway computer.',
        },
        1,
      );
  } else {
    useBackupKey(false);
  }
  if (cmd === 'status') {
    if (!root) return out({ ok: true, configured: false });
    const store = await loadConsentStoreReadOnly(root);
    return out({
      ok: true,
      configured: true,
      vaultRoot: root,
      submissions: store?.submissions.length ?? 0,
    });
  }
  if (cmd === 'migrate') {
    if (!root)
      return out(
        { ok: false, error: 'No vault folder is set yet. Choose one in Gateway Setup.' },
        1,
      );
    if (all.includes('--rollback')) return out({ ok: true, ...(await rollbackMigration(root)) });
    const report = await migrateLegacyVault(root, { retire: all.includes('--retire') });
    return out(
      { ok: report.problems.length === 0, ...report },
      report.problems.length === 0 ? 0 : 1,
    );
  }
  if (!root)
    return out({ ok: false, error: 'No vault folder is set yet. Choose one in Gateway Setup.' }, 1);
  if (cmd === 'export' && sub === 'register') {
    const format = (flag(rest, '--format') ?? 'xlsx') as RegisterFormat;
    if (!['xlsx', 'csv', 'pdf'].includes(format))
      return out({ ok: false, error: 'format must be xlsx, csv or pdf.' }, 1);
    return out({ ok: true, path: await exportRegister(root, format) });
  }
  if (cmd === 'export' && sub === 'person') {
    const q = {
      consentRefId: flag(rest, '--ref'),
      contact: flag(rest, '--contact'),
      subjectKey: flag(rest, '--subject'),
      localReference: flag(rest, '--local'),
    };
    if (!q.consentRefId && !q.contact && !q.subjectKey && !q.localReference) {
      return out({ ok: false, error: 'Give --ref, --contact, --subject or --local.' }, 1);
    }
    try {
      return out({ ok: true, ...(await exportSubject(root, q)) });
    } catch (err) {
      if (err instanceof Error && err.message === 'NO_MATCHING_RECORDS')
        return out({ ok: false, error: 'No records match that search.' }, 1);
      throw err;
    }
  }
  return out(
    {
      ok: false,
      error:
        'Usage: status | export register --format xlsx|csv|pdf | export person --ref|--contact|--subject|--local <value> | migrate [--retire|--rollback] [--vault <folder>]',
    },
    1,
  );
}

if (require.main === module) {
  main().catch((err: unknown) =>
    out({ ok: false, error: err instanceof Error ? err.message : 'Vault command failed.' }, 1),
  );
}
