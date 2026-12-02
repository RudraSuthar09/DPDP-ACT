/**
 * The local compliance vault — the ONE folder the Gateway service writes a
 * business's consent records into (see @dpdp/shared vault.ts for the layout).
 *
 * Rules this file enforces:
 *   - 01_consent_records/consent_events.jsonl is APPEND-ONLY (never rewritten).
 *   - receipts and notice snapshots are WRITE-ONCE (flag 'wx'); a second
 *     write of the same receipt means "already done" and changes nothing.
 *   - a submission is idempotent: the receipt is written LAST, so a retried
 *     delivery either finds the receipt (done) or redoes the same writes.
 *   - fields of an OPTIONAL purpose the person did not tick are discarded,
 *     never written (data minimisation).
 *   - every path segment is validated or sanitised; nothing can escape root.
 */
import { createHash, randomUUID } from 'node:crypto';
import { appendFile, mkdir, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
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

/** Creates the vault root and its fixed folders (idempotent). */
export async function ensureVaultLayout(root: string): Promise<void> {
  await mkdir(vaultPath(root), { recursive: true });
  for (const f of VAULT_FOLDERS) await mkdir(vaultPath(root, f), { recursive: true });
  await mkdir(vaultPath(root, '01_consent_records', 'receipts'), { recursive: true });
}

async function exists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

/** Write-once: creates the file, or does nothing if it already exists. */
async function writeOnce(p: string, content: string | Buffer): Promise<boolean> {
  try {
    await writeFile(p, content, { flag: 'wx' });
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw err;
  }
}

/** Atomic replace (temp file + rename) for files that are rebuilt whole. */
async function writeAtomic(p: string, content: string): Promise<void> {
  const tmp = `${p}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, content);
  await rename(tmp, p);
}

function addMonths(iso: string, months: number): string {
  const d = new Date(iso);
  d.setMonth(d.getMonth() + months);
  return d.toISOString();
}

/** Whether this purpose's data is kept in the vault for this submission. */
export function purposeIsKept(p: VaultPurposeEntry): boolean {
  return p.legalBasis === 'STATUTORY_OR_SERVICE' || p.granted === true;
}

export interface VaultWriteResult {
  alreadyWritten: boolean;
  purposeFolders: string[];
  files: VaultFileMetadata[];
  discardedFields: number;
  eventsAppended: number;
}

// --- human-readable record folders -------------------------------------------
//
// A purpose record folder is `<Customer_Name>__<consentRefId>` so an owner can
// spot whose records these are in File Explorer; `<consentRefId>` alone when no
// name was collected. The consent reference stays the unique key: receipts are
// still `receipts/<consentRefId>.json`, and every reader follows the folder
// recorded in the receipt (older records have plain `<consentRefId>` folders).

const NAME_LABEL_RE = /\bname\b/i;
const NOT_A_PERSON_NAME_RE =
  /\b(company|business|firm|hotel|father|mother|spouse|nominee|file|user)\b/i;

/** The customer's name, from the form's first text field labelled as a name
 *  ("Full name", "Guest name", "Client name"...). Stays in the local vault. */
export function customerNameOf(record: VaultSubmissionRecord): string | null {
  for (const p of record.purposes) {
    for (const f of p.fields) {
      if (
        typeof f.textValue === 'string' &&
        f.textValue.trim() &&
        NAME_LABEL_RE.test(f.label) &&
        !NOT_A_PERSON_NAME_RE.test(f.label)
      ) {
        return f.textValue.trim();
      }
    }
  }
  return null;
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

const RECORD_FOLDER_RE = /^03_purpose_records\/([a-z0-9][a-z0-9_]{1,39})\/([^/\\]+)$/;

/** Path segments of a purpose record folder, from the receipt. Only a folder
 *  under 03_purpose_records/<purposeKey>/ ending in this consent reference is
 *  accepted; anything else falls back to the original `<consentRefId>` layout. */
export function recordFolderSegments(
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

export function validateRecord(record: VaultSubmissionRecord): void {
  if (record?.format !== 'dpdp-vault-submission' || record.version !== 1)
    throw new Error('VAULT_RECORD_FORMAT');
  if (!CONSENT_REF_RE.test(record.consentRefId)) throw new Error('VAULT_RECORD_REF');
  for (const p of record.purposes) {
    if (!PURPOSE_KEY_RE.test(p.purposeKey)) throw new Error('VAULT_RECORD_PURPOSE_KEY');
    if (!NOTICE_ID_RE.test(p.noticeVersionId)) throw new Error('VAULT_RECORD_NOTICE');
  }
}

/**
 * Writes one submission into the vault. Order: notice snapshots, purpose
 * records + files, consent event lines, receipt (last — it marks "done").
 */
export async function writeVaultSubmission(
  root: string,
  record: VaultSubmissionRecord,
  now = new Date(),
): Promise<VaultWriteResult> {
  validateRecord(record);
  await ensureVaultLayout(root);
  const writtenAt = now.toISOString();
  const customerName = customerNameOf(record);
  const receiptPath = vaultPath(
    root,
    '01_consent_records',
    'receipts',
    `${record.consentRefId}.json`,
  );
  if (await exists(receiptPath)) {
    return {
      alreadyWritten: true,
      purposeFolders: [],
      files: [],
      discardedFields: 0,
      eventsAppended: 0,
    };
  }

  // 1. Notice snapshots — exactly what was shown, once per notice version.
  for (const p of record.purposes) {
    await writeOnce(
      vaultPath(root, '02_notices', `${p.noticeVersionId}.json`),
      JSON.stringify(
        {
          noticeVersionId: p.noticeVersionId,
          purposeId: p.purposeId,
          purposeKey: p.purposeKey,
          purposeLabel: p.label,
          legalBasis: p.legalBasis,
          language: record.language,
          text: p.noticeText,
          retentionMonths: p.retentionMonths,
          statutoryHoldReason: p.statutoryHoldReason,
          businessName: record.businessName,
          publishedContacts: record.contacts,
          firstShownAt: record.submittedAt,
        },
        null,
        2,
      ),
    );
  }

  // 2. Purpose records + files.
  const purposeFolders: string[] = [];
  const allFiles: VaultFileMetadata[] = [];
  let discardedFields = 0;
  const outcomes: Array<Record<string, unknown>> = [];
  for (const p of record.purposes) {
    if (!purposeIsKept(p)) {
      discardedFields += p.fields.length;
      outcomes.push({
        purposeId: p.purposeId,
        purposeKey: p.purposeKey,
        label: p.label,
        legalBasis: p.legalBasis,
        outcome: 'NOT_GRANTED',
        noticeVersionId: p.noticeVersionId,
        recordFolder: null,
      });
      continue;
    }
    const statutory = p.legalBasis === 'STATUTORY_OR_SERVICE';
    const retentionUntil =
      statutory && p.retentionMonths ? addMonths(record.submittedAt, p.retentionMonths) : null;
    const rel = [
      '03_purpose_records',
      p.purposeKey,
      personFolderName(customerName, record.consentRefId),
    ];
    const dir = vaultPath(root, ...rel);
    await mkdir(dir, { recursive: true });

    const values: Array<{ fieldId: string; label: string; value: string }> = [];
    const files: VaultFileMetadata[] = [];
    for (const f of p.fields) {
      if (f.file) {
        const bytes = Buffer.from(f.file.contentBase64, 'base64');
        const fileId = randomUUID();
        const storedFilename = `${fileId.slice(0, 8)}_${safeName(f.file.filename)}`;
        await writeFile(vaultPath(root, ...rel, storedFilename), bytes);
        files.push({
          fileId,
          consentRefId: record.consentRefId,
          purposeId: p.purposeId,
          purposeKey: p.purposeKey,
          legalBasis: p.legalBasis,
          fieldLabel: f.label,
          originalFilename: f.file.filename,
          storedFilename,
          contentType: f.file.contentType,
          bytes: bytes.length,
          sha256: createHash('sha256').update(bytes).digest('hex'),
          createdAt: writtenAt,
          retentionUntil,
          statutoryHold: statutory,
        });
      } else if (typeof f.textValue === 'string') {
        values.push({ fieldId: f.fieldId, label: f.label, value: f.textValue });
      }
    }
    await writeAtomic(
      vaultPath(root, ...rel, 'record.json'),
      JSON.stringify(
        {
          consentRefId: record.consentRefId,
          subjectKey: record.subjectKey,
          localReference: record.localReference,
          purposeId: p.purposeId,
          purposeKey: p.purposeKey,
          purposeLabel: p.label,
          legalBasis: p.legalBasis,
          status: 'ACTIVE',
          statutoryHold: statutory,
          statutoryHoldReason: p.statutoryHoldReason,
          retentionUntil,
          noticeVersionId: p.noticeVersionId,
          createdAt: writtenAt,
          values,
          files,
          history: [
            {
              at: writtenAt,
              status: 'ACTIVE',
              note: statutory
                ? 'Recorded (required for service / by law).'
                : 'Recorded with consent.',
            },
          ],
        },
        null,
        2,
      ),
    );
    purposeFolders.push(rel.join('/'));
    allFiles.push(...files);
    outcomes.push({
      purposeId: p.purposeId,
      purposeKey: p.purposeKey,
      label: p.label,
      legalBasis: p.legalBasis,
      outcome: statutory ? 'STATUTORY' : 'GRANTED',
      noticeVersionId: p.noticeVersionId,
      recordFolder: rel.join('/'),
      fileCount: files.length,
      retentionUntil,
    });
  }

  // 3. Consent events (append-only) — one line per GRANTED optional purpose.
  let eventsAppended = 0;
  const lines = record.purposes
    .filter((p) => p.legalBasis === 'CONSENT' && p.granted === true)
    .map((p): VaultConsentEventLine => ({
      type: 'CONSENT_EVENT',
      eventId: p.consentEventId,
      status: 'GRANTED',
      consentRefId: record.consentRefId,
      subjectKey: record.subjectKey,
      purposeId: p.purposeId,
      purposeKey: p.purposeKey,
      noticeVersionId: p.noticeVersionId,
      language: record.language,
      captureChannel: record.captureChannel,
      occurredAt: record.submittedAt,
      writtenAt,
    }));
  if (lines.length > 0) {
    await appendFile(
      vaultPath(root, '01_consent_records', EVENTS_FILE),
      lines.map((l) => JSON.stringify(l)).join('\n') + '\n',
    );
    eventsAppended = lines.length;
  }

  // 4. Receipt — written last; its existence means this submission is done.
  await writeOnce(
    receiptPath,
    JSON.stringify(
      {
        consentRefId: record.consentRefId,
        subjectKey: record.subjectKey,
        customerName,
        contact: record.contact,
        localReference: record.localReference,
        captureChannel: record.captureChannel,
        language: record.language,
        submittedAt: record.submittedAt,
        writtenAt,
        form: record.form,
        businessName: record.businessName,
        publishedContacts: record.contacts,
        purposes: outcomes,
        discardedFields,
      },
      null,
      2,
    ),
  );
  return {
    alreadyWritten: false,
    purposeFolders,
    files: allFiles,
    discardedFields,
    eventsAppended,
  };
}

// --- reading (lookup + exports) -------------------------------------------------

export interface VaultReceipt {
  consentRefId: string;
  subjectKey: string;
  /** Local only; null when the form collected no name (and on older receipts). */
  customerName?: string | null;
  contact: string | null;
  localReference: string | null;
  captureChannel: string;
  language: string;
  submittedAt: string;
  form: { id: string; name: string };
  businessName: string | null;
  purposes: Array<{
    purposeId: string;
    purposeKey: string;
    label: string;
    legalBasis: string;
    outcome: 'GRANTED' | 'NOT_GRANTED' | 'STATUTORY';
    recordFolder: string | null;
    fileCount?: number;
    retentionUntil?: string | null;
  }>;
}

export async function listReceipts(root: string): Promise<VaultReceipt[]> {
  const dir = vaultPath(root, '01_consent_records', 'receipts');
  let names: string[] = [];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const out: VaultReceipt[] = [];
  for (const n of names.filter((x) => /^CR-[A-Z0-9]{8}\.json$/.test(x)).sort()) {
    try {
      out.push(JSON.parse(await readFile(path.join(dir, n), 'utf8')) as VaultReceipt);
    } catch {
      // A damaged receipt is skipped, never fatal for an export.
    }
  }
  return out.sort((a, b) => a.submittedAt.localeCompare(b.submittedAt));
}

export interface VaultPurposeRecord {
  consentRefId: string;
  purposeKey: string;
  purposeLabel: string;
  legalBasis: string;
  status: string;
  statutoryHold: boolean;
  statutoryHoldReason: string | null;
  retentionUntil: string | null;
  values: Array<{ label: string; value: string }>;
  files: VaultFileMetadata[];
}

export async function readPurposeRecord(
  root: string,
  purpose: { purposeKey: string; recordFolder: string | null },
  consentRefId: string,
): Promise<VaultPurposeRecord | null> {
  const segments = recordFolderSegments(purpose, consentRefId);
  if (!segments) return null;
  try {
    return JSON.parse(
      await readFile(vaultPath(root, ...segments, 'record.json'), 'utf8'),
    ) as VaultPurposeRecord;
  } catch {
    return null;
  }
}

export async function readEventLines(root: string): Promise<VaultConsentEventLine[]> {
  try {
    const text = await readFile(vaultPath(root, '01_consent_records', EVENTS_FILE), 'utf8');
    return text
      .split('\n')
      .filter((l) => l.trim())
      .flatMap((l) => {
        try {
          return [JSON.parse(l) as VaultConsentEventLine];
        } catch {
          return [];
        }
      });
  } catch {
    return [];
  }
}
