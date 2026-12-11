/**
 * The local compliance vault — the ONE folder the Gateway service writes a
 * business's consent records into (layout: @dpdp/shared vault.ts).
 *
 *   01_Registers/Consent/Consent_Register.xlsx   the submitted answers (authoritative)
 *   01_Registers/Consent/Customers/<Name>__<CR>/ Consent_Receipt.pdf + documents
 *   04_System/consent_events.jsonl               append-only, pseudonymous
 *   04_System/notices/<id>.json                  write-once notice snapshots
 *
 * Rules this file enforces:
 *   - ONE writer: every change to the vault runs under withVaultLock(), so a
 *     submission, a withdrawal/erasure task, the register sync and the
 *     migration can never interleave and corrupt a workbook.
 *   - a submission is idempotent: documents and the receipt PDF are written
 *     first, the workbook LAST — its Submissions row means "done", so a
 *     retried delivery either finds the row or redoes the same writes.
 *   - the delivery is acknowledged only after the workbook rename succeeded
 *     (and was flushed to disk), so an acknowledged submission is durable.
 *   - fields of an OPTIONAL purpose the person did not tick are discarded,
 *     never written (data minimisation).
 *   - every path segment is validated or sanitised; nothing can escape root.
 *   - no customer-submitted value is ever written to a JSON file.
 */
import { createHash } from 'node:crypto';
import { appendFile, mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  REGISTERS,
  VAULT_FOLDERS,
  type VaultConsentEventLine,
  type VaultFileMetadata,
  type VaultPurposeEntry,
  type VaultSubmissionRecord,
} from '@dpdp/shared';

export const CONSENT_REF_RE = /^CR-[23456789ABCDEFGHJKMNPQRSTVWXYZ]{8}$/;
export const PURPOSE_KEY_RE = /^[a-z0-9][a-z0-9_]{1,39}$/;
const NOTICE_ID_RE = /^[0-9a-f-]{36}$/i;

export const EVENTS_FILE = 'consent_events.jsonl';
export const SYSTEM_DIR = '04_System';
export const EXPORTS_DIR = '02_Exports';
export const BACKUPS_DIR = '03_Backups';
export const CONSENT_DIR = ['01_Registers', 'Consent'] as const;
export const CUSTOMERS_DIR = ['01_Registers', 'Consent', 'Customers'] as const;
export const RECEIPT_PDF = 'Consent_Receipt.pdf';

export function vaultPath(root: string, ...segments: string[]): string {
  const resolvedRoot = path.resolve(root);
  const target = path.resolve(resolvedRoot, ...segments);
  if (target !== resolvedRoot && !target.startsWith(resolvedRoot + path.sep)) {
    throw new Error('VAULT_PATH_NOT_ALLOWED');
  }
  return target;
}

/** A file/folder name safe on Windows: no reserved characters, no dots-only,
 *  bounded length. Used only for names derived from user input (filenames). */
export function safeName(name: string, fallback = 'file'): string {
  // Control characters (U+0000–U+001F) are replaced by a code-point check
  // instead of a regex range (no-control-regex); same set, same result.
  const cleaned = Array.from(name, (ch) => (ch.charCodeAt(0) <= 0x1f ? '_' : ch))
    .join('')
    .replace(/[<>:"/\\|?*]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '')
    .slice(0, 80);
  return cleaned && !/^\.+$/.test(cleaned) ? cleaned : fallback;
}

// --- the single writer ---------------------------------------------------------

const locks = new Map<string, Promise<unknown>>();

/** Runs `fn` after every earlier vault write for the same root has settled.
 *  The Gateway service is one process, so this serialises all vault writers. */
export function withVaultLock<T>(root: string, fn: () => Promise<T>): Promise<T> {
  const key = path.resolve(root).toLowerCase();
  const previous = locks.get(key) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(fn);
  const settled = run.catch(() => undefined);
  locks.set(key, settled);
  void settled.then(() => {
    if (locks.get(key) === settled) locks.delete(key);
  });
  return run;
}

// --- layout & low-level file helpers ------------------------------------------------

/** Creates the vault root, its four folders and the six register folders (idempotent). */
export async function ensureVaultLayout(root: string): Promise<void> {
  await mkdir(vaultPath(root), { recursive: true });
  for (const f of VAULT_FOLDERS) await mkdir(vaultPath(root, f), { recursive: true });
  for (const def of Object.values(REGISTERS)) {
    await mkdir(vaultPath(root, '01_Registers', def.folder), { recursive: true });
  }
  await mkdir(vaultPath(root, ...CUSTOMERS_DIR), { recursive: true });
  await mkdir(vaultPath(root, SYSTEM_DIR, 'notices'), { recursive: true });
  await mkdir(vaultPath(root, SYSTEM_DIR, 'tasks'), { recursive: true });
}

/**
 * Proves the vault can actually be WRITTEN (not just that its folders exist):
 * creates, reads back and deletes a small file in 04_System. Creating folders
 * succeeds on folders that already exist even when no file inside can be
 * written, so the folder check alone could report a vault "ready" that
 * refuses every submission. Throws the underlying error (e.g. EPERM).
 */
export async function probeVaultWritable(root: string): Promise<void> {
  const probe = vaultPath(root, SYSTEM_DIR, `.write-probe-${process.pid}`);
  try {
    await writeFile(probe, 'probe', { flag: 'w' });
    if ((await readFile(probe, 'utf8')) !== 'probe') throw new Error('VAULT_PROBE_MISMATCH');
  } finally {
    await rm(probe, { force: true }).catch(() => undefined);
  }
}

export async function exists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

/** Write-once: creates the file, or does nothing if it already exists. */
export async function writeOnce(p: string, content: string | Buffer): Promise<boolean> {
  try {
    await writeFile(p, content, { flag: 'wx' });
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw err;
  }
}

/** Writes `bytes` to `target` atomically and durably: a temp file in the same
 *  folder, flushed to disk, then renamed over the old file. On failure the old
 *  file is untouched and the temp file removed. */
export async function writeFileAtomically(target: string, bytes: Buffer | string): Promise<void> {
  const temp = `${target}.${process.pid}.${Date.now()}.tmp`;
  const handle = await open(temp, 'w');
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await rename(temp, target);
  } catch (err) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw err;
  }
}

export function isLockedError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException).code;
  return code === 'EBUSY' || code === 'EPERM' || code === 'EACCES';
}

export function addMonths(iso: string, months: number): string {
  const d = new Date(iso);
  d.setMonth(d.getMonth() + months);
  return d.toISOString();
}

/** Whether this purpose's data is kept in the vault for this submission. */
export function purposeIsKept(p: VaultPurposeEntry): boolean {
  return p.legalBasis === 'STATUTORY_OR_SERVICE' || p.granted === true;
}

// --- human-readable customer folders --------------------------------------------
//
// A customer folder is `<Customer_Name>__<consentRefId>` so an owner can spot
// whose documents these are in File Explorer; `<consentRefId>` alone when no
// name was collected (and after a full erasure). The consent reference stays
// the unique key, and every reader follows the folder recorded in the
// workbook's Submissions sheet.

const NAME_LABEL_RE = /\bname\b/i;
const NOT_A_PERSON_NAME_RE =
  /\b(company|business|firm|hotel|father|mother|spouse|nominee|file|user)\b/i;

/** The first text value labelled as a person's name ("Full name", "Guest
 *  name"...). Stays in the local vault. */
export function nameFromValues(values: Array<{ label: string; value?: string }>): string | null {
  for (const v of values) {
    if (
      typeof v.value === 'string' &&
      v.value.trim() &&
      NAME_LABEL_RE.test(v.label) &&
      !NOT_A_PERSON_NAME_RE.test(v.label)
    ) {
      return v.value.trim();
    }
  }
  return null;
}

export function customerNameOf(record: VaultSubmissionRecord): string | null {
  return nameFromValues(
    record.purposes.flatMap((p) => p.fields.map((f) => ({ label: f.label, value: f.textValue }))),
  );
}

/** `<Sanitized_Name>__<consentRefId>`, or `<consentRefId>` without a name.
 *  Windows-unsafe characters, control characters, spaces and dots become `_`;
 *  at most 40 characters of name. Deterministic, so a retry hits the same folder. */
export function personFolderName(name: string | null, consentRefId: string): string {
  const cleaned = Array.from((name ?? '').normalize('NFKC'), (ch) =>
    ch.charCodeAt(0) <= 0x1f || /[<>:"/\\|?*.\s]/.test(ch) ? '_' : ch,
  )
    .join('')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40)
    .replace(/_+$/g, '');
  return cleaned ? `${cleaned}__${consentRefId}` : consentRefId;
}

/** A customer folder name recorded in the workbook is accepted only if it is
 *  one plain folder name ending in this consent reference. */
export function customerFolderSegments(folder: string, consentRefId: string): string[] | null {
  if (!CONSENT_REF_RE.test(consentRefId)) return null;
  if (!folder || /[\\/:*?"<>|]/.test(folder) || folder.startsWith('.')) return null;
  if (folder !== consentRefId && !folder.endsWith(`__${consentRefId}`)) return null;
  return [...CUSTOMERS_DIR, folder];
}

/** `<purposeKey>__<Field_label><.ext>` — readable, unique within the folder
 *  (a counter is added for a repeated label), deterministic for a retry. */
export function documentFileName(
  purposeKey: string,
  fieldLabel: string,
  originalFilename: string,
  taken: Set<string>,
): string {
  const ext = path.extname(originalFilename).toLowerCase();
  const safeExt = /^\.[a-z0-9]{1,8}$/.test(ext) ? ext : '';
  const label =
    safeName(fieldLabel, 'Document')
      .replace(/[\s.]+/g, '_')
      .replace(/[()[\]{}'",;]+/g, '')
      .replace(/_+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 50) || 'Document';
  const base = `${purposeKey}__${label}`;
  let name = `${base}${safeExt}`;
  for (let n = 2; taken.has(name.toLowerCase()); n += 1) name = `${base}_${n}${safeExt}`;
  taken.add(name.toLowerCase());
  return name;
}

export function validateRecord(record: VaultSubmissionRecord): void {
  if (record?.format !== 'dpdp-vault-submission' || record.version !== 1)
    throw new Error('VAULT_RECORD_FORMAT');
  if (!CONSENT_REF_RE.test(record.consentRefId)) throw new Error('VAULT_RECORD_REF');
  for (const p of record.purposes) {
    if (!PURPOSE_KEY_RE.test(p.purposeKey)) throw new Error('VAULT_RECORD_PURPOSE_KEY');
    if (!NOTICE_ID_RE.test(p.noticeVersionId)) throw new Error('VAULT_RECORD_NOTICE');
  }
}

// --- the append-only event log (pseudonymous ids only) -------------------------------

export async function readEventLines(root: string): Promise<VaultConsentEventLine[]> {
  try {
    const text = await readFile(vaultPath(root, SYSTEM_DIR, EVENTS_FILE), 'utf8');
    return text
      .split('\n')
      .filter((l) => l.trim())
      .flatMap((l) => {
        try {
          const parsed = JSON.parse(l) as VaultConsentEventLine;
          return parsed.type === 'CONSENT_EVENT' ? [parsed] : [];
        } catch {
          return [];
        }
      });
  } catch {
    return [];
  }
}

/** Every line of 04_System/consent_events.jsonl, whatever its type. */
export async function readAllEventLines(root: string): Promise<Array<Record<string, unknown>>> {
  try {
    const text = await readFile(vaultPath(root, SYSTEM_DIR, EVENTS_FILE), 'utf8');
    return text
      .split('\n')
      .filter((l) => l.trim())
      .flatMap((l) => {
        try {
          const parsed = JSON.parse(l) as unknown;
          return parsed && typeof parsed === 'object' ? [parsed as Record<string, unknown>] : [];
        } catch {
          return [];
        }
      });
  } catch {
    return [];
  }
}

/** Identity of a log line: a retried write never duplicates an event. */
function eventKey(line: Record<string, unknown>): string {
  return [line.type, line.status, line.consentRefId, line.purposeId, line.taskId, line.eventId]
    .map((v) => String(v ?? ''))
    .join('|');
}

/** Appends the lines whose identity is not already in the log. */
export async function appendEventLines(root: string, lines: object[]): Promise<number> {
  if (lines.length === 0) return 0;
  const file = vaultPath(root, SYSTEM_DIR, EVENTS_FILE);
  const existing = new Set<string>();
  try {
    for (const l of (await readFile(file, 'utf8')).split('\n')) {
      if (!l.trim()) continue;
      try {
        existing.add(eventKey(JSON.parse(l) as Record<string, unknown>));
      } catch {
        // a damaged line is kept as it is, never rewritten
      }
    }
  } catch {
    // no log yet
  }
  const fresh = lines.filter((l) => {
    const k = eventKey(l as Record<string, unknown>);
    if (existing.has(k)) return false;
    existing.add(k);
    return true;
  });
  if (fresh.length > 0) {
    await mkdir(vaultPath(root, SYSTEM_DIR), { recursive: true });
    await appendFile(file, fresh.map((l) => JSON.stringify(l)).join('\n') + '\n');
  }
  return fresh.length;
}

export function fileSha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** A stable id for a stored document (same inputs -> same id on a retry). */
export function documentId(
  consentRefId: string,
  purposeId: string,
  fieldId: string,
  n: number,
): string {
  const h = createHash('sha256')
    .update(`${consentRefId}|${purposeId}|${fieldId}|${n}`)
    .digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

export interface VaultWriteResult {
  alreadyWritten: boolean;
  customerFolder: string | null;
  /** Purposes whose data was kept (ACTIVE). */
  purposesKept: number;
  files: VaultFileMetadata[];
  discardedFields: number;
  eventsAppended: number;
}
