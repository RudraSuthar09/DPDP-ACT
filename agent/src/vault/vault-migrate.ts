/**
 * Migration from the old vault layout (receipt + record.json files) to the
 * register layout (Consent_Register.xlsx + customer folders + 04_System).
 *
 *   migrateLegacyVault(root)                    COPY + VERIFY  (non-destructive; the
 *                                               Gateway runs this at start-up)
 *   migrateLegacyVault(root, { retire: true })  COPY + VERIFY, then — only if
 *                                               verification found no problem —
 *                                               MOVE the old folders into
 *                                               03_Backups/Pre_Migration_<time>/
 *   rollbackMigration(root)                     move the newest archive back
 *
 * Safe to rerun: a consent reference already in the workbook is never copied
 * again (no duplicate rows, no duplicate customer folders); notices, task files
 * and event lines are copied only if missing. Nothing in the old layout is
 * modified or deleted by the copy step. Verification re-reads the new workbook
 * from disk and compares every answer and every document (SHA-256 of the old
 * bytes = SHA-256 recorded = SHA-256 of the new copy).
 *
 * The report holds counts and consent references only — never a value.
 */
import {
  appendFile,
  copyFile,
  mkdir,
  readdir,
  readFile,
  rename,
  writeFile,
} from 'node:fs/promises';
import { LEGACY_EXPORTS_FOLDER, REGISTERS } from '@dpdp/shared';
import {
  blankRow,
  loadConsentStoreForWrite,
  parseConsentWorkbook,
  saveConsentStore,
  workbookPath,
  ANSWER_COLUMNS,
  DECISION_COLUMNS,
  HISTORY_COLUMNS,
  SUBMISSION_COLUMNS,
  type ConsentStore,
  stampOf,
} from './consent-workbook';
import { receiptPdf } from './consent-receipt';
import {
  countLegacyReceiptFiles,
  LEGACY_EVENTS,
  legacyFilePath,
  listLegacyReceipts,
  decryptTree,
  encryptTree,
  readLegacyPurposeRecord,
  unnameArchive,
  type LegacyReceipt,
} from './vault-legacy';
import {
  appendEventLines,
  BACKUPS_DIR,
  CUSTOMERS_DIR,
  documentFileName,
  ensureVaultLayout,
  exists,
  fileSha256,
  nameFromValues,
  personFolderName,
  RECEIPT_PDF,
  SYSTEM_DIR,
  vaultPath,
  withVaultLock,
  writeOnce,
} from './vault-store';
import { rollbackArchives } from './vault-tasks';

const LEGACY_DATA_FOLDERS = [
  '01_consent_records',
  '02_notices',
  '03_purpose_records',
  '04_requests_and_breaches',
];
const REGISTER_FILES = Object.values(REGISTERS).map((d) => d.fileName);

export interface MigrationReport {
  legacyFound: boolean;
  receipts: number;
  unreadableReceipts: number;
  migrated: number;
  alreadyMigrated: number;
  answersCopied: number;
  filesCopied: number;
  valuesVerified: number;
  filesVerified: number;
  noticesCopied: number;
  tasksCopied: number;
  eventLinesCopied: number;
  problems: string[];
  retired: boolean;
  archive: string | null;
  archiveFilesEncrypted: number;
}

export async function legacyVaultPresent(root: string): Promise<boolean> {
  for (const f of LEGACY_DATA_FOLDERS) if (await exists(vaultPath(root, f))) return true;
  for (const n of REGISTER_FILES)
    if (await exists(vaultPath(root, LEGACY_EXPORTS_FOLDER, n))) return true;
  return false;
}

export function migrateLegacyVault(
  root: string,
  options: { retire?: boolean; now?: Date; log?: (line: string) => void } = {},
): Promise<MigrationReport> {
  return withVaultLock(root, () => migrateUnlocked(root, options));
}

async function copyMissing(from: string, to: string): Promise<boolean> {
  if (await exists(to)) return false;
  await copyFile(from, to);
  return true;
}

async function migrateUnlocked(
  root: string,
  options: { retire?: boolean; now?: Date; log?: (line: string) => void },
): Promise<MigrationReport> {
  const now = options.now ?? new Date();
  const log = options.log ?? (() => undefined);
  const report: MigrationReport = {
    legacyFound: await legacyVaultPresent(root),
    receipts: 0,
    unreadableReceipts: 0,
    migrated: 0,
    alreadyMigrated: 0,
    answersCopied: 0,
    filesCopied: 0,
    valuesVerified: 0,
    filesVerified: 0,
    noticesCopied: 0,
    tasksCopied: 0,
    eventLinesCopied: 0,
    problems: [],
    retired: false,
    archive: null,
    archiveFilesEncrypted: 0,
  };
  if (!report.legacyFound) return report;
  await ensureVaultLayout(root);

  // Technical files (no customer values): notices, task results, event log.
  for (const [from, to] of [
    [['02_notices'], [SYSTEM_DIR, 'notices']],
    [
      ['04_requests_and_breaches', 'tasks'],
      [SYSTEM_DIR, 'tasks'],
    ],
  ] as const) {
    let names: string[] = [];
    try {
      names = await readdir(vaultPath(root, ...from));
    } catch {
      continue;
    }
    for (const n of names.filter((x) => /^[0-9a-f-]{36}\.json$/i.test(x))) {
      if (await copyMissing(vaultPath(root, ...from, n), vaultPath(root, ...to, n))) {
        if (from[0] === '02_notices') report.noticesCopied += 1;
        else report.tasksCopied += 1;
      }
    }
  }
  const legacyEvents: Array<Record<string, unknown>> = [];
  try {
    for (const l of (await readFile(vaultPath(root, ...LEGACY_EVENTS), 'utf8')).split('\n')) {
      if (!l.trim()) continue;
      try {
        legacyEvents.push(JSON.parse(l) as Record<string, unknown>);
      } catch {
        report.problems.push('EVENT_LINE_UNREADABLE');
      }
    }
  } catch {
    // no legacy log
  }
  report.eventLinesCopied = await appendEventLines(root, legacyEvents);

  // Submissions.
  const receipts = await listLegacyReceipts(root);
  report.receipts = receipts.length;
  report.unreadableReceipts = (await countLegacyReceiptFiles(root)) - receipts.length;
  if (report.unreadableReceipts > 0)
    report.problems.push(`RECEIPT_UNREADABLE x${report.unreadableReceipts}`);

  const { store } = await loadConsentStoreForWrite(root, log, now);
  const known = new Set(store.submissions.map((s) => s['Consent ID']));
  const migratedNow: LegacyReceipt[] = [];
  for (const receipt of receipts) {
    if (known.has(receipt.consentRefId)) {
      report.alreadyMigrated += 1;
      continue;
    }
    await migrateReceipt(root, store, receipt, legacyEvents, report);
    report.migrated += 1;
    migratedNow.push(receipt);
  }
  if (report.migrated > 0) {
    await saveConsentStore(root, store, { now });
    // Same recovery evidence a new submission leaves (see vault-submission.ts).
    await appendEventLines(
      root,
      migratedNow.map((r) => ({
        type: 'SUBMISSION_STORED',
        consentRefId: r.consentRefId,
        subjectKey: r.subjectKey,
        formId: r.form?.id ?? '',
        occurredAt: r.submittedAt,
        writtenAt: now.toISOString(),
      })),
    );
  }

  await verify(root, receipts, report);

  if (options.retire) {
    if (report.problems.length > 0) {
      report.problems.push('NOT_RETIRED_BECAUSE_OF_PROBLEMS');
    } else {
      // Local time, like the 03_Backups/Consent copies, so the names read the same.
      const archive = `Pre_Migration_${stampOf(now).slice(0, 15)}`;
      await mkdir(vaultPath(root, BACKUPS_DIR, archive), { recursive: true });
      for (const f of LEGACY_DATA_FOLDERS) {
        if (await exists(vaultPath(root, f)))
          await rename(vaultPath(root, f), vaultPath(root, BACKUPS_DIR, archive, f));
      }
      for (const n of REGISTER_FILES) {
        const from = vaultPath(root, LEGACY_EXPORTS_FOLDER, n);
        if (!(await exists(from))) continue;
        await mkdir(vaultPath(root, BACKUPS_DIR, archive, LEGACY_EXPORTS_FOLDER), {
          recursive: true,
        });
        try {
          await rename(from, vaultPath(root, BACKUPS_DIR, archive, LEGACY_EXPORTS_FOLDER, n));
        } catch {
          report.problems.push(`STALE_WORKBOOK_IN_USE ${n}`);
        }
      }
      // The archive is a backup like the others: encrypted at rest (backup key
      // in the Gateway state folder, never in the vault).
      await unnameArchive(vaultPath(root, BACKUPS_DIR, archive));
      report.archiveFilesEncrypted = await encryptTree(vaultPath(root, BACKUPS_DIR, archive));
      report.retired = true;
      report.archive = archive;
    }
  }

  await appendFile(
    vaultPath(root, SYSTEM_DIR, 'migration-log.jsonl'),
    JSON.stringify({ at: now.toISOString(), ...report }) + '\n',
  );
  return report;
}

function statusOf(rec: { status?: string } | null, outcome: string): string {
  if (outcome === 'NOT_GRANTED') return '';
  return rec?.status ?? '';
}

async function migrateReceipt(
  root: string,
  store: ConsentStore,
  receipt: LegacyReceipt,
  legacyEvents: Array<Record<string, unknown>>,
  report: MigrationReport,
): Promise<void> {
  const ref = receipt.consentRefId;
  const records = new Map<string, Awaited<ReturnType<typeof readLegacyPurposeRecord>>>();
  for (const p of receipt.purposes) {
    records.set(
      p.purposeId,
      p.outcome === 'NOT_GRANTED' ? null : await readLegacyPurposeRecord(root, p, ref),
    );
    if (p.outcome !== 'NOT_GRANTED' && !records.get(p.purposeId)) {
      report.problems.push(`PURPOSE_RECORD_MISSING ${ref} ${p.purposeKey}`);
    }
  }
  const statuses = receipt.purposes.map((p) =>
    statusOf(records.get(p.purposeId)?.record ?? null, p.outcome),
  );
  const kept = statuses.some((s) => s === 'ACTIVE' || s === 'HELD');
  const fullyErased = !kept && statuses.includes('ERASED');
  const name = fullyErased
    ? null
    : (receipt.customerName ??
      nameFromValues(
        [...records.values()].flatMap((r) =>
          (r?.record.values ?? []).map((v) => ({ label: v.label, value: v.value })),
        ),
      ));
  const folder = personFolderName(name, ref);
  const taken = new Set<string>([RECEIPT_PDF.toLowerCase()]);
  const documents: Array<{ purpose: string; fieldLabel: string; bytes: number; sha256: string }> =
    [];

  for (const p of receipt.purposes) {
    const found = records.get(p.purposeId) ?? null;
    const rec = found?.record ?? null;
    const status = statusOf(rec, p.outcome);
    const history = rec?.history ?? [];
    const granted = legacyEvents.find(
      (e) =>
        e.type === 'CONSENT_EVENT' &&
        e.status === 'GRANTED' &&
        e.consentRefId === ref &&
        e.purposeId === p.purposeId,
    );
    store.decisions.push({
      ...blankRow(DECISION_COLUMNS),
      'Consent ID': ref,
      'Purpose ID': p.purposeId,
      'Purpose Key': p.purposeKey,
      Purpose: p.label,
      'Legal Basis': p.legalBasis,
      Outcome: p.outcome,
      'Privacy Notice Version': p.noticeVersionId ?? rec?.noticeVersionId ?? '',
      'Consent Event ID': typeof granted?.eventId === 'string' ? granted.eventId : '',
      'Retention Until': rec?.retentionUntil ?? p.retentionUntil ?? '',
      'Hold Reason': rec?.statutoryHoldReason ?? '',
      Status: status,
      'Status Date': history.length ? history[history.length - 1]!.at : (rec?.createdAt ?? ''),
    });
    for (const h of history) {
      store.history.push({
        ...blankRow(HISTORY_COLUMNS),
        'Consent ID': ref,
        'Purpose ID': p.purposeId,
        Purpose: p.label,
        At: h.at,
        Status: h.status,
        'Task ID': h.taskId ?? '',
        Note: h.note ?? '',
      });
    }
    if (!rec || !found) continue;
    const base = {
      ...blankRow(ANSWER_COLUMNS),
      'Consent ID': ref,
      'Form ID': receipt.form?.id ?? '',
      'Form Name': receipt.form?.name ?? '',
      'Privacy Notice Version': p.noticeVersionId ?? rec.noticeVersionId ?? '',
      'Purpose ID': p.purposeId,
      'Purpose Key': p.purposeKey,
      Purpose: p.label,
      'Submitted At': receipt.submittedAt,
      Status: status,
    };
    for (const v of rec.values ?? []) {
      store.answers.push({
        ...base,
        'Field ID': v.fieldId ?? '',
        'Field Name': v.label,
        'Field Type': 'text',
        'Submitted Value': v.value,
      });
      report.answersCopied += 1;
    }
    for (const f of rec.files ?? []) {
      if (f.erasedAt) {
        store.answers.push({
          ...base,
          'Field Name': f.fieldLabel,
          'Field Type': 'document',
          'Content Type': f.contentType ?? '',
          'Size (bytes)': String(f.bytes),
          'SHA-256': f.sha256,
          'Document ID': f.fileId,
          Status: 'ERASED',
          'Erased At': f.erasedAt,
        });
        continue;
      }
      const stored = documentFileName(
        p.purposeKey,
        f.fieldLabel,
        f.originalFilename || f.storedFilename,
        taken,
      );
      let bytes: Buffer;
      try {
        bytes = await readFile(legacyFilePath(root, found.folder, f.storedFilename));
      } catch {
        report.problems.push(`FILE_MISSING ${ref} ${p.purposeKey}`);
        continue;
      }
      const sha = fileSha256(bytes);
      if (sha !== f.sha256) report.problems.push(`FILE_HASH_MISMATCH ${ref} ${p.purposeKey}`);
      await mkdir(vaultPath(root, ...CUSTOMERS_DIR, folder), { recursive: true });
      await writeFile(vaultPath(root, ...CUSTOMERS_DIR, folder, stored), bytes);
      report.filesCopied += 1;
      documents.push({
        purpose: p.label,
        fieldLabel: f.fieldLabel,
        bytes: bytes.length,
        sha256: sha,
      });
      store.answers.push({
        ...base,
        'Field Name': f.fieldLabel,
        'Field Type': 'document',
        'Document File': stored,
        'Original File Name': f.originalFilename,
        'Content Type': f.contentType ?? '',
        'Size (bytes)': String(bytes.length),
        'SHA-256': sha,
        'Document ID': f.fileId,
      });
    }
  }

  await mkdir(vaultPath(root, ...CUSTOMERS_DIR, folder), { recursive: true });
  const dpo = receipt.publishedContacts?.dpo;
  const go = receipt.publishedContacts?.grievanceOfficer;
  await writeOnce(
    vaultPath(root, ...CUSTOMERS_DIR, folder, RECEIPT_PDF),
    await receiptPdf({
      consentRefId: ref,
      businessName: receipt.businessName,
      formName: receipt.form?.name ?? '',
      submittedAt: receipt.submittedAt,
      storedAt: receipt.writtenAt ?? receipt.submittedAt,
      captureChannel: receipt.captureChannel,
      language: receipt.language,
      contacts: {
        dpo: dpo ? `${dpo.fullName} <${dpo.email}>` : null,
        grievanceOfficer: go ? `${go.fullName} <${go.email}>` : null,
      },
      purposes: receipt.purposes.map((p) => ({
        label: p.label,
        legalBasis: p.legalBasis,
        outcome: p.outcome,
        noticeVersionId:
          p.noticeVersionId ?? records.get(p.purposeId)?.record.noticeVersionId ?? '',
        retentionUntil: records.get(p.purposeId)?.record.retentionUntil ?? p.retentionUntil ?? null,
      })),
      documents,
    }),
  );

  store.submissions.push({
    ...blankRow(SUBMISSION_COLUMNS),
    'Consent ID': ref,
    'Data Principal Name': name ?? '',
    Contact: fullyErased ? '' : (receipt.contact ?? ''),
    'Local Reference': fullyErased ? '' : (receipt.localReference ?? ''),
    'Subject Key': receipt.subjectKey,
    'Form ID': receipt.form?.id ?? '',
    'Form Name': receipt.form?.name ?? '',
    'Capture Channel': receipt.captureChannel,
    Language: receipt.language,
    'Submitted At': receipt.submittedAt,
    'Stored At': receipt.writtenAt ?? receipt.submittedAt,
    'Business Name': receipt.businessName ?? '',
    DPO: dpo ? `${dpo.fullName} <${dpo.email}>` : '',
    'Grievance Officer': go ? `${go.fullName} <${go.email}>` : '',
    'Customer Folder': folder,
    'Discarded Fields': String(receipt.discardedFields ?? 0),
    'Record Status': fullyErased ? 'ERASED' : kept ? 'ACTIVE' : 'NOTHING_KEPT',
  });
}

/** Re-reads the workbook from disk and checks every legacy answer and file. */
async function verify(
  root: string,
  receipts: LegacyReceipt[],
  report: MigrationReport,
): Promise<void> {
  let store: ConsentStore;
  try {
    store = parseConsentWorkbook(await readFile(workbookPath(root)));
  } catch {
    report.problems.push('WORKBOOK_UNREADABLE_AFTER_MIGRATION');
    return;
  }
  for (const receipt of receipts) {
    const ref = receipt.consentRefId;
    const sub = store.submissions.find((s) => s['Consent ID'] === ref);
    if (!sub) {
      report.problems.push(`NOT_IN_WORKBOOK ${ref}`);
      continue;
    }
    for (const p of receipt.purposes) {
      if (
        !store.decisions.some((d) => d['Consent ID'] === ref && d['Purpose ID'] === p.purposeId)
      ) {
        report.problems.push(`DECISION_MISSING ${ref} ${p.purposeKey}`);
      }
      if (p.outcome === 'NOT_GRANTED') continue;
      const found = await readLegacyPurposeRecord(root, p, ref);
      if (!found) continue;
      const answers = store.answers.filter(
        (a) => a['Consent ID'] === ref && a['Purpose ID'] === p.purposeId,
      );
      for (const v of found.record.values ?? []) {
        if (answers.some((a) => a['Field Name'] === v.label && a['Submitted Value'] === v.value))
          report.valuesVerified += 1;
        else report.problems.push(`VALUE_MISMATCH ${ref} ${p.purposeKey}`);
      }
      for (const f of found.record.files ?? []) {
        if (f.erasedAt) continue;
        const row = answers.find((a) => a['SHA-256'] === f.sha256 && a['Document File']);
        if (!row) {
          report.problems.push(`FILE_NOT_LINKED ${ref} ${p.purposeKey}`);
          continue;
        }
        try {
          const original = await readFile(legacyFilePath(root, found.folder, f.storedFilename));
          const copy = await readFile(
            vaultPath(root, ...CUSTOMERS_DIR, sub['Customer Folder'], row['Document File']),
          );
          if (original.equals(copy) && fileSha256(copy) === f.sha256) report.filesVerified += 1;
          else report.problems.push(`FILE_COPY_DIFFERS ${ref} ${p.purposeKey}`);
        } catch {
          report.problems.push(`FILE_UNREADABLE ${ref} ${p.purposeKey}`);
        }
      }
    }
  }
}

/** Moves the newest pre-migration archive back into place (folders that are
 *  already present again are left alone). The new workbook is kept. */
export function rollbackMigration(
  root: string,
): Promise<{ archive: string | null; restored: string[] }> {
  return withVaultLock(root, async () => {
    const archives = (await rollbackArchives(root)).sort();
    const archive = archives[archives.length - 1] ?? null;
    const restored: string[] = [];
    if (!archive) return { archive, restored };
    await decryptTree(vaultPath(root, BACKUPS_DIR, archive));
    for (const f of LEGACY_DATA_FOLDERS) {
      const from = vaultPath(root, BACKUPS_DIR, archive, f);
      if ((await exists(from)) && !(await exists(vaultPath(root, f)))) {
        await rename(from, vaultPath(root, f));
        restored.push(f);
      }
    }
    for (const n of REGISTER_FILES) {
      const from = vaultPath(root, BACKUPS_DIR, archive, LEGACY_EXPORTS_FOLDER, n);
      const to = vaultPath(root, LEGACY_EXPORTS_FOLDER, n);
      if ((await exists(from)) && !(await exists(to))) {
        await mkdir(vaultPath(root, LEGACY_EXPORTS_FOLDER), { recursive: true });
        await rename(from, to);
        restored.push(`${LEGACY_EXPORTS_FOLDER}/${n}`);
      }
    }
    return { archive, restored };
  });
}
