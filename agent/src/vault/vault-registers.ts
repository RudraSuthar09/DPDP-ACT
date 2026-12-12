/**
 * The seven consolidated register workbooks, one per register, each in its
 * own register folder:
 *
 *   <vault>\01_Registers\Consent\Consent_Register.xlsx           (+ the customers' answers)
 *   <vault>\01_Registers\Data_Inventory\Data_Inventory.xlsx
 *   <vault>\01_Registers\Data_Breach\Data_Breach_Tracker.xlsx
 *   <vault>\01_Registers\Data_Principal_Requests\Data_Principal_Request_Register.xlsx
 *   <vault>\01_Registers\Grievances\Grievance_Register.xlsx
 *   <vault>\01_Registers\Third_Party_Processors\Third_Party_Processor_Register.xlsx
 *   <vault>\01_Registers\Compliance_Checklist\DPDP_Compliance_Checklist.xlsx
 *
 * At every sync the rows of DPDP's own records are regenerated from the
 * register snapshot (an edited record updates its row; a retried sync never
 * adds a duplicate), and every entry added or imported in DPDP is kept exactly
 * as it is (register-store.ts). Personal values ('vault' columns: names,
 * customer references) come from this vault only and are written only into
 * this vault. An erased person's name is gone from the consent workbook, so
 * it can never be written back.
 *
 * Writes are atomic and followed by an encrypted backup. If a workbook is
 * open in Excel, the previous file stays intact and the write is retried on
 * the next sync.
 */
import { createHash } from 'node:crypto';
import { stat } from 'node:fs/promises';
import {
  REGISTERS,
  REGISTER_KEYS,
  type RegisterKey,
  type RegisterSnapshot,
  type RegisterSnapshotRow,
} from '@dpdp/shared';
import { loadConsentStoreReadOnly, workbookPath } from './consent-workbook';
import { syncRegister } from './register-store';
import { vaultPath, withVaultLock } from './vault-store';
import { identityIndex } from './vault-view';

export interface RegisterWriteOutcome {
  key: RegisterKey;
  fileName: string;
  rows: number;
  status: 'written' | 'unchanged' | 'locked' | 'failed';
  error?: string;
}

/** Fills the 'vault' columns of each row from Consent_Register.xlsx. */
export function fillVaultColumns(
  key: RegisterKey,
  rows: RegisterSnapshotRow[],
  index: ReturnType<typeof identityIndex>,
): Array<{ id: string; cells: Record<string, string> }> {
  return rows.map((row) => {
    const cells = { ...row.cells };
    const identity = row.vaultMatch?.consentRefId
      ? index.byRef.get(row.vaultMatch.consentRefId)
      : row.vaultMatch?.subjectKey
        ? index.bySubject.get(row.vaultMatch.subjectKey)
        : undefined;
    for (const c of REGISTERS[key].columns) {
      if (c.source !== 'vault') continue;
      cells[c.name] =
        (c.name === 'Data Principal Name' ? identity?.customerName : identity?.localReference) ??
        '';
    }
    return { id: row.id, cells };
  });
}

async function stampOf(file: string): Promise<string> {
  return stat(file).then(
    (s) => `${s.mtimeMs}:${s.size}`,
    () => 'missing',
  );
}

function registerFile(root: string, key: RegisterKey): string {
  if (key === 'consent') return workbookPath(root);
  return vaultPath(root, '01_Registers', REGISTERS[key].folder, REGISTERS[key].fileName);
}

/**
 * Brings every register workbook up to date with the snapshot. A register
 * is skipped without even being read when neither the snapshot rows nor its
 * files changed since the last successful write (`lastWritten` keeps one
 * fingerprint per register). One register failing never stops the others.
 */
export function writeRegisterWorkbooks(
  root: string,
  snapshot: RegisterSnapshot,
  lastWritten: Map<string, string>,
  now = new Date(),
  log: (line: string) => void = () => undefined,
): Promise<RegisterWriteOutcome[]> {
  if (snapshot?.format !== 'dpdp-register-snapshot' || snapshot.version !== 1) {
    return Promise.reject(new Error('VAULT_REGISTER_SNAPSHOT_FORMAT'));
  }
  return withVaultLock(root, async () => {
    const outcomes: RegisterWriteOutcome[] = [];
    const org = snapshot.organisationName ?? '';
    const store = await loadConsentStoreReadOnly(root).catch(() => null);
    const index = identityIndex(store);
    for (const key of REGISTER_KEYS) {
      const rows = fillVaultColumns(
        key,
        snapshot.registers.find((r) => r.key === key)?.rows ?? [],
        index,
      );
      const files = `${await stampOf(registerFile(root, key))}|${await stampOf(vaultPath(root, '04_System', 'registers', `${key}.json`))}`;
      const fingerprint = createHash('sha256')
        .update(JSON.stringify(rows) + org + files)
        .digest('hex');
      if (lastWritten.get(key) === fingerprint) {
        outcomes.push({
          key,
          fileName: REGISTERS[key].fileName,
          rows: rows.length,
          status: 'unchanged',
        });
        continue;
      }
      const outcome = await syncRegister(root, key, rows, org, now, log);
      if (outcome.status === 'written' || outcome.status === 'unchanged') {
        const after = `${await stampOf(registerFile(root, key))}|${await stampOf(vaultPath(root, '04_System', 'registers', `${key}.json`))}`;
        lastWritten.set(
          key,
          createHash('sha256')
            .update(JSON.stringify(rows) + org + after)
            .digest('hex'),
        );
      }
      outcomes.push({
        key,
        fileName: outcome.fileName,
        rows: outcome.rows,
        status: outcome.status,
        ...(outcome.error ? { error: outcome.error } : {}),
      });
    }
    return outcomes;
  });
}
