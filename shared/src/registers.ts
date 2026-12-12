/**
 * The seven compliance registers, exactly as the reference workbook
 * "DPDP Artifacts (4).xlsx" defines them: the same sheet names, header
 * positions, column names and column order (26 + 28 + 27 + 30 + 24 + 22 + 11
 * = 168 columns). This file is the ONE definition every part uses: the
 * platform's forms, tables and record views, validation, Excel templates,
 * import, export, and the Gateway's register workbooks.
 *
 * A register row comes from one of two places:
 *
 *   PLATFORM ROWS — records created by a DPDP workflow (a consent form
 *   submission, a reported incident, a request or grievance ticket, an
 *   inventory entry, a processor). Each column then has a SOURCE:
 *     - 'record' : derived from what the module records. Read-only in the
 *                  register; change it in the module itself.
 *     - 'manual' : a register field the module does not model, versioned in
 *                  register_record_details and edited in the register.
 *     - 'vault'  : a personal value kept only in the local vault (I1); the
 *                  Gateway fills it in when it writes the workbook.
 *
 *   REGISTER ENTRIES — records added directly to a register (Add Record, or
 *   an imported Excel row). Every column is the business user's own value.
 *   They are kept ONLY in the register workbook in the business's own vault,
 *   written by its Gateway; DPDP never stores their values. Adding or
 *   importing an entry records information — it never sends a notification,
 *   erases data, or creates consent evidence.
 *
 * Third Party Processors are the exception: a processor is business metadata
 * that other modules link to (Data Inventory vendors), so Add Record and
 * import create real processor records in DPDP.
 */

export const REGISTER_KEYS = [
  'consent',
  'inventory',
  'breach',
  'dpr',
  'grievance',
  'processors',
  'checklist',
] as const;
export type RegisterKey = (typeof REGISTER_KEYS)[number];

export function isRegisterKey(value: unknown): value is RegisterKey {
  return typeof value === 'string' && (REGISTER_KEYS as readonly string[]).includes(value);
}

export type RegisterColumnSource = 'record' | 'manual' | 'vault';
export type RegisterFieldInput =
  | 'text'
  | 'textarea'
  | 'date'
  | 'number'
  | 'yesno'
  | 'yesnona'
  | 'yesnounknown'
  | 'select'
  | 'multiselect';

export interface RegisterColumn {
  name: string;
  source: RegisterColumnSource;
  /** How the field is entered and stored. Defaults to 'text'. */
  input?: RegisterFieldInput;
  /** 'select' / 'multiselect': the ONLY accepted values (processors). */
  options?: readonly string[];
  /** Values no longer offered but still accepted when a record that already
   *  holds one is saved unchanged (so an old record stays editable). */
  legacyOptions?: readonly string[];
  /** Typical values offered to pick from; any other text is accepted too. */
  suggestions?: readonly string[];
  /** Several values in one cell ("Name, Mobile, Email"). */
  multiple?: boolean;
  /** Must be filled in (processors: name). */
  required?: boolean;
  /** A short input hint. */
  hint?: string;
}

export interface RegisterDefinition {
  key: RegisterKey;
  /** Name shown in DPDP (correct spelling). */
  title: string;
  /** Register folder inside <vault>\01_Registers\. */
  folder: string;
  /** Fixed file name inside that folder. */
  fileName: string;
  /** The reference workbook's sheet name, written exactly as it is there. */
  sheetName: string;
  /** Other sheet names accepted on import (compared without case/extra spaces). */
  sheetAliases: readonly string[];
  /** 1-based row of the column headers; data starts on the next row. */
  headerRow: number;
  /** The column holding the record's identifier, if the register has one. */
  idColumn: string | null;
  /** Columns that identify a record — duplicate detection and editing. */
  keyColumns: readonly string[];
  /** Prefix of identifiers generated for new entries left blank (e.g. INC-2026-0001). */
  idPrefix: string | null;
  columns: readonly RegisterColumn[];
}

const r = (name: string, input: RegisterFieldInput = 'text', extra: Partial<RegisterColumn> = {}) =>
  ({ name, source: 'record', input, ...extra }) as RegisterColumn;
const v = (name: string, input: RegisterFieldInput = 'text', extra: Partial<RegisterColumn> = {}) =>
  ({ name, source: 'vault', input, ...extra }) as RegisterColumn;
const m = (name: string, input: RegisterFieldInput = 'text', extra: Partial<RegisterColumn> = {}) =>
  ({ name, source: 'manual', input, ...extra }) as RegisterColumn;

/** Data Inventory's platform register field (strict, as before). */
export const RISK_RATINGS = ['Low', 'Medium', 'High', 'Critical'] as const;
/** Operational status of a processor. */
export const PROCESSOR_STATUSES = ['Active', 'Inactive'] as const;
/** Statuses offered before 2026-12-11; still accepted on existing records. */
export const PROCESSOR_LEGACY_STATUSES = ['Under review', 'Suspended', 'Terminated'] as const;
export const YES_NO = ['Yes', 'No'] as const;
export const YES_NO_NA = ['Yes', 'No', 'Not Applicable'] as const;
export const YES_NO_UNKNOWN = ['Yes', 'No', 'Unknown'] as const;
/** Separator of a processor's multiple-choice value as stored (and in Excel). */
export const MULTI_VALUE_SEPARATOR = '; ';
/** Separator of every other several-values cell ("Name, Mobile, Email"). */
export const LIST_SEPARATOR = ', ';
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

const SUBJECT_CATEGORIES = ['Customer', 'Employee', 'Vendor', 'Visitor', 'Student', 'Contractor'];
const DATA_ELEMENTS = [
  'Name',
  'Mobile',
  'Email',
  'Address',
  'PAN',
  'Aadhaar',
  'DOB',
  'Bank Details',
  'Passport',
];
const CHANNELS = ['Email', 'Website', 'Phone', 'Letter', 'In person', 'Mobile App'];
const LMH = ['Low', 'Medium', 'High'];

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
    sheetName: 'Consent Register',
    sheetAliases: [],
    headerRow: 5,
    idColumn: 'Consent ID',
    // One platform consent reference has a row per purpose.
    keyColumns: ['Consent ID', 'Purpose of Processing'],
    idPrefix: 'CON',
    columns: [
      r('Consent ID'),
      r('Data Principal ID'),
      v('Data Principal Name'),
      m('Data Subject Category', 'text', { suggestions: SUBJECT_CATEGORIES }),
      r('Purpose of Processing'),
      r('Personal Data Collected', 'text', { multiple: true, suggestions: DATA_ELEMENTS }),
      r('Processing Basis', 'text', { suggestions: ['Consent', 'Legitimate Use'] }),
      r('Privacy Notice Version'),
      r('Consent Obtained', 'yesno'),
      r('Consent Date', 'date'),
      r('Consent Method', 'text', {
        suggestions: ['Website', 'Mobile App', 'Paper Form', 'Email', 'SMS', 'API'],
      }),
      r('Consent Language'),
      r('Proof of Consent'),
      r('Processing Status', 'text', { suggestions: ['Active', 'Withdrawn', 'Expired'] }),
      r('Withdrawal Date', 'date'),
      r('Withdrawal Method'),
      r('Deletion Completed', 'yesnona'),
      r('Deletion Date', 'date'),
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
    sheetName: 'Data Inventory',
    sheetAliases: [],
    headerRow: 5,
    // No visible ID column in the reference: a record is identified by these.
    idColumn: null,
    keyColumns: ['Department', 'Business Process', 'Application/System', 'Dataset Name'],
    idPrefix: null,
    columns: [
      m('Department'),
      m('Business Process'),
      m('Process Owner'),
      r('Application/System'),
      m('Application Owner'),
      m('Data Subject Category', 'text', { suggestions: SUBJECT_CATEGORIES }),
      r('Dataset Name'),
      r('Personal Data Elements', 'text', { multiple: true, suggestions: DATA_ELEMENTS }),
      r('Purpose of Processing'),
      r('Legal Basis', 'text', {
        suggestions: ['Consent', 'Legitimate Use', 'Legal Obligation', 'Contract'],
      }),
      m('Source of Data'),
      r('Storage Location'),
      m('Collection Method', 'text', {
        multiple: true,
        suggestions: ['Email', 'Business Application', 'Hard Copy', 'WhatsApp', 'Website'],
      }),
      r('Hosting', 'text', { suggestions: ['On-premises', 'Cloud', 'Hybrid'] }),
      m('Country'),
      r('Third Party Processor'),
      m('Cross-border Transfer', 'yesno'),
      m('Recipients'),
      r('Retention Period'),
      m('Disposal Method'),
      m('Security Controls', 'textarea'),
      r('Access Roles'),
      m('Consent required?', 'yesno'),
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
    sheetName: 'Data Breach Tracker',
    sheetAliases: [],
    headerRow: 4,
    idColumn: 'Incident ID',
    keyColumns: ['Incident ID'],
    idPrefix: 'INC',
    columns: [
      r('Incident ID'),
      r('Date Reported', 'date'),
      r('Reported By'),
      m('Business Unit'),
      m('Incident Owner'),
      m('Discovery Method', 'text', {
        suggestions: [
          'Internal monitoring',
          'Employee report',
          'Customer complaint',
          'Third-party notification',
          'Audit',
        ],
      }),
      r('Incident Description', 'textarea'),
      r('Personal Data Involved', 'text', { suggestions: ['Yes', 'No'] }),
      m('Data Subjects Affected', 'text', { suggestions: SUBJECT_CATEGORIES }),
      r('Categories of Personal Data', 'text', { multiple: true, suggestions: DATA_ELEMENTS }),
      r('Estimated Records Affected', 'number'),
      r('Systems Affected'),
      r('Root Cause', 'textarea'),
      m('Third Party Involved', 'yesno'),
      m('Third Party Name'),
      m('Containment Date', 'date'),
      r('Risk Severity', 'text', { suggestions: [...LMH, 'Critical'] }),
      m('Regulatory Notification Required', 'yesno'),
      r('Board Notification Date', 'date'),
      m('Data Principal Notification Required', 'yesno'),
      r('Investigation Status', 'text', {
        suggestions: ['Open', 'In Progress', 'Contained', 'Closed'],
      }),
      r('Corrective Actions', 'textarea'),
      m('Target Closure Date', 'date'),
      r('Actual Closure Date', 'date'),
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
    sheetName: 'Data Principla request Register',
    sheetAliases: ['Data Principal Request Register', 'Data Principal Requests'],
    headerRow: 3,
    idColumn: 'Request ID',
    keyColumns: ['Request ID'],
    idPrefix: 'DPR',
    columns: [
      r('Request ID'),
      r('Date Received', 'date'),
      r('Request Channel', 'text', { suggestions: [...CHANNELS, 'Online request portal'] }),
      v('Data Principal Name'),
      v('Employee/Customer/Vendor ID'),
      m('Data Subject Category', 'text', { suggestions: SUBJECT_CATEGORIES }),
      r('Contact Details'),
      r('Identity Verification Completed', 'yesno'),
      r('Verification Method'),
      r('Request Type', 'text', {
        suggestions: ['Access', 'Correction', 'Erasure', 'Nomination', 'Withdrawal of consent'],
      }),
      r('Request Description', 'textarea'),
      m('Systems to be Searched'),
      m('Business Owner'),
      r('Privacy Officer Assigned'),
      m('Date Acknowledged', 'date'),
      r('Target Response Date', 'date'),
      r('Status', 'text', {
        suggestions: ['Open', 'In Progress', 'Completed', 'Rejected', 'Closed'],
      }),
      m('Data Located', 'yesno'),
      m('Exceptions Applied'),
      m('Date Response Sent', 'date'),
      m('Response Method', 'text', { suggestions: CHANNELS }),
      r('Request Outcome'),
      m('Reason for Rejection'),
      r('Date Closed', 'date'),
      m('Customer Satisfaction'),
      r('Escalated to Grievance Officer', 'yesno'),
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
    sheetName: 'Grievanced register',
    sheetAliases: ['Grievance Register'],
    headerRow: 4,
    idColumn: 'Grievance ID',
    keyColumns: ['Grievance ID'],
    idPrefix: 'GRV',
    columns: [
      r('Grievance ID'),
      r('Date Received', 'date'),
      r('Received Through', 'text', { suggestions: [...CHANNELS, 'Online grievance portal'] }),
      v('Data Principal Name'),
      v('ID/Reference'),
      m('Data Subject Category', 'text', { suggestions: SUBJECT_CATEGORIES }),
      r('Contact Details'),
      r('Grievance Category'),
      r('Grievance Description', 'textarea'),
      m('Business Unit'),
      r('Assigned To'),
      m('Acknowledgement Date', 'date'),
      r('Target Resolution Date', 'date'),
      r('Investigation Status', 'text', {
        suggestions: ['Open', 'In Progress', 'Resolved', 'Closed'],
      }),
      m('Root Cause', 'textarea'),
      m('Corrective Action', 'textarea'),
      m('Response Sent Date', 'date'),
      r('Resolution', 'textarea'),
      r('Escalated to Grievance Officer', 'yesno'),
      m('Escalated to Data Protection Board', 'yesno'),
      r('Closure Date', 'date'),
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
    sheetName: 'Third Party Processor Register',
    sheetAliases: ['Third Party Processors'],
    headerRow: 5,
    idColumn: 'Vendor ID',
    keyColumns: ['Vendor ID'],
    idPrefix: null, // DPDP numbers processors itself (VND-001…)
    columns: [
      // Yes/No/Unknown: nothing is assumed — a contract term nobody has
      // checked is "Unknown", not "No".
      r('Vendor ID'),
      m('Processor Name', 'text', { required: true }),
      m('Service Provided', 'text', { hint: 'e.g. Cloud hosting, payroll, booking engine' }),
      m('Business Owner'),
      m('Contract Owner'),
      m('Data Subjects', 'multiselect', { options: PROCESSOR_DATA_SUBJECTS }),
      m('Personal Data Processed', 'textarea', { hint: 'Categories, e.g. name, mobile, ID proof' }),
      m('Purpose of Processing', 'textarea'),
      m('Processing Basis', 'select', { options: PROCESSING_BASES }),
      m('Countries of Processing', 'text', { hint: 'Comma-separated, e.g. India, Singapore' }),
      m('Cross-border Transfer', 'yesnounknown'),
      m('Security Assessment Completed', 'yesnounknown'),
      m('Last Due Diligence Date', 'date'),
      m('Next Review Date', 'date'),
      m('DPA Signed', 'yesnounknown'),
      m('Confidentiality Clause', 'yesnounknown'),
      m('Sub-processors Used', 'text', { hint: 'Names, or No / Unknown' }),
      m('Incident Notification Clause', 'yesnounknown'),
      m('Audit Rights', 'yesnounknown'),
      // As recorded by the business — DPDP never calculates or requires it.
      m('Risk Rating', 'text', { suggestions: LMH }),
      m('Status', 'select', {
        options: PROCESSOR_STATUSES,
        legacyOptions: PROCESSOR_LEGACY_STATUSES,
      }),
      m('Remarks', 'textarea'),
    ],
  },
  checklist: {
    key: 'checklist',
    title: 'DPDP Compliance Checklist',
    folder: 'Compliance_Checklist',
    fileName: 'DPDP_Compliance_Checklist.xlsx',
    sheetName: 'DPDP Compliance Checklist',
    sheetAliases: ['Compliance Checklist'],
    headerRow: 1,
    idColumn: 'Control ID',
    keyColumns: ['Control ID'],
    idPrefix: 'C',
    columns: [
      m('Control ID'),
      m('DPDP Section'),
      m('Compliance Requirement'),
      m('Control Objective', 'textarea'),
      m('Status', 'text', {
        suggestions: ['Not Started', 'In Progress', 'Implemented', 'Not Applicable'],
      }),
      m('Evidence Required'),
      m('Control Owner'),
      m('Priority', 'text', { suggestions: LMH }),
      m('Target Date', 'date'),
      m('Review Date', 'date'),
      m('Remarks', 'textarea'),
    ],
  },
};

/**
 * The 15 predefined controls of the reference checklist (C-001…C-015). These
 * are template DEFINITIONS, not the business's compliance status: Status,
 * owner, priority, dates and remarks start empty, and DPDP Section / Control
 * Objective are left for the business to confirm (the reference values were
 * not supplied).
 */
export const CHECKLIST_CONTROLS: ReadonlyArray<{
  'Control ID': string;
  'Compliance Requirement': string;
  'Evidence Required': string;
}> = [
  ['C-001', 'Privacy Notice issued', 'Privacy Notice'],
  ['C-002', 'Consent obtained', 'Consent Register'],
  ['C-003', 'Consent withdrawal', 'Portal/SOP'],
  ['C-004', 'Legitimate use documented', 'Process Docs'],
  ['C-005', 'Security safeguards', 'Security Controls'],
  ['C-006', 'Data breach process', 'IR Plan'],
  ['C-007', 'Retention schedule', 'Retention Policy'],
  ['C-008', 'Rights management', 'Request Register'],
  ['C-009', 'Grievance process', 'Grievance Register'],
  ['C-010', 'Third-party governance', 'Processor Register'],
  ['C-011', 'Data Inventory', 'Inventory'],
  ['C-012', 'Record of processing activity', 'RoPA'],
  ['C-013', 'Training', 'Training Logs'],
  ['C-014', 'Internal Audit', 'Audit Report'],
  ['C-015', 'Management Review', 'Minutes'],
].map(([id, requirement, evidence]) => ({
  'Control ID': id!,
  'Compliance Requirement': requirement!,
  'Evidence Required': evidence!,
}));

/** Registers whose entries the Gateway keeps in the vault (all but processors). */
export function registerKeptInVault(key: RegisterKey): boolean {
  return key !== 'processors';
}

export function manualColumns(key: RegisterKey): RegisterColumn[] {
  return REGISTERS[key].columns.filter((c) => c.source === 'manual');
}

/** Longest value accepted for one field. */
export const REGISTER_FIELD_MAX_LENGTH = 2000;
/** Longest value of a long-text (textarea) field of a register entry. */
export const REGISTER_LONG_FIELD_MAX_LENGTH = 8000;

/** Values of the fields of one record, keyed by column name. */
export type RegisterFieldValues = Record<string, string>;

/**
 * Checks a platform record's register-field update (its 'manual' columns)
 * against the register definition. Returns the cleaned values (trimmed; empty
 * strings dropped) or a human-readable problem. Shared so the browser shows
 * exactly the rule the API enforces.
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
    if (column.input === 'number' && !/^-?\d+(\.\d+)?$/.test(value)) {
      return { ok: false, problem: `"${name}" must be a number.` };
    }
    for (const [input, allowed] of [
      ['yesno', YES_NO],
      ['yesnona', YES_NO_NA],
      ['yesnounknown', YES_NO_UNKNOWN],
    ] as const) {
      if (column.input === input && !(allowed as readonly string[]).includes(value)) {
        return { ok: false, problem: `"${name}" must be ${listOr(allowed)}.` };
      }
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

/** Only the fields that are part of the register now, e.g. before editing an
 *  old record (drops anything no longer a register field). */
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

function listOr(values: readonly string[]): string {
  return values.length <= 2
    ? values.join(' or ')
    : `${values.slice(0, -1).join(', ')} or ${values[values.length - 1]}`;
}

// --- Dates as the reference workbook shows them -------------------------------

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** 'YYYY-MM-DD' -> '16-Jul-2026'. Anything else is returned unchanged. */
export function formatRegisterDate(value: string | null | undefined): string {
  if (!value) return '';
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!iso) return value;
  return `${iso[3]}-${MONTHS[Number(iso[2]) - 1]}-${iso[1]}`;
}

/** An Excel date serial (1900 system) as 'YYYY-MM-DD'. */
export function excelSerialToIsoDate(serial: number): string | null {
  if (!Number.isFinite(serial) || serial < 1 || serial > 2958465) return null;
  const ms = Math.round((serial - 25569) * 86_400_000);
  return new Date(ms).toISOString().slice(0, 10);
}

/**
 * Reads a date typed as text: 2026-07-16, 16-Jul-2026, 16 Jul 2026,
 * 16/07/2026, 16-07-2026, 16.07.2026 (day first, as in India). Returns
 * 'YYYY-MM-DD', or null when it is not a real calendar date.
 */
export function parseRegisterDate(text: string): string | null {
  const s = text.trim();
  let y: number;
  let mo: number;
  let d: number;
  let match: RegExpExecArray | null;
  if ((match = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ].*)?$/.exec(s))) {
    [y, mo, d] = [Number(match[1]), Number(match[2]), Number(match[3])];
  } else if ((match = /^(\d{1,2})[-\s/.]([A-Za-z]{3,9})[-\s/.,]+(\d{4})$/.exec(s))) {
    const idx = MONTHS.findIndex(
      (name) => name.toLowerCase() === match![2]!.slice(0, 3).toLowerCase(),
    );
    if (idx < 0) return null;
    [y, mo, d] = [Number(match[3]), idx + 1, Number(match[1])];
  } else if ((match = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(s))) {
    [y, mo, d] = [Number(match[3]), Number(match[2]), Number(match[1])];
  } else {
    return null;
  }
  const iso = `${String(y).padStart(4, '0')}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  return isIsoDate(iso) ? iso : null;
}

// --- Register entries: one row's values, checked the same everywhere ----------

export interface RegisterValueProblem {
  column: string;
  problem: string;
}

const YES_WORDS = new Set(['yes', 'y', 'true']);
const NO_WORDS = new Set(['no', 'n', 'false']);
const NA_WORDS = new Set(['not applicable', 'n/a', 'na', 'not-applicable']);

/**
 * Cleans one register row as typed or imported: trims, normalises Yes/No,
 * dates ('YYYY-MM-DD'), numbers and choice values, and reports every problem
 * by column. Lenient where the business's own wording is valid: suggestion
 * lists are only suggestions. Values in columns that are not part of the
 * register are refused, never silently dropped.
 */
export function normaliseRegisterRow(
  key: RegisterKey,
  input: Record<string, unknown>,
): { values: RegisterFieldValues; problems: RegisterValueProblem[] } {
  const def = REGISTERS[key];
  const byName = new Map(def.columns.map((c) => [c.name, c]));
  const values: RegisterFieldValues = {};
  const problems: RegisterValueProblem[] = [];
  for (const [name, raw] of Object.entries(input)) {
    const column = byName.get(name);
    if (!column) {
      problems.push({ column: name, problem: 'is not a column of this register.' });
      continue;
    }
    if (raw === null || raw === undefined) continue;
    if (typeof raw !== 'string' && typeof raw !== 'number' && typeof raw !== 'boolean') {
      problems.push({ column: name, problem: 'must be text.' });
      continue;
    }
    const outcome = normaliseRegisterValue(column, String(raw));
    if ('problem' in outcome) problems.push({ column: name, problem: outcome.problem });
    else if (outcome.value) values[name] = outcome.value;
  }
  for (const c of def.columns) {
    if (c.required && !values[c.name]) problems.push({ column: c.name, problem: 'is required.' });
  }
  return { values, problems };
}

export function normaliseRegisterValue(
  column: RegisterColumn,
  raw: string,
): { value: string } | { problem: string } {
  // Control characters other than line breaks/tabs have no place in a register.
  // eslint-disable-next-line no-control-regex
  const controlChars = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
  const value = raw.replace(/\r\n?/g, '\n').replace(controlChars, '').trim();
  if (!value) return { value: '' };
  const max =
    column.input === 'textarea' ? REGISTER_LONG_FIELD_MAX_LENGTH : REGISTER_FIELD_MAX_LENGTH;
  if (value.length > max) return { problem: `is longer than ${max} characters.` };
  const lower = value.toLowerCase();
  switch (column.input) {
    case 'date': {
      const iso = parseRegisterDate(value);
      return iso ? { value: iso } : { problem: `"${value}" is not a date (e.g. 16-Jul-2026).` };
    }
    case 'number': {
      const n = value.replace(/[,\s]/g, '');
      return /^-?\d+(\.\d+)?$/.test(n) ? { value: n } : { problem: `"${value}" is not a number.` };
    }
    case 'yesno':
    case 'yesnona':
    case 'yesnounknown': {
      if (YES_WORDS.has(lower)) return { value: 'Yes' };
      if (NO_WORDS.has(lower)) return { value: 'No' };
      if (column.input === 'yesnona' && NA_WORDS.has(lower)) return { value: 'Not Applicable' };
      if (column.input === 'yesnounknown' && lower === 'unknown') return { value: 'Unknown' };
      const allowed =
        column.input === 'yesno' ? YES_NO : column.input === 'yesnona' ? YES_NO_NA : YES_NO_UNKNOWN;
      return { problem: `must be ${listOr(allowed)} (found "${value}").` };
    }
    case 'select': {
      const allowed = [...(column.options ?? []), ...(column.legacyOptions ?? [])];
      const hit = allowed.find((o) => o.toLowerCase() === lower);
      return hit
        ? { value: hit }
        : { problem: `must be one of: ${(column.options ?? []).join(', ')} (found "${value}").` };
    }
    case 'multiselect': {
      const parts = value
        .split(/[;,]/)
        .map((p) => p.trim())
        .filter(Boolean);
      const out: string[] = [];
      for (const part of parts) {
        const hit = (column.options ?? []).find((o) => o.toLowerCase() === part.toLowerCase());
        if (!hit) {
          return {
            problem: `may only contain: ${(column.options ?? []).join(', ')} (found "${part}").`,
          };
        }
        out.push(hit);
      }
      return { value: joinMultiValue(out) };
    }
    default:
      if (column.multiple) {
        return {
          value: [
            ...new Set(
              value
                .split(/[;,]/)
                .map((p) => p.trim())
                .filter(Boolean),
            ),
          ].join(LIST_SEPARATOR),
        };
      }
      return { value };
  }
}

/**
 * The identity of a row: its key columns, normalised (case, spacing). Two
 * rows with the same identity are the same record. Empty when every key
 * column is blank.
 */
export function registerRowIdentity(key: RegisterKey, values: RegisterFieldValues): string {
  const parts = REGISTERS[key].keyColumns.map((c) =>
    (values[c] ?? '').trim().replace(/\s+/g, ' ').toLowerCase(),
  );
  return parts.every((p) => !p) ? '' : parts.join('␟');
}

/** Sheet name / header text compared without case, outer or repeated spaces. */
export function normaliseSheetText(text: string): string {
  return text.trim().replace(/\s+/g, ' ').toLowerCase();
}

/** Whether a worksheet name is this register's (reference name or alias). */
export function sheetIsRegister(sheetName: string, key: RegisterKey): boolean {
  const def = REGISTERS[key];
  const name = normaliseSheetText(sheetName);
  return [def.sheetName, def.title, ...def.sheetAliases].some(
    (n) => normaliseSheetText(n) === name,
  );
}

/** Excel's column letter (0 -> A, 27 -> AB). */
export function columnLetter(index: number): string {
  let n = index + 1;
  let s = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    s = String.fromCharCode(65 + rem) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

/** The record ID format of each register's ID column. */
export const VENDOR_ID_RE = /^VND-\d{3,}$/;
export function formatVendorId(vendorNo: number): string {
  return `VND-${String(vendorNo).padStart(3, '0')}`;
}
/** A Vendor ID the business brought with an imported processor (kept as is). */
export const VENDOR_CODE_RE = /^[A-Za-z0-9][A-Za-z0-9 ._/-]{0,39}$/;
/** Internal short id of an inventory entry (not a register column). */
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

/** POST /processors/import — rows already checked by the Gateway's preview. */
export interface ProcessorImportResult {
  added: number;
  updated: number;
  skipped: number;
  rejected: Array<{ row: number; problem: string }>;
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

/** What one single-use nonce lets the browser do at the Gateway. */
export type VaultViewScope =
  | { kind: 'record'; consentRefId: string }
  | { kind: 'names' }
  | { kind: 'register'; register: RegisterKey | 'all'; access: 'read' | 'write' };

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

// --- Register workbook view (Gateway -> browser, live) ------------------------

/**
 * Where a row came from:
 *   platform — a DPDP workflow record (some columns managed by its module)
 *   entry    — added in the register (Add Record) or imported from Excel
 *   template — a predefined checklist control
 *   external — a row typed straight into the workbook, not yet confirmed
 */
export type RegisterRowOrigin = 'platform' | 'entry' | 'template' | 'external';

export interface RegisterViewRow {
  /** Opaque, stable within the workbook: identifies the row for edits. */
  rowKey: string;
  origin: RegisterRowOrigin;
  /** Platform rows: the DPDP record id (for its register fields / module page). */
  platformId: string | null;
  /** How the entry was created: 'manual' | 'import' (entries only). */
  addedBy: 'manual' | 'import' | null;
  /** The row's values differ from what DPDP last wrote (edited in Excel). */
  changedOutsideDpdp: boolean;
  /** 1-based worksheet row. */
  sheetRow: number;
  /** Hash of the values as read (sent back with an edit to detect a concurrent change). */
  contentHash: string;
  values: RegisterFieldValues;
}

export interface RegisterViewPage {
  register: RegisterKey;
  total: number;
  /** Rows matching the search/filter. */
  matched: number;
  page: number;
  pageSize: number;
  rows: RegisterViewRow[];
  workbook: {
    fileName: string;
    exists: boolean;
    updatedAt: string | null;
  };
}

export interface RegisterImportSheetPreview {
  register: RegisterKey;
  sheetName: string;
  total: number;
  valid: number;
  invalid: number;
  /** identical + conflicts + rows repeated inside the file. */
  duplicates: number;
  /** Rows exactly like a record already in the register (always skipped). */
  identical: number;
  /** Rows with the same key as an existing record but different values. */
  conflicts: number;
  /** Which existing row each conflict matches and which columns differ. */
  conflictRows: Array<{
    row: number;
    existingRow: number;
    existingCount: number;
    columns: string[];
  }>;
  /** A conflict may be added as a separate record (registers without an ID column). */
  canAddAsNew: boolean;
  /** Rows matching a record kept by its DPDP module (never overwritten). */
  platformDuplicates: number;
  errors: Array<{ row: number; column: string; problem: string }>;
  /** Problems with the sheet itself (wrong headers, missing sheet). */
  sheetProblem: string | null;
}

export interface RegisterImportPreview {
  importId: string;
  fileName: string;
  sheets: RegisterImportSheetPreview[];
  expiresAt: string;
  /** Processors only: the checked rows, which the browser sends to DPDP. */
  processorRows?: Array<{ row: number; values: RegisterFieldValues; duplicate: boolean }>;
}

/**
 * What happens to a conflict (same key, different values) on commit:
 * skip = keep the register as it is; update = replace the matching entry;
 * add = keep both (only registers without an ID column). Identical rows are
 * always skipped.
 */
export type RegisterImportMode = 'skip' | 'update' | 'add';

export interface RegisterImportResult {
  sheets: Array<{
    register: RegisterKey;
    added: number;
    updated: number;
    skipped: number;
    invalid: number;
  }>;
}
