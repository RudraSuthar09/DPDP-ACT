/**
 * The six consolidated register workbooks, one per register, each in its own
 * register folder:
 *
 *   <vault>\01_Registers\Consent\Consent_Register.xlsx           (sheet "Consent Register")
 *   <vault>\01_Registers\Data_Inventory\Data_Inventory.xlsx
 *   <vault>\01_Registers\Data_Breach\Data_Breach_Tracker.xlsx
 *   <vault>\01_Registers\Data_Principal_Requests\Data_Principal_Request_Register.xlsx
 *   <vault>\01_Registers\Grievances\Grievance_Register.xlsx
 *   <vault>\01_Registers\Third_Party_Processors\Third_Party_Processor_Register.xlsx
 *
 * Each register sheet is REGENERATED from the source of truth (the platform's
 * register snapshot + the names kept in Consent_Register.xlsx), never appended
 * to — so an edited record updates its row, and a retried sync can never add
 * a duplicate. Rows are keyed and ordered by the record's generated ID.
 *
 * The consent workbook also holds the customers' submitted answers: the sync
 * replaces ONLY its "Consent Register" sheet, under the single vault writer
 * lock, and never touches the answer sheets. The other five files contain
 * only their register and are rewritten whole.
 *
 * Writes are atomic: a temp file in the same folder, then a rename over the
 * old file. If the rename fails (typically the workbook is open in Excel), the
 * previous file stays intact and the write is retried on the next sync.
 *
 * Personal values added here ('vault' columns: names, customer references)
 * come from this vault only and are written only into this vault. An erased
 * person's name is gone from the workbook, so it can never be written back.
 */
import { createHash } from 'node:crypto';
import { mkdir, stat } from 'node:fs/promises';
import * as XLSX from 'xlsx';
import {
  REGISTERS,
  type RegisterKey,
  type RegisterSnapshot,
  type RegisterSnapshotRow,
} from '@dpdp/shared';
import {
  consentWorkbookReplaceable,
  loadConsentStoreForWrite,
  saveConsentStore,
  workbookPath,
  type ConsentStore,
} from './consent-workbook';
import {
  exists,
  isLockedError,
  vaultPath,
  withVaultLock,
  writeFileAtomically,
} from './vault-store';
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
): Array<Record<string, string>> {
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
    return cells;
  });
}

/** Sheet matrix: title row, blank row, header row, then one row per record. */
export function registerMatrix(
  key: RegisterKey,
  organisationName: string,
  rows: Array<Record<string, string>>,
): string[][] {
  const def = REGISTERS[key];
  const header = def.columns.map((c) => c.name);
  const title = organisationName ? `${def.title} — ${organisationName}` : def.title;
  const sorted = [...rows].sort((a, b) =>
    (a[def.idColumn] ?? '').localeCompare(b[def.idColumn] ?? '', 'en', { numeric: true }),
  );
  return [[title], [], header, ...sorted.map((r) => header.map((h) => r[h] ?? ''))];
}

export function buildWorkbook(matrix: string[][], generatedAt: string): Buffer {
  const ws = XLSX.utils.aoa_to_sheet(matrix);
  const header = matrix[2] ?? [];
  ws['!cols'] = header.map((h, i) => {
    const longest = Math.max(
      h.length,
      ...matrix.slice(3).map((r) => Math.min((r[i] ?? '').length, 60)),
    );
    return { wch: Math.max(12, Math.min(longest + 2, 62)) };
  });
  if (header.length > 0) {
    ws['!autofilter'] = {
      ref: XLSX.utils.encode_range({
        s: { r: 2, c: 0 },
        e: { r: Math.max(2, matrix.length - 1), c: header.length - 1 },
      }),
    };
  }
  const about = XLSX.utils.aoa_to_sheet([
    ['About this file'],
    [],
    [
      'Kept up to date automatically by the DPDP Gateway from your DPDP workspace and your local vault.',
    ],
    ['Edit records in DPDP — changes made directly in this file are replaced at the next update.'],
    ['Last updated', generatedAt],
  ]);
  about['!cols'] = [{ wch: 20 }, { wch: 40 }];
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Register');
  XLSX.utils.book_append_sheet(wb, about, 'About');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
}

export { writeFileAtomically };

function trimRows(matrix: string[][]): string[][] {
  return matrix.map((r) => {
    const row = r.map((c) => c ?? '');
    while (row.length > 0 && row[row.length - 1] === '') row.pop();
    return row;
  });
}

function errorCode(err: unknown): string {
  const code = (err as NodeJS.ErrnoException).code;
  if (typeof code === 'string') return code;
  if (err instanceof Error && /^[A-Z_]{3,60}$/.test(err.message)) return err.message;
  return 'WRITE_FAILED';
}

/**
 * Regenerates every register workbook whose content changed since the last
 * successful write (`lastWritten` holds a fingerprint per file and is updated
 * only on success). One register failing never stops the others.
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
    const rowsOf = (key: RegisterKey) => snapshot.registers.find((r) => r.key === key)?.rows ?? [];
    const org = snapshot.organisationName ?? '';

    // 1. Consent: replace only the "Consent Register" sheet.
    let store: ConsentStore | null = null;
    const consent: RegisterWriteOutcome = {
      key: 'consent',
      fileName: REGISTERS.consent.fileName,
      rows: rowsOf('consent').length,
      status: 'unchanged',
    };
    try {
      const mtime = await stat(workbookPath(root)).then(
        (s) => String(s.mtimeMs),
        () => 'missing',
      );
      const fingerprint = createHash('sha256')
        .update(JSON.stringify(rowsOf('consent')) + org + mtime)
        .digest('hex');
      const loaded = await loadConsentStoreForWrite(root, log, now);
      store = loaded.store;
      if (lastWritten.get(consent.fileName) !== fingerprint || loaded.source !== 'file') {
        const matrix = registerMatrix(
          'consent',
          org,
          fillVaultColumns('consent', rowsOf('consent'), identityIndex(store)),
        );
        if (
          JSON.stringify(trimRows(store.register)) !== JSON.stringify(trimRows(matrix)) ||
          loaded.source !== 'file'
        ) {
          if (!(await consentWorkbookReplaceable(root))) {
            consent.status = 'locked';
          } else {
            store.register = matrix;
            await saveConsentStore(root, store, { now });
            consent.status = 'written';
          }
        }
        if (consent.status !== 'locked') {
          const after = await stat(workbookPath(root)).then(
            (s) => String(s.mtimeMs),
            () => 'missing',
          );
          lastWritten.set(
            consent.fileName,
            createHash('sha256')
              .update(JSON.stringify(rowsOf('consent')) + org + after)
              .digest('hex'),
          );
        }
      }
    } catch (err) {
      consent.status = isLockedError(err) ? 'locked' : 'failed';
      consent.error = errorCode(err);
    }
    outcomes.push(consent);

    // 2. The other five: rewritten whole when their content changed.
    const index = identityIndex(store);
    for (const key of Object.keys(REGISTERS) as RegisterKey[]) {
      if (key === 'consent') continue;
      const def = REGISTERS[key];
      const rows = rowsOf(key);
      const matrix = registerMatrix(key, org, fillVaultColumns(key, rows, index));
      const hash = createHash('sha256').update(JSON.stringify(matrix)).digest('hex');
      const outcome: RegisterWriteOutcome = {
        key,
        fileName: def.fileName,
        rows: rows.length,
        status: 'unchanged',
      };
      const target = vaultPath(root, '01_Registers', def.folder, def.fileName);
      if (lastWritten.get(def.fileName) !== hash || !(await exists(target))) {
        try {
          await mkdir(vaultPath(root, '01_Registers', def.folder), { recursive: true });
          await writeFileAtomically(target, buildWorkbook(matrix, now.toISOString()));
          lastWritten.set(def.fileName, hash);
          outcome.status = 'written';
        } catch (err) {
          outcome.status = isLockedError(err) ? 'locked' : 'failed';
          outcome.error = errorCode(err);
        }
      }
      outcomes.push(outcome);
    }
    return outcomes;
  });
}
