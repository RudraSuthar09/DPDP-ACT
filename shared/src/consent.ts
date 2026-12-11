import type { ConsentFormFileKind } from './consent-uploads';

/** Consent status (§6, the consent event envelope). */
export type ConsentStatus = 'GRANTED' | 'WITHDRAWN' | 'EXPIRED';

/**
 * Where a consent event originated. `internal` is the platform's own action —
 * e.g. one-click withdrawal (FR-CON-06), a tenant operator acting on the
 * subject's behalf — never the client's own SDK or portal. Kept distinct so a
 * proof-of-consent certificate can honestly say who initiated the event.
 */
export type ConsentSource = 'web_sdk' | 'mobile_sdk' | 'api' | 'portal' | 'import' | 'internal';

/**
 * How a consent was captured, from the data principal's side (DPDP Rules:
 * evidence of the manner of consent). WEB_LINK = the form's hosted link;
 * QR_DESK = the same link opened from a QR code at a front desk; CA_ONBOARDING
 * = a CA's client-onboarding link; WEB_WIDGET = the business's own website
 * embed; API / PORTAL = platform-side actions.
 */
export const CONSENT_CAPTURE_CHANNELS = [
  'WEB_LINK',
  'QR_DESK',
  'CA_ONBOARDING',
  'WEB_WIDGET',
  'API',
  'PORTAL',
] as const;
export type ConsentCaptureChannel = (typeof CONSENT_CAPTURE_CHANNELS)[number];

/** The channels a hosted form link can be opened through (?ch=). */
export const FORM_LINK_CHANNELS = ['WEB_LINK', 'QR_DESK', 'CA_ONBOARDING'] as const;
export type FormLinkChannel = (typeof FORM_LINK_CHANNELS)[number];

/**
 * The legal basis of one form PURPOSE. CONSENT = an opt-in toggle, unchecked
 * by default; STATUTORY_OR_SERVICE = needed for the service or required by
 * law — shown as required information, no toggle, no consent event, and held
 * (not erased) on withdrawal/erasure.
 */
export const PURPOSE_LEGAL_BASES = ['CONSENT', 'STATUTORY_OR_SERVICE'] as const;
export type PurposeLegalBasis = (typeof PURPOSE_LEGAL_BASES)[number];

/**
 * The consent event envelope — the most important schema in the system (§6).
 * Bitemporal (two timestamps) and append-only: a withdrawal is a NEW event,
 * never an update (FR-CON-05). `subjectRef` is HMAC'd per-tenant and opaque to
 * the platform (I2). Written only through the EventSink seam (S2, R3).
 */
export interface ConsentEventEnvelope {
  tenantId: string;
  /** Per-tenant HMAC of the client's internal customer ID. Irreversible here (I2). */
  subjectRef: string;
  purposeId: string;
  status: ConsentStatus;
  /**
   * Which exact notice text the person saw — critical for evidence (FR-CON-02).
   * A real `consent_notice_versions` id: the store enforces that it exists, is
   * this tenant's, and is a notice OF `purposeId`.
   */
  noticeVersionId: string;
  /** Valid-time: when it actually happened. */
  occurredAt: string;
  /** Transaction-time: when the platform learned about it. */
  recordedAt: string;
  source: ConsentSource;
  evidenceHash: string;
  /**
   * Whether `evidenceHash` is the client's own attestation over evidence they
   * hold, or the platform's canonical digest over the recorded envelope. One
   * field meaning two different things would be a defect in an evidence store.
   */
  evidenceHashOrigin: ConsentEvidenceHashOrigin;
  idempotencyKey: string;
  /** Language the notice was shown in. Optional: API callers may omit it. */
  language?: string | null;
  /** How the consent was captured. Optional for API callers. */
  captureChannel?: ConsentCaptureChannel | null;
  /** The submission's system reference (CR-…), when the event came from a form. */
  consentRefId?: string | null;
}

export type ConsentEvidenceHashOrigin = 'client' | 'platform';

/** One stored consent event, read back. `subjectRef` is the HMAC'd reference —
 *  the raw customer id is not recoverable from it, or from anything here (I2). */
export interface ConsentEventRecord {
  id: string;
  subjectRef: string;
  purposeId: string;
  purposeName: string | null;
  status: ConsentStatus;
  noticeVersionId: string | null;
  /** Free-text notice reference from before FR-CON-02 notices existed. Frozen. */
  legacyNoticeVersionRef: string | null;
  occurredAt: string;
  recordedAt: string;
  source: ConsentSource;
  evidenceHash: string;
  evidenceHashOrigin: ConsentEvidenceHashOrigin;
}

/**
 * A bitemporal point-in-time answer (FR-CON-05): the subject's consent status
 * for one purpose, as it stood at a given valid-time, using only what the
 * platform knew by a given transaction-time.
 */
export interface ConsentStatusAsOf {
  purposeId: string;
  purposeName: string | null;
  status: ConsentStatus;
  noticeVersionId: string | null;
  occurredAt: string;
  recordedAt: string;
}

// ===========================================================================
// Consent Form fields — a simple, Google-Forms-like field list (metadata only)
// ===========================================================================
//
// A form contains, alongside its existing consent-purpose rows, the plain
// information fields it collects (Name, Aadhaar Number, Identity Document...).
// This is CONFIGURATION only: label/type/required. The value a customer
// submits for a field NEVER reaches central PostgreSQL — it is written by the
// browser directly into Central DPDP Storage (always) and, if the client
// explicitly configured one, into that field's own additional local folder
// (StorageMapping, moduleKey 'consent_form_field', entityId = this field's own
// id — see shared/src/storage.ts). There is no "customer database column"
// destination concept any more (that Phase 3G-1/3H-1 system — Customer Data
// Source, mapped/new columns, staff-assisted consent — has been removed; the
// Data Source module's own identity-column/writable-columns configuration is
// untouched and unrelated).

/**
 * Form field types the builder offers today. Purely a label/presentation +
 * local-write concept — choosing one never infers a database column or
 * meaning (I1/no-inference); it only decides how the browser renders the
 * public input (text box vs. file picker) and what it writes locally
 * (a plain value vs. raw file bytes). Extend this list (a one-line migration
 * + this array, same mechanism as STORAGE_MODULE_KEYS) when a future type is
 * needed — deliberately small for now.
 */
/**
 * Where a consent-form submission's STORAGE writes stand — deliberately
 * separate from the consent itself: the grant/decline is recorded in the
 * database (consent events) BEFORE any storage write is attempted, and no
 * delivery state below ever changes or depends on it.
 *
 * Destinations are Central DPDP Storage plus one per Enterprise copy (a
 * field mapped to a Gateway-authorized folder).
 *
 *   pending              some destination is not confirmed yet (waiting for
 *                        connected storage / the Gateway, or retrying)
 *   delivered            every destination confirmed written
 *   partially_delivered  some destinations confirmed, others failed
 *                        permanently (e.g. Central stored, an Enterprise copy
 *                        failed — or the reverse)
 *   failed               every destination failed permanently (retries
 *                        exhausted) and nothing confirmed a write
 */
export const CONSENT_DELIVERY_STATES = [
  'pending',
  'delivered',
  'partially_delivered',
  'failed',
] as const;
export type ConsentDeliveryState = (typeof CONSENT_DELIVERY_STATES)[number];

/**
 * Why a hosted consent-form link did not open. Returned as `reason` on the
 * 404 body so the public page can say something true and specific instead of
 * collapsing every failure into "form not found" (a mistyped link, a form
 * switched off, and a form nobody has finished building are three different
 * situations for the visitor). None of these leaks anything: the reason says
 * nothing about the tenant, the form's contents, or any id.
 */
export const PUBLIC_FORM_UNAVAILABLE_REASONS = [
  /** No form exists at this address (mistyped, withdrawn, or never existed). */
  'FORM_NOT_FOUND',
  /** The form exists but its owner has switched it off. */
  'FORM_NOT_LIVE',
  /** The form is on, but has no consent item to show yet — it is unfinished. */
  'FORM_NOT_READY',
] as const;
export type PublicFormUnavailableReason = (typeof PUBLIC_FORM_UNAVAILABLE_REASONS)[number];

/**
 * `file` is the general upload field (photos and/or PDFs, with its own
 * allowed-kinds and size configuration — see consent-uploads.ts). `pdf` and
 * `excel` predate it and are kept because live forms use them: each behaves as
 * a single-type upload field. New forms get `file`; nothing migrates
 * automatically, because changing what a live form accepts is the owner's
 * decision, not a side effect of a deploy.
 */
export const CONSENT_FORM_FIELD_TYPES = ['text', 'file', 'pdf', 'excel'] as const;
export type ConsentFormFieldType = (typeof CONSENT_FORM_FIELD_TYPES)[number];

/** Whether this field type collects a FILE rather than a typed value. The one
 *  place that decision is made, so no caller has to remember the list. */
export function isFileField(fieldType: ConsentFormFieldType): boolean {
  return fieldType === 'file' || fieldType === 'pdf' || fieldType === 'excel';
}

/** A form's field configuration — never a submitted value. */
export interface ConsentFormCustomerField {
  id: string;
  formId: string;
  label: string;
  fieldType: ConsentFormFieldType;
  required: boolean;
  /** The form purpose this field is collected for; its value/upload goes into
   *  that purpose's documents in the vault customer folder (<purposeKey>__…). Identity
   *  no longer comes from any form field: it is the fixed contact input
   *  (subject_key) plus the system consent_ref_id. */
  purposeRowId: string | null;
  displayOrder: number;
  /** Optional instructions shown under the label on the public form (e.g.
   *  "Both sides, in one PDF"). Plain text the client wrote. */
  description: string | null;
  /** Upload fields only: which kinds of file this field accepts. Null for a
   *  text field, and for the legacy `pdf`/`excel` types, whose own name is
   *  already the answer. */
  allowedFileKinds: ConsentFormFileKind | null;
  /** Upload fields only: the size cap in bytes, at most
   *  UPLOAD_MAX_BYTES_CEILING. Null for a text field. */
  maxFileBytes: number | null;
}
