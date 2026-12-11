/**
 * Read-only views of the local vault for an authorised browser (see
 * vault-plane.ts): ONE consent record's submitted answers and documents, or
 * the list of customer names for the Consent Register table. Reads
 * Consent_Register.xlsx (never writes it — a damaged file is read from its
 * newest backup in memory) and the documents in that record's customer
 * folder. Only the requested record is returned, never the workbook. The
 * result goes straight back to the browser that presented a valid single-use
 * nonce — it is never sent to DPDP, cached or logged.
 */
import { readFile } from 'node:fs/promises';
import type {
  VaultNamesView,
  VaultRecordFileView,
  VaultRecordPurposeView,
  VaultRecordView,
} from '@dpdp/shared';
import {
  loadConsentStoreReadOnly,
  type ConsentStore,
  type SubmissionRow,
} from './consent-workbook';
import { CONSENT_REF_RE, customerFolderSegments, readEventLines, vaultPath } from './vault-store';

/** Files up to this size are sent inline so the browser can open them. */
export const INLINE_FILE_MAX_BYTES = 5 * 1024 * 1024;
/** And at most this much inline content per record view. */
export const INLINE_TOTAL_MAX_BYTES = 20 * 1024 * 1024;

const STORED_FILENAME_RE = /^[^\\/:*?"<>|]{1,200}$/;

/** The full submission of one consent reference, or null when it is not in this vault. */
export async function readVaultRecordView(
  root: string,
  consentRefId: string,
): Promise<VaultRecordView | null> {
  if (!CONSENT_REF_RE.test(consentRefId)) return null;
  const store = await loadConsentStoreReadOnly(root);
  const sub = store?.submissions.find((s) => s['Consent ID'] === consentRefId);
  if (!store || !sub) return null;
  const folder = customerFolderSegments(sub['Customer Folder'], consentRefId);

  let inlineBudget = INLINE_TOTAL_MAX_BYTES;
  const purposes: VaultRecordPurposeView[] = [];
  for (const d of store.decisions.filter((x) => x['Consent ID'] === consentRefId)) {
    const answers = store.answers.filter(
      (a) => a['Consent ID'] === consentRefId && a['Purpose ID'] === d['Purpose ID'],
    );
    const files: VaultRecordFileView[] = [];
    for (const a of answers.filter(
      (x) => x['Field Type'] === 'document' && x.Status !== 'ERASED',
    )) {
      const bytes = Number(a['Size (bytes)']) || 0;
      let contentBase64: string | null = null;
      if (
        folder &&
        a['Document File'] &&
        STORED_FILENAME_RE.test(a['Document File']) &&
        bytes <= INLINE_FILE_MAX_BYTES &&
        bytes <= inlineBudget
      ) {
        try {
          const content = await readFile(vaultPath(root, ...folder, a['Document File']));
          contentBase64 = content.toString('base64');
          inlineBudget -= content.length;
        } catch {
          contentBase64 = null; // file removed or moved by hand
        }
      }
      files.push({
        fileId: a['Document ID'],
        fieldLabel: a['Field Name'],
        originalFilename: a['Original File Name'] || a['Document File'],
        contentType: a['Content Type'] || null,
        bytes,
        sha256: a['SHA-256'],
        createdAt: sub['Stored At'],
        contentBase64,
      });
    }
    purposes.push({
      purposeId: d['Purpose ID'],
      purposeKey: d['Purpose Key'],
      label: d.Purpose,
      legalBasis: d['Legal Basis'],
      outcome: d.Outcome as VaultRecordPurposeView['outcome'],
      status: d.Status || null,
      statutoryHold: d['Legal Basis'] === 'STATUTORY_OR_SERVICE',
      statutoryHoldReason: d['Hold Reason'] || null,
      retentionUntil: d['Retention Until'] || null,
      noticeVersionId: d['Privacy Notice Version'],
      values: answers
        .filter((a) => a['Field Type'] === 'text' && a.Status !== 'ERASED')
        .map((a) => ({ label: a['Field Name'], value: a['Submitted Value'] })),
      files,
      history: store.history
        .filter((h) => h['Consent ID'] === consentRefId && h['Purpose ID'] === d['Purpose ID'])
        .map((h) => ({ at: h.At, status: h.Status, note: h.Note })),
    });
  }

  const events = (await readEventLines(root))
    .filter((e) => e.consentRefId === consentRefId)
    .map((e) => ({
      status: e.status,
      purposeKey: e.purposeKey,
      occurredAt: e.occurredAt,
      captureChannel: e.captureChannel,
    }));

  return {
    consentRefId,
    customerName: sub['Data Principal Name'] || null,
    contact: sub.Contact || null,
    localReference: sub['Local Reference'] || null,
    captureChannel: sub['Capture Channel'],
    language: sub.Language,
    submittedAt: sub['Submitted At'],
    writtenAt: sub['Stored At'] || null,
    form: { id: sub['Form ID'], name: sub['Form Name'] },
    businessName: sub['Business Name'] || null,
    purposes,
    events,
  };
}

const MASK = '\u2022';

/**
 * Mask a submission's Contact for list views: an email keeps the first two
 * characters of the local part and the domain; a mobile keeps its last four
 * digits; anything else keeps nothing but its length class. The full value is
 * only ever shown in ONE record's view (readVaultRecordView).
 */
export function maskContact(raw: string | null | undefined): {
  contactMasked: string | null;
  contactKind: 'email' | 'mobile' | 'other' | null;
} {
  const value = (raw ?? '').trim();
  if (!value) return { contactMasked: null, contactKind: null };
  const at = value.lastIndexOf('@');
  if (at > 0 && at < value.length - 1) {
    const local = value.slice(0, at);
    const keep = local.length > 2 ? local.slice(0, 2) : local.slice(0, 1);
    return {
      contactMasked: `${keep}${MASK.repeat(3)}@${value.slice(at + 1)}`,
      contactKind: 'email',
    };
  }
  const digits = value.replace(/\D/g, '');
  if (digits.length >= 7 && /^[+\d\s().-]+$/.test(value)) {
    return { contactMasked: `${MASK.repeat(6)}${digits.slice(-4)}`, contactKind: 'mobile' };
  }
  return { contactMasked: MASK.repeat(6), contactKind: 'other' };
}

/**
 * Customer name, local reference and MASKED contact per consent reference
 * (for the Consent Register table and the Customer Directory). Erased records
 * have no name or contact left in the workbook, so none is returned.
 */
export async function readVaultNames(root: string): Promise<VaultNamesView> {
  const store = await loadConsentStoreReadOnly(root);
  return {
    names: (store?.submissions ?? []).map((s) => ({
      consentRefId: s['Consent ID'],
      customerName: s['Data Principal Name'] || null,
      localReference: s['Local Reference'] || null,
      ...maskContact(s.Contact),
    })),
  };
}

export interface VaultIdentity {
  customerName: string | null;
  localReference: string | null;
}

/**
 * Identity per consent reference, and per subject key for the registers that
 * only know a contact (grievances, rights requests). A subject key whose
 * submissions carry DIFFERENT names (e.g. one family phone number) or
 * different local references is ambiguous: that value is left empty rather
 * than attributing the record to the wrong person.
 */
export function identityIndex(store: ConsentStore | null): {
  byRef: Map<string, VaultIdentity>;
  bySubject: Map<string, VaultIdentity>;
} {
  const byRef = new Map<string, VaultIdentity>();
  const groups = new Map<string, SubmissionRow[]>();
  for (const s of store?.submissions ?? []) {
    byRef.set(s['Consent ID'], {
      customerName: s['Data Principal Name'] || null,
      localReference: s['Local Reference'] || null,
    });
    if (!s['Subject Key']) continue;
    groups.set(s['Subject Key'], [...(groups.get(s['Subject Key']) ?? []), s]);
  }
  const unique = (values: string[]): string | null => {
    const distinct = [...new Set(values.filter(Boolean).map((v) => v.trim()))];
    const folded = new Set(distinct.map((v) => v.toLowerCase()));
    return folded.size === 1 ? distinct[0]! : null;
  };
  const bySubject = new Map<string, VaultIdentity>();
  for (const [key, subs] of groups) {
    bySubject.set(key, {
      customerName: unique(subs.map((s) => s['Data Principal Name'])),
      localReference: unique(subs.map((s) => s['Local Reference'])),
    });
  }
  return { byRef, bySubject };
}
