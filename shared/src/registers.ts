/**
 * The six compliance registers, with the column layout of the reference
 * workbook "DPDP Artifacts (2).xlsx" (same names, same order).
 *
 * Every column has a SOURCE:
 *   - 'record' : derived from what the platform module already records
 *                (incident reference, SLA dates, statuses…). Read-only here;
 *                change it in the module itself.
 *   - 'manual' : a register field the module does not model. Kept as an
 *                append-only, versioned "register details" record per item
 *                (register_record_details) and edited on the record's page.
 *   - 'vault'  : a personal value that stays in the business's own local
 *                vault (I1). The platform never stores it; the Gateway fills
 *                it in when it writes the register workbook, and the browser
 *                reads it live from the Gateway for display.
 *
 * One consolidated workbook per register lives in its own register folder,
 * <vault>\01_Registers\<folder>\<fileName> (permanent registers are kept
 * apart from on-demand exports in 02_Exports). The Gateway regenerates the
 * register sheet from the source of truth, so a record that is edited (or a
 * sync that is retried) can never produce a duplicate row: rows are keyed by
 * the record's generated ID. The Consent workbook additionally holds the
 * customers' submitted answers (see agent/src/vault/consent-workbook.ts).
 */

export const REGISTER_KEYS = [
  'consent',
  'inventory',
  'breach',
  'dpr',
  'grievance',
  'processors',
] as const;
export type RegisterKey = (typeof REGISTER_KEYS)[number];

export function isRegisterKey(value: unknown): value is RegisterKey {
  return typeof value === 'string' && (REGISTER_KEYS as readonly string[]).includes(value);
}

export type RegisterColumnSource = 'record' | 'manual' | 'vault';
export type RegisterFieldInput =
  'text' | 'textarea' | 'date' | 'yesno' | 'yesnounknown' | 'select' | 'multiselect';

export interface RegisterColumn {
  name: string;
  source: RegisterColumnSource;
  /** Manual columns only: how the field is edited. Defaults to 'text'. */
  input?: RegisterFieldInput;
  options?: readonly string[];
  /** Values no longer offered but still accepted when a record that already
   *  holds one is saved unchanged (so an old record stays editable). */
  legacyOptions?: readonly string[];
  /** Manual columns only: must be filled in (processors: name). */
  required?: boolean;
  /** Form grouping (processors) and a short input hint. */
  section?: string;
  hint?: string;
}

export interface RegisterDefinition {
  key: RegisterKey;
  title: string;
  /** Register folder inside <vault>\01_Registers\. */
  folder: string;
  /** Fixed file name inside that folder. */
  fileName: string;
  /** The column that carries the record's generated ID. */
  idColumn: string;
  columns: readonly RegisterColumn[];
}

const r = (name: string): RegisterColumn => ({ name, source: 'record' });
const v = (name: string): RegisterColumn => ({ name, source: 'vault' });
const m = (
  name: string,
  input: RegisterFieldInput = 'text',
  extra: Partial<RegisterColumn> = {},
): RegisterColumn => ({ name, source: 'manual', input, ...extra });

/** Data Inventory only (its reference column). The processor register has no
 *  risk rating — removed by decision on 2026-12-11. */
export const RISK_RATINGS = ['Low', 'Medium', 'High', 'Critical'] as const;
/** Operational status of a processor. */
export const PROCESSOR_STATUSES = ['Active', 'Inactive'] as const;
/** Statuses offered before 2026-12-11; still accepted on existing records. */
export const PROCESSOR_LEGACY_STATUSES = ['Under review', 'Suspended', 'Terminated'] as const;
/** Processor fields that are no longer part of the register. Kept in the
 *  record's earlier versions (history), never shown or written again. */
export const PROCESSOR_RETIRED_FIELDS = ['Risk Rating'] as const;
export const YES_NO = ['Yes', 'No'] as const;
export const YES_NO_UNKNOWN = ['Yes', 'No', 'Unknown'] as const;
/** Separator of a multiple-choice value as stored (and shown in Excel). */
export const MULTI_VALUE_SEPARATOR = '; ';
export const PROCESSOR_DATA_SUBJECTS = [
  'Customers',
  'Guests',
  'Clients',
  'Employees',
  'Job applicants',
  'Suppliers / vendors',
  'Website visitors',
  'Children',
  'Other',
] as const;
export const PROCESSING_BASES = [
  'Consent',
  'Legitimate use (Section 7)',
  'Not yet determined',
] as const;

const PROC_BASIC = 'Basic information';
const PROC_DATA = 'Data processing information';
const PROC_CONTRACT = 'Contractual safeguards';
const PROC_REVIEW = 'Security assessment and review information';
const PROC_STATUS = 'Operational status and remarks';
/** The processor form's sections, in order. */
export const PROCESSOR_SECTIONS = [
  PROC_BASIC,
  PROC_DATA,
  PROC_CONTRACT,
  PROC_REVIEW,
  PROC_STATUS,
] as const;

/** Relative path of a register workbook inside the vault (Windows separators). */
export function registerWorkbookPath(key: RegisterKey): string {
  const def = REGISTERS[key];
  return `01_Registers\\${def.folder}\\${def.fileName}`;
}

export const REGISTERS: Record<RegisterKey, RegisterDefinition> = {
  consent: {
    key: 'consent',
    title: 'Consent Register',
    folder: 'Consent',
    fileName: 'Consent_Register.xlsx',
    idColumn: 'Consent ID',
    columns: [
      r('Consent ID'),
      r('Data Principal ID'),
      v('Data Principal Name'),
      m('Data Subject Category'),
      r('Purpose of Processing'),
      r('Personal Data Collected'),
      r('Processing Basis'),
      r('Privacy Notice Version'),
      r('Consent Obtained'),
      r('Consent Date'),
      r('Consent Method'),
      r('Consent Language'),
      r('Proof of Consent'),
      r('Processing Status'),
      r('Withdrawal Date'),
      r('Withdrawal Method'),
      r('Deletion Completed'),
      r('Deletion Date'),
      r('Retention exception'),
      m('Third Party Sharing', 'yesno'),
      m('Third Party Name'),
      m('Consent reviewed', 'yesno'),
      m('Cross-border Transfer', 'yesno'),
      m('Business Owner'),
      m('Last Review Date', 'date'),
      m('Remarks', 'textarea'),
    ],
  },
  inventory: {
    key: 'inventory',
    title: 'Data Inventory',
    folder: 'Data_Inventory',
    fileName: 'Data_Inventory.xlsx',
    // The reference sheet has no ID column; the generated ID is added first
    // so every row stays identifiable (all 26 reference columns follow).
    idColumn: 'Inventory ID',
    columns: [
      r('Inventory ID'),
      m('Department'),
      m('Business Process'),
      m('Process Owner'),
      r('Application/System'),
      m('Application Owner'),
      m('Data Subject Category'),
      r('Dataset Name'),
      r('Personal Data Elements'),
      r('Purpose of Processing'),
      r('Legal Basis'),
      m('Source of Data'),
      r('Storage Location'),
      r('Hosting'),
      m('Country'),
      r('Third Party Processor'),
      m('Cross-border Transfer', 'yesno'),
      m('Recipients'),
      r('Retention Period'),
      m('Disposal Method'),
      m('Security Controls', 'textarea'),
      r('Access Roles'),
      m('Risk Rating', 'select', { options: RISK_RATINGS }),
      m('Volume'),
      m('Last Review Date', 'date'),
      m('Next Review Date', 'date'),
      m('Comments', 'textarea'),
    ],
  },
  breach: {
    key: 'breach',
    title: 'Data Breach Tracker',
    folder: 'Data_Breach',
    fileName: 'Data_Breach_Tracker.xlsx',
    idColumn: 'Incident ID',
    columns: [
      r('Incident ID'),
      r('Date Reported'),
      r('Reported By'),
      m('Business Unit'),
      m('Incident Owner'),
      m('Discovery Method'),
      r('Incident Description'),
      r('Personal Data Involved'),
      m('Data Subjects Affected'),
      r('Categories of Personal Data'),
      r('Estimated Records Affected'),
      r('Systems Affected'),
      r('Root Cause'),
      m('Third Party Involved', 'yesno'),
      m('Third Party Name'),
      m('Containment Date', 'date'),
      r('Risk Severity'),
      m('Regulatory Notification Required', 'yesno'),
      r('Board Notification Date'),
      m('Data Principal Notification Required', 'yesno'),
      r('Investigation Status'),
      r('Corrective Actions'),
      m('Target Closure Date', 'date'),
      r('Actual Closure Date'),
      m('Lessons Learned', 'textarea'),
      r('Evidence Location'),
      m('Remarks', 'textarea'),
    ],
  },
  dpr: {
    key: 'dpr',
    title: 'Data Principal Request Register',
    folder: 'Data_Principal_Requests',
    fileName: 'Data_Principal_Request_Register.xlsx',
    idColumn: 'Request ID',
    columns: [
      r('Request ID'),
      r('Date Received'),
      r('Request Channel'),
      v('Data Principal Name'),
      v('Employee/Customer/Vendor ID'),
      m('Data Subject Category'),
      r('Contact Details'),
      r('Identity Verification Completed'),
      r('Verification Method'),
      r('Request Type'),
      r('Request Description'),
      m('Systems to be Searched'),
      m('Business Owner'),
      r('Privacy Officer Assigned'),
      m('Date Acknowledged', 'date'),
      r('Target Response Date'),
      r('Status'),
      m('Data Located', 'yesno'),
      m('Exceptions Applied'),
      m('Date Response Sent', 'date'),
      m('Response Method'),
      r('Request Outcome'),
      m('Reason for Rejection'),
      r('Date Closed'),
      m('Customer Satisfaction'),
      r('Escalated to Grievance Officer'),
      m('Complaint to Data Protection Board', 'yesno'),
      m('Supporting Evidence'),
      m('Reviewer'),
      m('Remarks', 'textarea'),
    ],
  },
  grievance: {
    key: 'grievance',
    title: 'Grievance Register',
    folder: 'Grievances',
    fileName: 'Grievance_Register.xlsx',
    idColumn: 'Grievance ID',
    columns: [
      r('Grievance ID'),
      r('Date Received'),
      r('Received Through'),
      v('Data Principal Name'),
      v('ID/Reference'),
      m('Data Subject Category'),
      r('Contact Details'),
      r('Grievance Category'),
      r('Grievance Description'),
      m('Business Unit'),
      r('Assigned To'),
      m('Acknowledgement Date', 'date'),
      r('Target Resolution Date'),
      r('Investigation Status'),
      m('Root Cause'),
      m('Corrective Action'),
      m('Response Sent Date', 'date'),
      r('Resolution'),
      r('Escalated to Grievance Officer'),
      m('Escalated to Data Protection Board', 'yesno'),
      r('Closure Date'),
      m('Evidence Reference'),
      m('Reviewer'),
      m('Remarks', 'textarea'),
    ],
  },
  processors: {
    key: 'processors',
    title: 'Third Party Processor Register',
    folder: 'Third_Party_Processors',
    fileName: 'Third_Party_Processor_Register.xlsx',
    idColumn: 'Vendor ID',
    columns: [
      // 21 columns: the reference workbook's 22 without "Risk Rating"
      // (removed 2026-12-11). Yes/No/Unknown: nothing is assumed — a
      // contract term nobody has checked is "Unknown", not "No".
      r('Vendor ID'),
      m('Processor Name', 'text', { required: true, section: PROC_BASIC }),
      m('Service Provided', 'text', {
        section: PROC_BASIC,
        hint: 'e.g. Cloud hosting, payroll, booking engine',
      }),
      m('Business Owner', 'text', { section: PROC_BASIC }),
      m('Contract Owner', 'text', { section: PROC_BASIC }),
      m('Data Subjects', 'multiselect', { options: PROCESSOR_DATA_SUBJECTS, section: PROC_DATA }),
      m('Personal Data Processed', 'textarea', {
        section: PROC_DATA,
        hint: 'Categories, e.g. name, mobile, ID proof',
      }),
      m('Purpose of Processing', 'textarea', { section: PROC_DATA }),
      m('Processing Basis', 'select', { options: PROCESSING_BASES, section: PROC_DATA }),
      m('Countries of Processing', 'text', {
        section: PROC_DATA,
        hint: 'Comma-separated, e.g. India, Singapore',
      }),
      m('Cross-border Transfer', 'yesnounknown', { section: PROC_DATA }),
      m('Security Assessment Completed', 'yesnounknown', { section: PROC_REVIEW }),
      m('Last Due Diligence Date', 'date', { section: PROC_REVIEW }),
      m('Next Review Date', 'date', { section: PROC_REVIEW }),
      m('DPA Signed', 'yesnounknown', { section: PROC_CONTRACT }),
      m('Confidentiality Clause', 'yesnounknown', { section: PROC_CONTRACT }),
      m('Sub-processors Used', 'text', { section: PROC_DATA, hint: 'Names, or No / Unknown' }),
      m('Incident Notification Clause', 'yesnounknown', { section: PROC_CONTRACT }),
      m('Audit Rights', 'yesnounknown', { section: PROC_CONTRACT }),
      m('Status', 'select', {
        options: PROCESSOR_STATUSES,
        legacyOptions: PROCESSOR_LEGACY_STATUSES,
        section: PROC_STATUS,
      }),
      m('Remarks', 'textarea', { section: PROC_STATUS }),
    ],
  },
};

export function manualColumns(key: RegisterKey): RegisterColumn[] {
  return REGISTERS[key].columns.filter((c) => c.source === 'manual');
}

/** Longest value accepted for one manual field. */
export const REGISTER_FIELD_MAX_LENGTH = 2000;

/** Values of the manual fields of one record, keyed by column name. */
export type RegisterFieldValues = Record<string, string>;

/**
 * Checks a manual-field update against the register definition. Returns the
 * cleaned values (trimmed; empty strings dropped) or a human-readable problem.
 * Shared so the browser shows exactly the rule the API enforces.
 */
export function validateRegisterFields(
  key: RegisterKey,
  input: unknown,
  /** The record's current values: a value left UNCHANGED is accepted even if
   *  it is not one of today's options (an old record stays editable). */
  previous: RegisterFieldValues = {},
): { ok: true; values: RegisterFieldValues } | { ok: false; problem: string } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, problem: 'fields must be an object of column name to value.' };
  }
  const columns = new Map(manualColumns(key).map((c) => [c.name, c]));
  const values: RegisterFieldValues = {};
  for (const [name, raw] of Object.entries(input as Record<string, unknown>)) {
    const column = columns.get(name);
    if (!column)
      return { ok: false, problem: `"${name}" is not an editable field of this register.` };
    if (raw === null || raw === undefined) continue;
    if (typeof raw !== 'string') return { ok: false, problem: `"${name}" must be text.` };
    const value = raw.trim();
    if (!value) continue;
    if (value.length > REGISTER_FIELD_MAX_LENGTH) {
      return {
        ok: false,
        problem: `"${name}" is longer than ${REGISTER_FIELD_MAX_LENGTH} characters.`,
      };
    }
    if (previous[name] !== undefined && previous[name] === value) {
      values[name] = value;
      continue;
    }
    if (column.input === 'date' && !isIsoDate(value)) {
      return { ok: false, problem: `"${name}" must be a date (YYYY-MM-DD).` };
    }
    if (column.input === 'yesno' && !(YES_NO as readonly string[]).includes(value)) {
      return { ok: false, problem: `"${name}" must be Yes or No.` };
    }
    if (column.input === 'yesnounknown' && !(YES_NO_UNKNOWN as readonly string[]).includes(value)) {
      return { ok: false, problem: `"${name}" must be Yes, No or Unknown.` };
    }
    // A retired option (legacyOptions) is NOT accepted as a new value: it only
    // survives on a record that already had it and leaves it unchanged (above).
    if (column.input === 'select' && column.options && !column.options.includes(value)) {
      return { ok: false, problem: `"${name}" must be one of: ${column.options.join(', ')}.` };
    }
    if (column.input === 'multiselect' && column.options) {
      const bad = splitMultiValue(value).filter((v) => !column.options!.includes(v));
      if (bad.length > 0) {
        return { ok: false, problem: `"${name}" may only contain: ${column.options.join(', ')}.` };
      }
    }
    values[name] = value;
  }
  for (const c of columns.values()) {
    if (c.required && !values[c.name]) return { ok: false, problem: `"${c.name}" is required.` };
  }
  return { ok: true, values };
}

/** A stored multiple-choice value as its parts ("Guests; Employees"). */
export function splitMultiValue(value: string | undefined | null): string[] {
  return (value ?? '')
    .split(';')
    .map((v) => v.trim())
    .filter(Boolean);
}
export function joinMultiValue(values: readonly string[]): string {
  return [...new Set(values.map((v) => v.trim()).filter(Boolean))].join(MULTI_VALUE_SEPARATOR);
}

/** Only the fields that are part of the register now (drops retired ones such
 *  as the processors' old Risk Rating), e.g. before editing an old record. */
export function currentRegisterFields(
  key: RegisterKey,
  values: RegisterFieldValues,
): RegisterFieldValues {
  const names = new Set(manualColumns(key).map((c) => c.name));
  return Object.fromEntries(Object.entries(values).filter(([k]) => names.has(k)));
}

function isIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

/** The record ID format of each register's ID column. */
export const VENDOR_ID_RE = /^VND-\d{3,}$/;
export function formatVendorId(vendorNo: number): string {
  return `VND-${String(vendorNo).padStart(3, '0')}`;
}
/** Inventory has no reference ID; the entry UUID's first 8 hex, upper-case. */
export function inventoryRegisterId(entryId: string): string {
  return `INV-${entryId.replace(/-/g, '').slice(0, 8).toUpperCase()}`;
}

// --- Register details (manual fields) as the API returns them ----------------

export interface RegisterRecordDetails {
  register: RegisterKey;
  recordId: string;
  values: RegisterFieldValues;
  version: number;
  updatedAt: string | null;
  updatedBy: string | null;
}

// --- The snapshot the Gateway turns into workbooks ----------------------------

/**
 * One register row, central half. `cells` holds every 'record' and 'manual'
 * column; 'vault' columns are left out and filled in by the Gateway from the
 * local vault, matched by `vaultMatch` (a consent reference or the per-tenant
 * subject key — both pseudonymous).
 */
export interface RegisterSnapshotRow {
  id: string;
  cells: Record<string, string>;
  vaultMatch?: { consentRefId?: string; subjectKey?: string };
}

export interface RegisterSnapshot {
  format: 'dpdp-register-snapshot';
  version: 1;
  generatedAt: string;
  organisationName: string;
  registers: Array<{ key: RegisterKey; rows: RegisterSnapshotRow[] }>;
}

// --- Third Party Processors ----------------------------------------------------

export interface ThirdPartyProcessor {
  id: string;
  vendorId: string;
  status: 'active' | 'removed';
  values: RegisterFieldValues;
  version: number;
  createdAt: string;
  updatedAt: string | null;
}

// --- Consent Register (platform list + detail) ---------------------------------

export interface ConsentRegisterPurpose {
  purposeId: string;
  label: string;
  legalBasis: 'CONSENT' | 'STATUTORY_OR_SERVICE';
  granted: boolean;
  noticeVersionId: string | null;
  noticeVersion: number | null;
  /** Active / Withdrawn / Erased / Held by law / Not given / Required for service */
  status: string;
  withdrawnAt: string | null;
  withdrawalMethod: string | null;
  deletedAt: string | null;
  retentionException: string | null;
  fieldLabels: string[];
}

export interface ConsentRegisterItem {
  consentRefId: string;
  submissionId: string;
  /** Pseudonymous per-tenant HMAC (I2) — used for the proof-of-consent PDF. */
  subjectRef: string;
  dataPrincipalId: string;
  localReference: string | null;
  submittedAt: string;
  formId: string;
  formName: string;
  captureChannel: string | null;
  language: string | null;
  purposes: ConsentRegisterPurpose[];
  /** Summary over purposes: Active / Partly withdrawn / Withdrawn / Erased… */
  status: string;
  files: Array<{
    fieldLabel: string;
    filename: string;
    byteSize: number;
    contentType: string | null;
  }>;
}

// --- What the Gateway returns to the browser (live; never stored centrally) ----

export type VaultViewScope = { kind: 'record'; consentRefId: string } | { kind: 'names' };

export interface VaultNamesView {
  names: Array<{
    consentRefId: string;
    customerName: string | null;
    localReference: string | null;
    /**
     * The submission's Contact, MASKED by the Gateway before it leaves the PC
     * (e.g. "as•••@example.com", "••••••3210") — the Customer Directory list
     * never receives a full email or mobile. Absent from Gateways older than
     * 0.2.1; null when the record has no contact or it was erased.
     */
    contactMasked?: string | null;
    contactKind?: 'email' | 'mobile' | 'other' | null;
  }>;
}

export interface VaultRecordFileView {
  fileId: string;
  fieldLabel: string;
  originalFilename: string;
  contentType: string | null;
  bytes: number;
  sha256: string;
  createdAt: string;
  /** Inline copy for small files; null when too large to send in one view. */
  contentBase64: string | null;
}

export interface VaultRecordPurposeView {
  purposeId: string;
  purposeKey: string;
  label: string;
  legalBasis: string;
  outcome: string;
  status: string | null;
  statutoryHold: boolean;
  statutoryHoldReason: string | null;
  retentionUntil: string | null;
  noticeVersionId: string;
  values: Array<{ label: string; value: string }>;
  files: VaultRecordFileView[];
  history: Array<{ at: string; status: string; note: string }>;
}

export interface VaultRecordView {
  consentRefId: string;
  customerName: string | null;
  contact: string | null;
  localReference: string | null;
  captureChannel: string;
  language: string;
  submittedAt: string;
  writtenAt: string | null;
  form: { id: string; name: string };
  businessName: string | null;
  purposes: VaultRecordPurposeView[];
  events: Array<{ status: string; purposeKey: string; occurredAt: string; captureChannel: string }>;
}
