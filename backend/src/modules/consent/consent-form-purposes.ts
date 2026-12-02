import { randomBytes } from 'node:crypto';
import type { ConsentFormFileKind, PurposeLegalBasis } from '@dpdp/shared';

/**
 * Pure helpers for purpose-based consent forms (migration 1737005800000):
 * the system consent reference, the go-live readiness check, and the Hotel /
 * CA starter presets. No database, no Nest — unit-tested directly.
 */

// --- consent_ref_id ------------------------------------------------------------

/** Unambiguous characters only (no 0/O, 1/I/L, U) — the reference is read
 *  aloud at a hotel desk and typed by a CA's staff. */
const REF_ALPHABET = '23456789ABCDEFGHJKMNPQRSTVWXYZ';

/** A new system reference, e.g. "CR-7K3M9QXA". Non-personal: random, never
 *  derived from anything the data principal entered. */
export function newConsentRefId(): string {
  const bytes = randomBytes(8);
  let out = '';
  for (const b of bytes) out += REF_ALPHABET[b % REF_ALPHABET.length];
  return `CR-${out}`;
}

export const CONSENT_REF_PATTERN = /^CR-[23456789ABCDEFGHJKMNPQRSTVWXYZ]{8}$/;

// --- go-live readiness ---------------------------------------------------------

export interface ReadinessPurpose {
  id: string;
  label: string;
  noticeText: string;
  legalBasis: PurposeLegalBasis;
  purposeKey: string | null;
  statutoryHoldReason: string | null;
  retentionMonths: number | null;
}

export interface ReadinessField {
  label: string;
  purposeRowId: string | null;
}

export interface ReadinessContacts {
  dpo: { fullName: string; email: string } | null;
  grievanceOfficer: { fullName: string; email: string } | null;
}

/**
 * Every reason a form may not go live yet, in plain language for the owner
 * (DPDP §5 notice and Rule 9 published contact). Empty = ready.
 */
export function goLiveProblems(
  purposes: ReadinessPurpose[],
  fields: ReadinessField[],
  contacts: ReadinessContacts,
): string[] {
  const problems: string[] = [];
  if (purposes.length === 0) problems.push('Add at least one purpose.');
  const ids = new Set(purposes.map((p) => p.id));
  const keys = new Map<string, string>();
  for (const p of purposes) {
    if (!p.noticeText.trim()) problems.push(`Purpose "${p.label}" has no notice text.`);
    if (!p.purposeKey) problems.push(`Purpose "${p.label}" has no vault folder name.`);
    else if (keys.has(p.purposeKey))
      problems.push(
        `Purposes "${keys.get(p.purposeKey)}" and "${p.label}" use the same vault folder.`,
      );
    else keys.set(p.purposeKey, p.label);
    if (p.legalBasis === 'STATUTORY_OR_SERVICE') {
      if (!p.statutoryHoldReason?.trim())
        problems.push(
          `Statutory purpose "${p.label}" needs the legal reason its records are kept.`,
        );
      if (!p.retentionMonths)
        problems.push(`Statutory purpose "${p.label}" needs a retention period.`);
    }
  }
  for (const f of fields) {
    if (!f.purposeRowId || !ids.has(f.purposeRowId))
      problems.push(`Field "${f.label}" is not assigned to an active purpose.`);
  }
  if (!contacts.dpo && !contacts.grievanceOfficer) {
    problems.push('Publish a contact: designate a DPO or Grievance Officer in Team settings.');
  }
  return problems;
}

// --- starter presets -------------------------------------------------------------

export interface PresetPurpose {
  label: string;
  noticeText: string;
  legalBasis: PurposeLegalBasis;
  purposeKey: string;
  statutoryHoldReason: string | null;
  retentionMonths: number | null;
}

export interface PresetField {
  label: string;
  fieldType: 'text' | 'file';
  required: boolean;
  purposeKey: string;
  description: string | null;
  allowedFileKinds: ConsentFormFileKind | null;
}

export interface FormPreset {
  key: string;
  title: string;
  name: string;
  description: string;
  purposes: PresetPurpose[];
  fields: PresetField[];
}

/**
 * Starting points only: the owner reviews every sentence, retention period and
 * legal reason before going live. Retention periods are common working figures,
 * not legal advice — the builder says so.
 */
export const FORM_PRESETS: readonly FormPreset[] = [
  {
    key: 'hotel_guest_checkin',
    title: 'Hotel — Guest check-in & offers',
    name: 'Guest Check-In & Offers',
    description: 'Guest registration at check-in, with an optional opt-in for offers.',
    purposes: [
      {
        label: 'Check-in, stay & billing record',
        noticeText:
          'We collect your name, address, phone, ID proof and stay dates to check you in, bill your stay and keep the guest register the hotel must maintain by law (including Form C for foreign nationals).',
        legalBasis: 'STATUTORY_OR_SERVICE',
        purposeKey: 'stay_billing',
        statutoryHoldReason:
          'Guest register / Form C and GST billing records the hotel is required by law to keep.',
        retentionMonths: 72,
      },
      {
        label: 'Offers & updates',
        noticeText:
          'Send you offers, discounts and news about our hotel by SMS, WhatsApp or email. Optional — you can withdraw at any time.',
        legalBasis: 'CONSENT',
        purposeKey: 'marketing_optin',
        statutoryHoldReason: null,
        retentionMonths: null,
      },
    ],
    fields: [
      {
        label: 'Full name',
        fieldType: 'text',
        required: true,
        purposeKey: 'stay_billing',
        description: null,
        allowedFileKinds: null,
      },
      {
        label: 'Address',
        fieldType: 'text',
        required: true,
        purposeKey: 'stay_billing',
        description: null,
        allowedFileKinds: null,
      },
      {
        label: 'Check-in date',
        fieldType: 'text',
        required: true,
        purposeKey: 'stay_billing',
        description: 'DD-MM-YYYY',
        allowedFileKinds: null,
      },
      {
        label: 'ID proof (photo or PDF)',
        fieldType: 'file',
        required: true,
        purposeKey: 'stay_billing',
        description: 'Aadhaar (masked), passport, voter ID or driving licence.',
        allowedFileKinds: 'image_pdf',
      },
    ],
  },
  {
    key: 'ca_client_onboarding',
    title: 'CA — Client onboarding',
    name: 'Client Onboarding',
    description: 'Onboarding a client for ITR, GST and audit work, with optional updates.',
    purposes: [
      {
        label: 'ITR, GST & audit services',
        noticeText:
          'We collect your name, PAN, Aadhaar, bank and income documents to file your returns and carry out our engagement, and keep the records the Income Tax Act, GST law and professional rules require.',
        legalBasis: 'STATUTORY_OR_SERVICE',
        purposeKey: 'ca_tax_filing',
        statutoryHoldReason:
          'Income Tax Act / GST record-keeping and ICAI engagement working-paper requirements.',
        retentionMonths: 96,
      },
      {
        label: 'Newsletter & compliance reminders',
        noticeText:
          'Send you a monthly newsletter and due-date reminders by email or WhatsApp. Optional — you can withdraw at any time.',
        legalBasis: 'CONSENT',
        purposeKey: 'client_updates',
        statutoryHoldReason: null,
        retentionMonths: null,
      },
    ],
    fields: [
      {
        label: 'Full name',
        fieldType: 'text',
        required: true,
        purposeKey: 'ca_tax_filing',
        description: null,
        allowedFileKinds: null,
      },
      {
        label: 'PAN',
        fieldType: 'text',
        required: true,
        purposeKey: 'ca_tax_filing',
        description: null,
        allowedFileKinds: null,
      },
      {
        label: 'Documents (PDF)',
        fieldType: 'file',
        required: false,
        purposeKey: 'ca_tax_filing',
        description: 'Form 16, bank statements, previous returns.',
        allowedFileKinds: 'pdf',
      },
    ],
  },
];

export function findPreset(key: string): FormPreset | undefined {
  return FORM_PRESETS.find((p) => p.key === key);
}
