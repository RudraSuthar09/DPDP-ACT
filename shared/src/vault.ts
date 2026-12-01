/**
 * The local compliance VAULT: one folder on the business's own PC/server,
 * written only by the DPDP Gateway service. The platform keeps metadata,
 * notice versions and consent events; the vault keeps the business's own
 * records of what was collected, for which purpose, and the evidence files.
 *
 *   <vaultRoot>/
 *     01_consent_records/   consent_events.jsonl (append-only) + receipts/<consent_ref_id>.json (write-once)
 *     02_notices/           <notice_version_id>.json (write-once snapshot of what was shown)
 *     03_purpose_records/   <purpose_key>/<consent_ref_id>/record.json + uploaded files
 *     04_requests_and_breaches/
 *     05_exports/           on-demand Excel / CSV / PDF / file packages
 */

export const VAULT_FOLDERS = [
  '01_consent_records',
  '02_notices',
  '03_purpose_records',
  '04_requests_and_breaches',
  '05_exports',
] as const;
export type VaultFolder = (typeof VAULT_FOLDERS)[number];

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
  /** Folder under 03_purpose_records/. */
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
  form: { id: string; name: string };
  businessName: string | null;
  contacts: {
    dpo: { fullName: string; email: string } | null;
    grievanceOfficer: { fullName: string; email: string } | null;
  };
  purposes: VaultPurposeEntry[];
}

/** Metadata stored next to each file in 03_purpose_records/<key>/<ref>/record.json. */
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

/** One line of 01_consent_records/consent_events.jsonl. Never rewritten. */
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

/** One line of 01_consent_records/consent_events.jsonl recording an erasure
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
