/**
 * The local compliance VAULT: one folder on the business's own PC/server,
 * written only by the DPDP Gateway service. The platform keeps metadata,
 * notice versions and consent events; the vault keeps the business's own
 * records of what was collected, for which purpose, and the evidence files.
 *
 *   <vaultRoot>/
 *     01_Registers/         the permanent compliance registers
 *       Consent/            Consent_Register.xlsx (register + submitted answers)
 *         Customers/        <Name>__<consent_ref_id>/ Consent_Receipt.pdf + uploaded documents
 *       Data_Inventory/ Data_Breach/ Data_Principal_Requests/ Grievances/
 *       Third_Party_Processors/   one consolidated workbook each
 *     02_Exports/           on-demand Excel / CSV / PDF / file packages
 *     03_Backups/           rotating copies of Consent_Register.xlsx; pre-migration archive
 *     04_System/            consent_events.jsonl (append-only, pseudonymous),
 *                           notices/<notice_version_id>.json, tasks/<task_id>.json
 *
 * Customer-submitted values live ONLY in Consent_Register.xlsx and documents
 * only in the customer folders — never in a JSON file.
 */

export const VAULT_FOLDERS = ['01_Registers', '02_Exports', '03_Backups', '04_System'] as const;
export type VaultFolder = (typeof VAULT_FOLDERS)[number];

/** The layout used until 2026-12 (receipts and record.json files). Read only
 *  by the migration, which copies it into the layout above. */
export const LEGACY_VAULT_FOLDERS = [
  '01_consent_records',
  '02_notices',
  '03_purpose_records',
  '04_requests_and_breaches',
  '05_exports',
] as const;

/** Where on-demand exports go while the installed Gateway still only lets
 *  Windows users write to the old exports folder (installer ACL). */
export const LEGACY_EXPORTS_FOLDER = '05_exports';

/** Default location suggested in Gateway Setup. */
export const DEFAULT_VAULT_ROOT = 'C:\\DPDP_Vault';

export type VaultLegalBasis = 'CONSENT' | 'STATUTORY_OR_SERVICE';

export interface VaultFieldValue {
  fieldId: string;
  label: string;
  textValue?: string;
  file?: { filename: string; contentBase64: string; contentType: string | null };
}

export interface VaultPurposeEntry {
  purposeId: string;
  /** Stable purpose key (prefixes the purpose's documents in the customer folder). */
  purposeKey: string;
  label: string;
  legalBasis: VaultLegalBasis;
  /** CONSENT purposes: whether the person ticked it. STATUTORY: null (not a consent). */
  granted: boolean | null;
  consentEventId: string | null;
  noticeVersionId: string;
  noticeText: string;
  retentionMonths: number | null;
  statutoryHoldReason: string | null;
  fields: VaultFieldValue[];
}

/**
 * Everything the Gateway needs to write one submission into the vault.
 * Relayed through the encrypted offline queue and deleted from it once the
 * Gateway confirms the write.
 */
export interface VaultSubmissionRecord {
  format: 'dpdp-vault-submission';
  version: 1;
  consentRefId: string;
  /** Pseudonymous subject key (per-tenant HMAC of the contact). */
  subjectKey: string;
  /** The normalised contact (mobile or email) — kept ONLY in the local vault,
   *  so the business can look the person up; never stored centrally. */
  contact: string | null;
  localReference: string | null;
  captureChannel: string;
  language: string;
  submittedAt: string;
  /** lastEditedAt: when the form's definition (name, notice text, purposes or
   *  fields) was last changed before this submission — forms are edited in
   *  place and carry no version number, so this timestamp is what identifies
   *  the form as the customer saw it. Null/absent in older payloads. It is NOT
   *  the privacy-notice version (each purpose carries its own noticeVersionId). */
  form: { id: string; name: string; lastEditedAt?: string | null };
  businessName: string | null;
  contacts: {
    dpo: { fullName: string; email: string } | null;
    grievanceOfficer: { fullName: string; email: string } | null;
  };
  purposes: VaultPurposeEntry[];
}

/** Metadata of one stored document (a row of the Submitted Form Data sheet). */
export interface VaultFileMetadata {
  fileId: string;
  consentRefId: string;
  purposeId: string;
  purposeKey: string;
  legalBasis: VaultLegalBasis;
  fieldLabel: string;
  originalFilename: string;
  storedFilename: string;
  contentType: string | null;
  bytes: number;
  sha256: string;
  createdAt: string;
  /** Statutory records: kept until this date. Consent records: null (kept until withdrawn). */
  retentionUntil: string | null;
  statutoryHold: boolean;
}

/** One line of 04_System/consent_events.jsonl. Never rewritten. */
export interface VaultConsentEventLine {
  type: 'CONSENT_EVENT';
  eventId: string | null;
  status: 'GRANTED' | 'WITHDRAWN' | 'EXPIRED';
  consentRefId: string;
  subjectKey: string;
  purposeId: string;
  purposeKey: string;
  noticeVersionId: string;
  language: string;
  captureChannel: string;
  occurredAt: string;
  writtenAt: string;
}

// --- Withdrawal & erasure tasks (the Gateway acts on the vault) ---------------

/** WITHDRAWAL: one CONSENT purpose was withdrawn centrally. ERASURE: an
 *  erasure request covers every purpose held for the person. */
export const VAULT_TASK_KINDS = ['WITHDRAWAL', 'ERASURE'] as const;
export type VaultTaskKind = (typeof VAULT_TASK_KINDS)[number];

/** PENDING until the Gateway acts. COMPLETED: every targeted record was erased.
 *  HELD_BY_STATUTORY_LAW: some records must be kept (required for service / by
 *  law) — they are flagged and held until `retainUntil`, everything else erased. */
export const VAULT_TASK_STATUSES = ['PENDING', 'COMPLETED', 'HELD_BY_STATUTORY_LAW'] as const;
export type VaultTaskStatus = (typeof VAULT_TASK_STATUSES)[number];

/** What the Gateway is handed: pseudonymous ids only, never a personal value. */
export interface VaultTask {
  id: string;
  kind: VaultTaskKind;
  /** The per-tenant HMAC subject key the vault receipts carry. */
  subjectKey: string;
  /** WITHDRAWAL: the withdrawn purpose. ERASURE: null (all purposes). */
  purposeId: string | null;
  /** The central WITHDRAWN consent event, if any. */
  consentEventId: string | null;
  /** The rights request reference (e.g. DPR-…), if any. */
  requestReference: string | null;
  requestedAt: string;
}

/** What the Gateway reports back. Counts and dates only. */
export interface VaultTaskResult {
  status: Exclude<VaultTaskStatus, 'PENDING'>;
  holdReason: string | null;
  /** YYYY-MM-DD — the latest date any held record must be kept until. */
  retainUntil: string | null;
  recordsMatched: number;
  purposesErased: number;
  purposesHeld: number;
  filesRemoved: number;
}

/** One line of 04_System/consent_events.jsonl recording an erasure
 *  request and what the Gateway did. ERASURE_REQUESTED lives only in the vault
 *  log and the task queue — the central consent register keeps its three
 *  statuses (GRANTED / WITHDRAWN / EXPIRED). */
export interface VaultErasureLine {
  type: 'ERASURE_REQUESTED';
  taskId: string;
  subjectKey: string;
  requestReference: string | null;
  requestedAt: string;
  outcome: VaultTaskResult['status'];
  purposesErased: number;
  purposesHeld: number;
  retainUntil: string | null;
  writtenAt: string;
}
