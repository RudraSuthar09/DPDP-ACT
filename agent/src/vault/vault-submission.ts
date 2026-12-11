/**
 * Writes one consent-form submission into the vault (under the single vault
 * writer lock):
 *
 *   1. notice snapshots       04_System/notices/<id>.json        (write-once, no customer data)
 *   2. documents              Customers/<Name>__<CR>/<purpose>__<Field>.<ext>  (original bytes)
 *   3. consent receipt        Customers/<Name>__<CR>/Consent_Receipt.pdf     (write-once, no values)
 *   4. consent events         04_System/consent_events.jsonl     (append-only, pseudonymous)
 *   5. the answers            Consent_Register.xlsx — Submitted Form Data, Submissions,
 *                             Purpose Decisions, History — written LAST: the Submissions
 *                             row is the "done" marker, so a retry is idempotent.
 *
 * The caller acknowledges the delivery only after this resolves, i.e. after the
 * workbook was renamed into place and flushed to disk.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import type { VaultFileMetadata, VaultSubmissionRecord } from '@dpdp/shared';
import {
  blankRow,
  loadConsentStoreForWrite,
  MAX_CELL_CHARS,
  saveConsentStore,
  ANSWER_COLUMNS,
  DECISION_COLUMNS,
  HISTORY_COLUMNS,
  SUBMISSION_COLUMNS,
} from './consent-workbook';
import { receiptPdf } from './consent-receipt';
import {
  addMonths,
  appendEventLines,
  CUSTOMERS_DIR,
  customerNameOf,
  documentFileName,
  documentId,
  ensureVaultLayout,
  fileSha256,
  personFolderName,
  purposeIsKept,
  RECEIPT_PDF,
  SYSTEM_DIR,
  validateRecord,
  vaultPath,
  withVaultLock,
  writeOnce,
  type VaultWriteResult,
} from './vault-store';

export async function writeVaultSubmission(
  root: string,
  record: VaultSubmissionRecord,
  now = new Date(),
  log: (line: string) => void = () => undefined,
): Promise<VaultWriteResult> {
  validateRecord(record);
  return withVaultLock(root, () => writeUnlocked(root, record, now, log));
}

async function writeUnlocked(
  root: string,
  record: VaultSubmissionRecord,
  now: Date,
  log: (line: string) => void,
): Promise<VaultWriteResult> {
  await ensureVaultLayout(root);
  const { store } = await loadConsentStoreForWrite(root, log, now);
  if (store.submissions.some((s) => s['Consent ID'] === record.consentRefId)) {
    // A retry after a lost acknowledgement (or after a save whose backup step
    // failed): write the workbook + a fresh encrypted backup again, so the
    // acknowledgement that follows is never ahead of the newest backup.
    await saveConsentStore(root, store, { now });
    return {
      alreadyWritten: true,
      customerFolder: null,
      purposesKept: 0,
      files: [],
      discardedFields: 0,
      eventsAppended: 0,
    };
  }
  const writtenAt = now.toISOString();
  const ref = record.consentRefId;
  const customerName = customerNameOf(record);
  const folder = personFolderName(customerName, ref);
  const dir = vaultPath(root, ...CUSTOMERS_DIR, folder);

  // 1. Notice snapshots — exactly what was shown, once per notice version.
  for (const p of record.purposes) {
    await writeOnce(
      vaultPath(root, SYSTEM_DIR, 'notices', `${p.noticeVersionId}.json`),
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

  // 2. Documents + answer rows (kept purposes only).
  const answers: typeof store.answers = [];
  const decisions: typeof store.decisions = [];
  const history: typeof store.history = [];
  const files: VaultFileMetadata[] = [];
  const taken = new Set<string>([RECEIPT_PDF.toLowerCase()]);
  let discardedFields = 0;
  let purposesKept = 0;
  for (const p of record.purposes) {
    const kept = purposeIsKept(p);
    const statutory = p.legalBasis === 'STATUTORY_OR_SERVICE';
    const retentionUntil =
      statutory && p.retentionMonths ? addMonths(record.submittedAt, p.retentionMonths) : null;
    decisions.push({
      ...blankRow(DECISION_COLUMNS),
      'Consent ID': ref,
      'Purpose ID': p.purposeId,
      'Purpose Key': p.purposeKey,
      Purpose: p.label,
      'Legal Basis': p.legalBasis,
      Outcome: !kept ? 'NOT_GRANTED' : statutory ? 'STATUTORY' : 'GRANTED',
      'Privacy Notice Version': p.noticeVersionId,
      'Consent Event ID': p.consentEventId ?? '',
      'Retention Until': retentionUntil ?? '',
      'Hold Reason': statutory ? (p.statutoryHoldReason ?? '') : '',
      Status: kept ? 'ACTIVE' : '',
      'Status Date': kept ? writtenAt : '',
    });
    if (!kept) {
      discardedFields += p.fields.length;
      continue;
    }
    purposesKept += 1;
    history.push({
      ...blankRow(HISTORY_COLUMNS),
      'Consent ID': ref,
      'Purpose ID': p.purposeId,
      Purpose: p.label,
      At: writtenAt,
      Status: 'ACTIVE',
      Note: statutory ? 'Recorded (required for service / by law).' : 'Recorded with consent.',
    });
    const base = {
      ...blankRow(ANSWER_COLUMNS),
      'Consent ID': ref,
      'Form ID': record.form.id,
      'Form Name': record.form.name,
      'Form Last Edited At': record.form.lastEditedAt ?? '',
      'Privacy Notice Version': p.noticeVersionId,
      'Purpose ID': p.purposeId,
      'Purpose Key': p.purposeKey,
      Purpose: p.label,
      'Submitted At': record.submittedAt,
      Status: 'ACTIVE',
    };
    let n = 0;
    for (const f of p.fields) {
      n += 1;
      if (f.file) {
        await mkdir(dir, { recursive: true });
        const bytes = Buffer.from(f.file.contentBase64, 'base64');
        const stored = documentFileName(p.purposeKey, f.label, f.file.filename, taken);
        await writeFile(vaultPath(root, ...CUSTOMERS_DIR, folder, stored), bytes);
        const meta: VaultFileMetadata = {
          fileId: documentId(ref, p.purposeId, f.fieldId, n),
          consentRefId: ref,
          purposeId: p.purposeId,
          purposeKey: p.purposeKey,
          legalBasis: p.legalBasis,
          fieldLabel: f.label,
          originalFilename: f.file.filename,
          storedFilename: stored,
          contentType: f.file.contentType,
          bytes: bytes.length,
          sha256: fileSha256(bytes),
          createdAt: writtenAt,
          retentionUntil,
          statutoryHold: statutory,
        };
        files.push(meta);
        answers.push({
          ...base,
          'Field ID': f.fieldId,
          'Field Name': f.label,
          'Field Type': 'document',
          'Document File': stored,
          'Original File Name': f.file.filename,
          'Content Type': f.file.contentType ?? '',
          'Size (bytes)': String(bytes.length),
          'SHA-256': meta.sha256,
          'Document ID': meta.fileId,
        });
      } else if (typeof f.textValue === 'string') {
        if (f.textValue.length > MAX_CELL_CHARS) throw new Error('VAULT_VALUE_TOO_LONG');
        answers.push({
          ...base,
          'Field ID': f.fieldId,
          'Field Name': f.label,
          'Field Type': 'text',
          'Submitted Value': f.textValue,
        });
      }
    }
  }

  // 3. Consent receipt (evidence; no submitted values).
  await mkdir(dir, { recursive: true });
  await writeOnce(
    vaultPath(root, ...CUSTOMERS_DIR, folder, RECEIPT_PDF),
    await receiptPdf({
      consentRefId: ref,
      businessName: record.businessName,
      formName: record.form.name,
      formLastEditedAt: record.form.lastEditedAt ?? null,
      submittedAt: record.submittedAt,
      storedAt: writtenAt,
      captureChannel: record.captureChannel,
      language: record.language,
      contacts: {
        dpo: record.contacts.dpo
          ? `${record.contacts.dpo.fullName} <${record.contacts.dpo.email}>`
          : null,
        grievanceOfficer: record.contacts.grievanceOfficer
          ? `${record.contacts.grievanceOfficer.fullName} <${record.contacts.grievanceOfficer.email}>`
          : null,
      },
      purposes: decisions.map((d) => ({
        label: d.Purpose,
        legalBasis: d['Legal Basis'],
        outcome: d.Outcome,
        noticeVersionId: d['Privacy Notice Version'],
        retentionUntil: d['Retention Until'] || null,
      })),
      documents: files.map((f) => ({
        purpose: record.purposes.find((p) => p.purposeId === f.purposeId)?.label ?? f.purposeKey,
        fieldLabel: f.fieldLabel,
        bytes: f.bytes,
        sha256: f.sha256,
      })),
    }),
  );

  // 4. Consent events (append-only) — one line per GRANTED optional purpose.
  //    Plus one pseudonymous SUBMISSION_STORED line per submission (Consent ID,
  //    subject key, form id, times — no values): lets a workbook restored from
  //    an older backup detect any stored submission it no longer contains.
  const eventsAppended = await appendEventLines(root, [
    {
      type: 'SUBMISSION_STORED',
      consentRefId: ref,
      subjectKey: record.subjectKey,
      formId: record.form.id,
      occurredAt: record.submittedAt,
      writtenAt,
    },
    ...record.purposes
      .filter((p) => p.legalBasis === 'CONSENT' && p.granted === true)
      .map((p) => ({
        type: 'CONSENT_EVENT',
        eventId: p.consentEventId,
        status: 'GRANTED',
        consentRefId: ref,
        subjectKey: record.subjectKey,
        purposeId: p.purposeId,
        purposeKey: p.purposeKey,
        noticeVersionId: p.noticeVersionId,
        language: record.language,
        captureChannel: record.captureChannel,
        occurredAt: record.submittedAt,
        writtenAt,
      })),
  ]);

  // 5. The workbook — last; its Submissions row means this submission is done.
  store.answers.push(...answers);
  store.decisions.push(...decisions);
  store.history.push(...history);
  store.submissions.push({
    ...blankRow(SUBMISSION_COLUMNS),
    'Consent ID': ref,
    'Data Principal Name': customerName ?? '',
    Contact: record.contact ?? '',
    'Local Reference': record.localReference ?? '',
    'Subject Key': record.subjectKey,
    'Form ID': record.form.id,
    'Form Name': record.form.name,
    'Form Last Edited At': record.form.lastEditedAt ?? '',
    'Capture Channel': record.captureChannel,
    Language: record.language,
    'Submitted At': record.submittedAt,
    'Stored At': writtenAt,
    'Business Name': record.businessName ?? '',
    DPO: record.contacts.dpo
      ? `${record.contacts.dpo.fullName} <${record.contacts.dpo.email}>`
      : '',
    'Grievance Officer': record.contacts.grievanceOfficer
      ? `${record.contacts.grievanceOfficer.fullName} <${record.contacts.grievanceOfficer.email}>`
      : '',
    'Customer Folder': folder,
    'Discarded Fields': String(discardedFields),
    'Record Status': purposesKept > 0 ? 'ACTIVE' : 'NOTHING_KEPT',
  });
  await saveConsentStore(root, store, { now });
  return {
    alreadyWritten: false,
    customerFolder: folder,
    purposesKept,
    files,
    discardedFields,
    eventsAppended,
  };
}
