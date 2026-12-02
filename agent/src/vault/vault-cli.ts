/**
 * Vault command line, run by Gateway Setup as the signed-in Windows user (NOT
 * elevated, NOT the service). Reads the vault folder from config.json and
 * prints one JSON line:
 *
 *   node vault-cli.js status
 *   node vault-cli.js export register --format xlsx|csv|pdf
 *   node vault-cli.js export person --ref CR-XXXXXXXX | --contact <mobile/email> | --subject <key> | --local <ref>
 *
 * Exports are written into <vault>/05_exports/ (the user has write access to
 * that folder only; see gateway-installer/service/elevated-helper.ps1).
 */
import { resolveAgentConfig } from '../config-resolve';
import { exportRegister, exportSubject, type RegisterFormat } from './vault-export';
import { listReceipts } from './vault-store';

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

async function main(): Promise<void> {
  const [cmd, sub, ...rest] = process.argv.slice(2);
  const root = vaultRootFromConfig();
  if (cmd === 'status') {
    if (!root) return out({ ok: true, configured: false });
    const receipts = await listReceipts(root);
    return out({ ok: true, configured: true, vaultRoot: root, submissions: receipts.length });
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
        'Usage: status | export register --format xlsx|csv|pdf | export person --ref|--contact|--subject|--local <value>',
    },
    1,
  );
}

if (require.main === module) {
  main().catch((err: unknown) =>
    out({ ok: false, error: err instanceof Error ? err.message : 'Vault command failed.' }, 1),
  );
}
