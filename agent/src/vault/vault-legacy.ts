/**
 * The vault layout used until 2026-12 (01_consent_records/receipts/*.json and
 * 03_purpose_records/<key>/<folder>/record.json). Kept ONLY so that:
 *   - the migration (vault-migrate.ts) can read it and copy it into the
 *     workbook + customer folders, and
 *   - a withdrawal/erasure also reaches a copy of it that still exists (left in
 *     place before the migration is retired, or inside the pre-migration
 *     rollback archive in 03_Backups) — erased data must not survive anywhere.
 * Nothing new is ever written in this format.
 */
import { readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { VaultTask } from '@dpdp/shared';
import { decryptBackup, encryptBackup, ENCRYPTED_SUFFIX } from './backup-crypto';
import {
  CONSENT_REF_RE,
  PURPOSE_KEY_RE,
  exists,
  isLockedError,
  writeFileAtomically,
} from './vault-store';

/** File access for a legacy-format copy: plain (folders still in the vault
 *  root, before retirement) or the encrypted pre-migration archive. */
export interface LegacyIo {
  read(file: string): Promise<Buffer>;
  write(file: string, data: Buffer): Promise<void>;
  remove(file: string): Promise<void>;
  list(dir: string): Promise<string[]>;
}

export const plainIo: LegacyIo = {
  read: (f) => readFile(f),
  write: (f, d) => writeFile(f, d),
  remove: (f) => rm(f, { force: true }),
  list: (d) => readdir(d),
};

/** Archive files are stored as <name>.enc (backup key, see backup-crypto.ts).
 *  A plain file left by an interrupted encryption is still read, and is
 *  replaced by its encrypted form on the next write. */
export const archiveIo: LegacyIo = {
  async read(f) {
    if (await exists(f + ENCRYPTED_SUFFIX))
      return decryptBackup(await readFile(f + ENCRYPTED_SUFFIX));
    return readFile(f);
  },
  async write(f, d) {
    await writeFileAtomically(f + ENCRYPTED_SUFFIX, encryptBackup(d));
    await rm(f, { force: true });
  },
  async remove(f) {
    await rm(f + ENCRYPTED_SUFFIX, { force: true });
    await rm(f, { force: true });
  },
  async list(d) {
    return [
      ...new Set(
        (await readdir(d)).map((n) =>
          n.endsWith(ENCRYPTED_SUFFIX) ? n.slice(0, -ENCRYPTED_SUFFIX.length) : n,
        ),
      ),
    ];
  },
};

/** Encrypts every file under `dir` in place (file -> file.enc). */
export async function encryptTree(dir: string): Promise<number> {
  let n = 0;
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) n += await encryptTree(p);
    else if (e.isFile() && !e.name.endsWith(ENCRYPTED_SUFFIX)) {
      await archiveIo.write(p, await readFile(p));
      n += 1;
    }
  }
  return n;
}

/** Decrypts every file.enc under `dir` back to file (rollback). */
export async function decryptTree(dir: string): Promise<number> {
  let n = 0;
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) n += await decryptTree(p);
    else if (e.isFile() && e.name.endsWith(ENCRYPTED_SUFFIX)) {
      const plain = p.slice(0, -ENCRYPTED_SUFFIX.length);
      await writeFileAtomically(plain, decryptBackup(await readFile(p)));
      await rm(p, { force: true });
      n += 1;
    }
  }
  return n;
}

export interface LegacyReceipt {
  consentRefId: string;
  subjectKey: string;
  customerName?: string | null;
  contact: string | null;
  localReference: string | null;
  captureChannel: string;
  language: string;
  submittedAt: string;
  writtenAt?: string;
  form: { id: string; name: string };
  businessName: string | null;
  publishedContacts?: {
    dpo: { fullName: string; email: string } | null;
    grievanceOfficer: { fullName: string; email: string } | null;
  };
  purposes: Array<{
    purposeId: string;
    purposeKey: string;
    label: string;
    legalBasis: string;
    outcome: 'GRANTED' | 'NOT_GRANTED' | 'STATUTORY';
    noticeVersionId?: string;
    recordFolder: string | null;
    fileCount?: number;
    retentionUntil?: string | null;
  }>;
  discardedFields?: number;
}

export interface LegacyFile {
  fileId: string;
  fieldLabel: string;
  originalFilename: string;
  storedFilename: string;
  contentType: string | null;
  bytes: number;
  sha256: string;
  createdAt: string;
  erasedAt?: string;
}

export interface LegacyPurposeRecord {
  consentRefId: string;
  purposeId: string;
  purposeKey: string;
  purposeLabel: string;
  legalBasis: string;
  status: string;
  statutoryHold: boolean;
  statutoryHoldReason: string | null;
  retentionUntil: string | null;
  noticeVersionId?: string;
  createdAt?: string;
  values: Array<{ fieldId?: string; label: string; value: string }>;
  files: LegacyFile[];
  history: Array<{ at: string; status: string; note?: string; taskId?: string }>;
}

function within(base: string, ...segments: string[]): string {
  const root = path.resolve(base);
  const target = path.resolve(root, ...segments);
  if (target !== root && !target.startsWith(root + path.sep))
    throw new Error('VAULT_PATH_NOT_ALLOWED');
  return target;
}

export const LEGACY_RECEIPTS = ['01_consent_records', 'receipts'] as const;
export const LEGACY_EVENTS = ['01_consent_records', 'consent_events.jsonl'] as const;

const RECORD_FOLDER_RE = /^03_purpose_records\/([a-z0-9][a-z0-9_]{1,39})\/([^/\\]+)$/;

/** Path segments of a legacy purpose record folder (as the old readers did). */
export function legacyRecordFolder(
  purpose: { purposeKey: string; recordFolder: string | null },
  consentRefId: string,
): string[] | null {
  if (!purpose.recordFolder || !CONSENT_REF_RE.test(consentRefId)) return null;
  const m = RECORD_FOLDER_RE.exec(purpose.recordFolder);
  if (
    m &&
    m[1] === purpose.purposeKey &&
    (m[2] === consentRefId || m[2]!.endsWith(`__${consentRefId}`))
  ) {
    return ['03_purpose_records', m[1], m[2]!];
  }
  return PURPOSE_KEY_RE.test(purpose.purposeKey)
    ? ['03_purpose_records', purpose.purposeKey, consentRefId]
    : null;
}

export async function listLegacyReceipts(
  base: string,
  io: LegacyIo = plainIo,
): Promise<LegacyReceipt[]> {
  let names: string[] = [];
  try {
    names = await io.list(within(base, ...LEGACY_RECEIPTS));
  } catch {
    return [];
  }
  const out: LegacyReceipt[] = [];
  for (const n of names.filter((x) => /^CR-[A-Z0-9]{8}\.json$/.test(x)).sort()) {
    try {
      const r = JSON.parse(
        (await io.read(within(base, ...LEGACY_RECEIPTS, n))).toString('utf8'),
      ) as LegacyReceipt;
      if (CONSENT_REF_RE.test(r.consentRefId) && `${r.consentRefId}.json` === n) out.push(r);
    } catch {
      // a damaged receipt is reported by the migration, never fatal
    }
  }
  return out.sort((a, b) => a.submittedAt.localeCompare(b.submittedAt));
}

export async function countLegacyReceiptFiles(base: string): Promise<number> {
  try {
    return (await readdir(within(base, ...LEGACY_RECEIPTS))).filter((x) =>
      /^CR-[A-Z0-9]{8}\.json$/.test(x),
    ).length;
  } catch {
    return 0;
  }
}

export async function readLegacyPurposeRecord(
  base: string,
  purpose: { purposeKey: string; recordFolder: string | null },
  consentRefId: string,
  io: LegacyIo = plainIo,
): Promise<{ record: LegacyPurposeRecord; folder: string[] } | null> {
  const folder = legacyRecordFolder(purpose, consentRefId);
  if (!folder) return null;
  try {
    const record = JSON.parse(
      (await io.read(within(base, ...folder, 'record.json'))).toString('utf8'),
    ) as LegacyPurposeRecord;
    return { record, folder };
  } catch {
    return null;
  }
}

export function legacyFilePath(base: string, folder: string[], storedFilename: string): string {
  if (!/^[^\\/:*?"<>|]{1,200}$/.test(storedFilename)) throw new Error('VAULT_PATH_NOT_ALLOWED');
  return within(base, ...folder, storedFilename);
}

/**
 * Applies a withdrawal/erasure to a legacy-format copy at `base` (same rules
 * as the vault: CONSENT purpose -> files deleted, values dropped; statutory ->
 * flagged HELD). When nothing of a receipt is kept any more, its name, contact
 * and local reference are removed too. Returns the number of purposes erased.
 */
/**
 * Renames `03_purpose_records/<key>/<Name>__<CR>` folders to `<key>/<CR>` and
 * returns the receipt pointing at the new names (the caller writes it). Folder
 * names are not encrypted, so this is also done to the whole rollback archive.
 */
export async function unnameRecordFolders(
  base: string,
  receipt: LegacyReceipt,
): Promise<LegacyReceipt> {
  const purposes = [];
  for (const p of receipt.purposes) {
    const folder = legacyRecordFolder(p, receipt.consentRefId);
    if (!folder || folder[2] === receipt.consentRefId) {
      purposes.push(p);
      continue;
    }
    const to = ['03_purpose_records', folder[1]!, receipt.consentRefId];
    if ((await exists(within(base, ...folder))) && !(await exists(within(base, ...to)))) {
      await rename(within(base, ...folder), within(base, ...to));
    }
    purposes.push({ ...p, recordFolder: to.join('/') });
  }
  return { ...receipt, purposes };
}

/** Before an archive is encrypted: no person's name left in any folder name. */
export async function unnameArchive(base: string): Promise<void> {
  for (const receipt of await listLegacyReceipts(base)) {
    const renamed = await unnameRecordFolders(base, receipt);
    if (JSON.stringify(renamed) !== JSON.stringify(receipt)) {
      await writeFile(
        within(base, ...LEGACY_RECEIPTS, `${receipt.consentRefId}.json`),
        JSON.stringify(renamed, null, 2),
      );
    }
  }
}

export async function applyLegacyErasure(
  base: string,
  task: VaultTask,
  at: string,
  io: LegacyIo = plainIo,
): Promise<number> {
  const receipts = (await listLegacyReceipts(base, io)).filter(
    (r) => r.subjectKey === task.subjectKey,
  );
  let erased = 0;
  for (const receipt of receipts) {
    let stillKept = false;
    for (const p of receipt.purposes) {
      const found = await readLegacyPurposeRecord(base, p, receipt.consentRefId, io);
      if (!found) continue;
      const { record, folder } = found;
      const targeted = task.kind === 'ERASURE' || p.purposeId === task.purposeId;
      if (!targeted || record.legalBasis === 'STATUTORY_OR_SERVICE') {
        if (record.status !== 'ERASED') stillKept = true;
        if (targeted && record.status !== 'HELD') {
          record.status = 'HELD';
          record.history = [...(record.history ?? []), { at, status: 'HELD', taskId: task.id }];
          await io.write(
            within(base, ...folder, 'record.json'),
            Buffer.from(JSON.stringify(record, null, 2)),
          );
        }
        continue;
      }
      if (record.status !== 'ERASED' || (record.values ?? []).length > 0) {
        for (const f of record.files ?? []) {
          try {
            await io.remove(legacyFilePath(base, folder, f.storedFilename));
          } catch (err) {
            if (isLockedError(err)) throw err;
          }
        }
        record.values = [];
        record.files = (record.files ?? []).map((f) => ({
          ...f,
          originalFilename: '',
          erasedAt: f.erasedAt ?? at,
        }));
        record.status = 'ERASED';
        record.history = [...(record.history ?? []), { at, status: 'ERASED', taskId: task.id }];
        await io.write(
          within(base, ...folder, 'record.json'),
          Buffer.from(JSON.stringify(record, null, 2)),
        );
        erased += 1;
      }
    }
    const named = receipt.purposes.some(
      (p) => p.recordFolder && !p.recordFolder.endsWith(`/${receipt.consentRefId}`),
    );
    if (
      !stillKept &&
      (receipt.customerName || receipt.contact || receipt.localReference || named)
    ) {
      // The person's name is also in the record folder names: renamed to the
      // bare Consent ID, like the customer folder in the new layout.
      const scrubbed = {
        ...(await unnameRecordFolders(base, receipt)),
        customerName: null,
        contact: null,
        localReference: null,
      };
      await io.write(
        within(base, ...LEGACY_RECEIPTS, `${receipt.consentRefId}.json`),
        Buffer.from(JSON.stringify(scrubbed, null, 2)),
      );
    }
  }
  return erased;
}
