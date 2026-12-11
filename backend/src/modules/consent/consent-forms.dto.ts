import { BadRequestException } from '@nestjs/common';
import {
  CONSENT_FORM_FIELD_TYPES,
  CONSENT_FORM_FILE_KINDS,
  DEFAULT_UPLOAD_MAX_BYTES,
  FORM_LINK_CHANNELS,
  NOTICE_LANGUAGE_CODES,
  PURPOSE_LEGAL_BASES,
  type FormLinkChannel,
  type PurposeLegalBasis,
  UPLOAD_MAX_BYTES_CEILING,
  UPLOAD_MIN_BYTES,
  type ConsentFormFileKind,
} from '@dpdp/shared';

/** Request parsing for the new-UX consent forms — hand-written and total. */

export interface SaveFormInput {
  name: string;
  description: string | null;
  /** Client-authored Notice/Terms & Conditions, shown once above the form.
   *  Plain content the client owns — never generated here. */
  noticeText: string | null;
  /** Central DPDP Storage simplification: how many months this template's
   *  consent data should be retained in the client's local storage.
   *  Configuration only — never enforced/deleted by this endpoint. */
  retentionMonths: number | null;
}

/** The settings every form purpose carries (migration 1737005800000): its
 *  legal basis, its vault folder key, and for a statutory/service purpose why
 *  its records are held and for how long. */
export interface PurposeSettingsInput {
  legalBasis: PurposeLegalBasis;
  /** Purpose key (prefixes its documents in the vault customer folder). Null = derived from the label. */
  purposeKey: string | null;
  statutoryHoldReason: string | null;
  retentionMonths: number | null;
}

export interface AddRowInput extends PurposeSettingsInput {
  label: string;
  noticeText: string;
  active?: boolean;
  inventoryEntryId: string | null;
}

export interface UpdateRowInput extends PurposeSettingsInput {
  label: string;
  noticeText: string;
  inventoryEntryId: string | null;
}

export interface FormAnswerInput {
  consentPurposeId: string;
  granted: boolean;
}

export interface WidgetSubmissionInput {
  customerId: string;
  answers: FormAnswerInput[];
  language: string;
}

export interface LinkSubmissionFieldValueInput {
  fieldId: string;
  /** Set for a 'text' field. */
  textValue?: string;
  /** Set for a 'pdf'/'excel' field — original bytes, base64-encoded for
   *  transit. Decoded, never re-encoded, before being written anywhere. */
  file?: { filename: string; contentBase64: string };
}

export interface LinkSubmissionInput {
  /** The data principal's mobile number or email, from the form's fixed
   *  contact input. Normalised and HMAC'd into the subject_key (I2) so a
   *  repeat visitor is linked; never stored by this backend. Replaces the old
   *  "pick any field as Customer Identifier" option. */
  contact: string;
  /** Optional business reference (hotel folio / CA client code). */
  localReference: string | null;
  /** How the link was opened (?ch=): WEB_LINK, QR_DESK or CA_ONBOARDING. */
  captureChannel: FormLinkChannel;
  /** Language the itemised notice was shown in. */
  language: string;
  /** True once the visitor was shown the standalone itemised notice. A
   *  submission without it is refused (DPDP §5: notice before consent). */
  noticeAcknowledged: boolean;
  answers: FormAnswerInput[];
  /** The form's field values/files. Never stored in a Postgres column: they
   *  travel only inside the encrypted vault record staged for the business's
   *  own Gateway (SubmissionDeliveryService — the documented I1/R6 carve-out)
   *  and are nulled once the Gateway confirms the vault write. */
  fieldValues: LinkSubmissionFieldValueInput[];
}

/** Per-file cap on the DECODED byte size — a compliance document, not an
 *  arbitrary upload target. Rejected with a clean 400 rather than accepted
 *  and silently truncated. */
const MAX_FIELD_FILE_BYTES = 8 * 1024 * 1024;
const MAX_FIELD_TEXT_LENGTH = 10_000;

export function parseSaveFormInput(body: unknown): SaveFormInput {
  const obj = asObject(body);
  return {
    name: requireString(obj, 'name', { min: 2, max: 200 }),
    description: optionalStringOrNull(obj, 'description', { max: 2000 }),
    noticeText: optionalStringOrNull(obj, 'noticeText', { max: 20000 }),
    retentionMonths: optionalPositiveIntOrNull(obj, 'retentionMonths'),
  };
}

/** A whole number of months, > 0, or absent/null. Never guessed/defaulted —
 *  the client explicitly sets a retention period or leaves it unconfigured. */
function optionalPositiveIntOrNull(obj: Record<string, unknown>, field: string): number | null {
  const value = obj[field];
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new BadRequestException(
      `${field} must be a positive whole number of months, or omitted.`,
    );
  }
  return value;
}

export function parseAddRowInput(body: unknown): AddRowInput {
  const obj = asObject(body);
  const active = obj['active'];
  return {
    label: requireString(obj, 'label', { min: 1, max: 200 }),
    noticeText: requireString(obj, 'noticeText', { min: 1, max: 2000 }),
    active: active === undefined ? undefined : Boolean(active),
    inventoryEntryId: optionalUuidOrNull(obj, 'inventoryEntryId'),
    ...parsePurposeSettings(obj),
  };
}

export function parseUpdateRowInput(body: unknown): UpdateRowInput {
  const obj = asObject(body);
  return {
    label: requireString(obj, 'label', { min: 1, max: 200 }),
    noticeText: requireString(obj, 'noticeText', { min: 1, max: 2000 }),
    inventoryEntryId: optionalUuidOrNull(obj, 'inventoryEntryId'),
    ...parsePurposeSettings(obj),
  };
}

/** Vault folder key: lowercase letters, digits and underscore, 2..40 chars,
 *  starting with a letter or digit (same rule as the DB CHECK). */
export const PURPOSE_KEY_PATTERN = /^[a-z0-9][a-z0-9_]{1,39}$/;

/** Derive a purpose key from a label: "Check-in & billing" -> "check_in_billing". */
export function purposeKeyFromLabel(label: string): string {
  const slug = label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40)
    .replace(/_+$/g, '');
  return PURPOSE_KEY_PATTERN.test(slug) ? slug : `purpose_${slug || 'item'}`.slice(0, 40);
}

function parsePurposeSettings(obj: Record<string, unknown>): PurposeSettingsInput {
  const basisRaw = obj['legalBasis'] ?? 'CONSENT';
  if (
    typeof basisRaw !== 'string' ||
    !(PURPOSE_LEGAL_BASES as readonly string[]).includes(basisRaw)
  ) {
    throw new BadRequestException(`legalBasis must be one of: ${PURPOSE_LEGAL_BASES.join(', ')}.`);
  }
  const keyRaw = optionalStringOrNull(obj, 'purposeKey', { max: 40 });
  if (keyRaw !== null && !PURPOSE_KEY_PATTERN.test(keyRaw)) {
    throw new BadRequestException(
      'purposeKey must be 2-40 lowercase letters, digits or underscores (e.g. stay_billing).',
    );
  }
  return {
    legalBasis: basisRaw as PurposeLegalBasis,
    purposeKey: keyRaw,
    statutoryHoldReason: optionalStringOrNull(obj, 'statutoryHoldReason', { max: 500 }),
    retentionMonths: optionalPositiveIntOrNull(obj, 'retentionMonths'),
  };
}

export function parseActiveFlag(body: unknown, field = 'active'): boolean {
  const obj = asObject(body);
  if (typeof obj[field] !== 'boolean') {
    throw new BadRequestException(`${field} must be a boolean.`);
  }
  return obj[field] as boolean;
}

export function parseWidgetSubmission(body: unknown): WidgetSubmissionInput {
  const obj = asObject(body);
  return {
    customerId: requireString(obj, 'customerId', { min: 1, max: 256 }),
    answers: parseAnswers(obj),
    language: parseLanguage(obj),
  };
}

export function parseLinkSubmission(body: unknown): LinkSubmissionInput {
  const obj = asObject(body);
  const channelRaw = obj['captureChannel'] ?? 'WEB_LINK';
  if (
    typeof channelRaw !== 'string' ||
    !(FORM_LINK_CHANNELS as readonly string[]).includes(channelRaw)
  ) {
    throw new BadRequestException(
      `captureChannel must be one of: ${FORM_LINK_CHANNELS.join(', ')}.`,
    );
  }
  if (obj['noticeAcknowledged'] !== true) {
    throw new BadRequestException(
      'The itemised notice must be shown and acknowledged before submitting.',
    );
  }
  return {
    contact: requireString(obj, 'contact', { min: 3, max: 254 }),
    localReference: optionalStringOrNull(obj, 'localReference', { max: 100 }),
    captureChannel: channelRaw as FormLinkChannel,
    language: parseLanguage(obj),
    noticeAcknowledged: true,
    answers: parseAnswers(obj, true),
    fieldValues: parseFieldValues(obj),
  };
}

function parseLanguage(obj: Record<string, unknown>): string {
  const raw = obj['language'] ?? 'en';
  if (typeof raw !== 'string' || !(NOTICE_LANGUAGE_CODES as readonly string[]).includes(raw)) {
    throw new BadRequestException(`language must be one of: ${NOTICE_LANGUAGE_CODES.join(', ')}.`);
  }
  return raw;
}

/**
 * Normalises the data principal's contact (mobile number or email) before it
 * is HMAC'd into the subject_key, so "98765 43210", "+91 9876543210" and
 * "09876543210" are the same person. Throws 400 on anything that is neither.
 */
export function normaliseContact(raw: string): string {
  const value = raw.trim();
  if (value.includes('@')) {
    const email = value.toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) || email.length > 254) {
      throw new BadRequestException('Enter a valid mobile number or email address.');
    }
    return email;
  }
  let digits = value.replace(/\D/g, '');
  if (digits.length === 12 && digits.startsWith('91')) digits = digits.slice(2);
  if (digits.length === 11 && digits.startsWith('0')) digits = digits.slice(1);
  if (!/^[6-9]\d{9}$/.test(digits)) {
    throw new BadRequestException(
      'Enter a valid 10-digit Indian mobile number or an email address.',
    );
  }
  return digits;
}

function parseFieldValues(obj: Record<string, unknown>): LinkSubmissionFieldValueInput[] {
  const raw = obj['fieldValues'];
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new BadRequestException('fieldValues must be an array.');
  const seen = new Set<string>();
  return raw.map((v) => {
    const vo = asObject(v);
    const fieldId = requireUuid(vo, 'fieldId');
    if (seen.has(fieldId))
      throw new BadRequestException(`fieldValues has more than one entry for field ${fieldId}.`);
    seen.add(fieldId);

    const hasText = typeof vo['textValue'] === 'string';
    const hasFile = typeof vo['file'] === 'object' && vo['file'] !== null;
    if (hasText === hasFile) {
      throw new BadRequestException('fieldValues[].must set exactly one of textValue or file.');
    }
    if (hasText) {
      const textValue = vo['textValue'] as string;
      if (textValue.length > MAX_FIELD_TEXT_LENGTH) {
        throw new BadRequestException(
          `fieldValues[].textValue must be at most ${MAX_FIELD_TEXT_LENGTH} characters.`,
        );
      }
      return { fieldId, textValue };
    }
    const fileObj = asObject(vo['file']);
    const filename = requireString(fileObj, 'filename', { min: 1, max: 200 });
    const contentBase64 = requireString(fileObj, 'contentBase64', { min: 1 });
    const decodedLength = base64DecodedLength(contentBase64);
    if (decodedLength === null) {
      throw new BadRequestException('fieldValues[].file.contentBase64 is not valid base64.');
    }
    if (decodedLength > MAX_FIELD_FILE_BYTES) {
      throw new BadRequestException(
        `fieldValues[].file exceeds the ${MAX_FIELD_FILE_BYTES / (1024 * 1024)}MB limit.`,
      );
    }
    return { fieldId, file: { filename, contentBase64 } };
  });
}

/** Byte length WITHOUT decoding the whole payload twice — base64 expands 4
 *  chars per 3 bytes, minus padding. Returns null if the string is not
 *  valid base64 shape at all (rejected before any decode is attempted). */
function base64DecodedLength(base64: string): number | null {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(base64) || base64.length % 4 !== 0) return null;
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
  return (base64.length / 4) * 3 - padding;
}

function parseAnswers(obj: Record<string, unknown>, allowEmpty = false): FormAnswerInput[] {
  const raw = obj['answers'] ?? (allowEmpty ? [] : undefined);
  if (!Array.isArray(raw) || (!allowEmpty && raw.length === 0)) {
    throw new BadRequestException('answers must be a non-empty array.');
  }
  const seen = new Set<string>();
  return raw.map((a) => {
    const ao = asObject(a);
    const consentPurposeId = requireUuid(ao, 'consentPurposeId');
    if (seen.has(consentPurposeId)) {
      throw new BadRequestException(
        `consentPurposeId ${consentPurposeId} answered more than once.`,
      );
    }
    seen.add(consentPurposeId);
    if (typeof ao['granted'] !== 'boolean') {
      throw new BadRequestException('answers[].granted must be a boolean.');
    }
    return { consentPurposeId, granted: ao['granted'] as boolean };
  });
}

// --- Form fields — a simple, Google-Forms-like field list -------------------

export interface SaveCustomerFieldDtoInput {
  label: string;
  fieldType: string;
  required: boolean;
  /** The form purpose this field is collected for (its value is written into
   *  that purpose's vault folder). Required to go live; null while drafting. */
  purposeRowId: string | null;
  /** Optional instructions for the respondent. */
  description: string | null;
  /** `file` fields only; null for every other type. */
  allowedFileKinds: ConsentFormFileKind | null;
  maxFileBytes: number | null;
}

/** Parses a field save: label + type + required + the purpose it belongs to
 *  + optional instructions, plus the upload configuration a
 *  `file` field needs. `fieldType` must be one of CONSENT_FORM_FIELD_TYPES —
 *  enforced here, not just hidden in the UI, so it cannot be bypassed by a
 *  direct API call. The one-per-form rules are enforced by the DB's partial
 *  unique indexes, not here — this function never guesses or defaults which
 *  field that should be.
 *
 *  The upload configuration is accepted ONLY for a `file` field and is
 *  rejected outright on any other type, rather than ignored: a caller that
 *  sends a 100 MB cap for a text field has misunderstood something, and
 *  silently dropping it would hide that. */
export function parseSaveCustomerField(body: unknown): SaveCustomerFieldDtoInput {
  const obj = asObject(body);
  const fieldType = requireString(obj, 'fieldType', { min: 1, max: 64 });
  if (!(CONSENT_FORM_FIELD_TYPES as readonly string[]).includes(fieldType)) {
    throw new BadRequestException(
      `fieldType must be one of: ${CONSENT_FORM_FIELD_TYPES.join(', ')}.`,
    );
  }
  const description = optionalText(obj, 'description', 500);
  const isFileUpload = fieldType === 'file';
  const kindsRaw = obj['allowedFileKinds'];
  const maxRaw = obj['maxFileBytes'];

  if (!isFileUpload) {
    if (kindsRaw !== undefined && kindsRaw !== null) {
      throw new BadRequestException('allowedFileKinds applies only to a file upload field.');
    }
    if (maxRaw !== undefined && maxRaw !== null) {
      throw new BadRequestException('maxFileBytes applies only to a file upload field.');
    }
  }

  let allowedFileKinds: ConsentFormFileKind | null = null;
  let maxFileBytes: number | null = null;
  if (isFileUpload) {
    if (
      typeof kindsRaw !== 'string' ||
      !(CONSENT_FORM_FILE_KINDS as readonly string[]).includes(kindsRaw)
    ) {
      throw new BadRequestException(
        `allowedFileKinds must be one of: ${CONSENT_FORM_FILE_KINDS.join(', ')}.`,
      );
    }
    allowedFileKinds = kindsRaw as ConsentFormFileKind;
    // Absent means "use the default", not "no limit" — an unbounded upload
    // field is never a reachable state.
    maxFileBytes =
      maxRaw === undefined || maxRaw === null
        ? DEFAULT_UPLOAD_MAX_BYTES
        : asInteger(maxRaw, 'maxFileBytes');
    if (maxFileBytes < UPLOAD_MIN_BYTES || maxFileBytes > UPLOAD_MAX_BYTES_CEILING) {
      throw new BadRequestException(
        `maxFileBytes must be between ${UPLOAD_MIN_BYTES} and ${UPLOAD_MAX_BYTES_CEILING} bytes.`,
      );
    }
  }

  return {
    label: requireString(obj, 'label', { min: 1, max: 200 }),
    fieldType,
    required: Boolean(obj['required']),
    purposeRowId: optionalUuidOrNull(obj, 'purposeRowId'),
    description,
    allowedFileKinds,
    maxFileBytes,
  };
}

function optionalText(obj: Record<string, unknown>, key: string, max: number): string | null {
  const raw = obj[key];
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') throw new BadRequestException(`${key} must be a string.`);
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > max)
    throw new BadRequestException(`${key} must be at most ${max} characters.`);
  return trimmed;
}

function asInteger(raw: unknown, key: string): number {
  if (typeof raw !== 'number' || !Number.isInteger(raw)) {
    throw new BadRequestException(`${key} must be an integer number of bytes.`);
  }
  return raw;
}

function asObject(body: unknown): Record<string, unknown> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new BadRequestException('Request body must be a JSON object.');
  }
  return body as Record<string, unknown>;
}

function requireString(
  obj: Record<string, unknown>,
  field: string,
  opts: { min?: number; max?: number } = {},
): string {
  const value = obj[field];
  if (typeof value !== 'string')
    throw new BadRequestException(`${field} is required and must be a string.`);
  const trimmed = value.trim();
  if (opts.min !== undefined && trimmed.length < opts.min)
    throw new BadRequestException(`${field} must be at least ${opts.min} character(s).`);
  if (opts.max !== undefined && trimmed.length > opts.max)
    throw new BadRequestException(`${field} must be at most ${opts.max} character(s).`);
  return trimmed;
}

function optionalStringOrNull(
  obj: Record<string, unknown>,
  field: string,
  opts: { max?: number } = {},
): string | null {
  const value = obj[field];
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') throw new BadRequestException(`${field} must be a string.`);
  const trimmed = value.trim();
  if (opts.max !== undefined && trimmed.length > opts.max)
    throw new BadRequestException(`${field} must be at most ${opts.max} character(s).`);
  return trimmed || null;
}

function optionalUuidOrNull(obj: Record<string, unknown>, field: string): string | null {
  const value = obj[field];
  if (value === undefined || value === null || value === '') return null;
  return requireUuid(obj, field);
}

function requireUuid(obj: Record<string, unknown>, field: string): string {
  const value = obj[field];
  if (
    typeof value !== 'string' ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
  ) {
    throw new BadRequestException(`${field} must be a UUID.`);
  }
  return value;
}
