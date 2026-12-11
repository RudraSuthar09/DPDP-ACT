import { BadRequestException, Injectable } from '@nestjs/common';
import { ConsentRepository } from './consent.repository';
import { ConsentFormsRepository } from './consent-forms.repository';
import { ConsentService } from './consent.service';
import { SubmissionDeliveryService } from '../delivery/submission-delivery.service';
import { deriveDeliveryState } from './consent-delivery-state';
import { normaliseContact } from './consent-forms.dto';
import { CONSENT_REF_PATTERN } from './consent-form-purposes';

export const LOOKUP_KEYS = ['consent_ref', 'subject_key', 'local_reference', 'contact'] as const;
export type LookupKey = (typeof LOOKUP_KEYS)[number];

/** active: consent given and in force. withdrawn / expired: consent ended.
 *  not_given: an optional purpose the person did not tick. held: a record
 *  required for service / by law, kept until its retention date. */
export type PurposeStatus = 'active' | 'withdrawn' | 'expired' | 'not_given' | 'held';

export interface CustomerPurpose {
  purposeId: string;
  purposeName: string | null;
  purposeKey: string | null;
  legalBasis: 'CONSENT' | 'STATUTORY_OR_SERVICE';
  status: PurposeStatus;
  holdReason: string | null;
  /** Statutory records: kept until (latest submission + retention months). */
  retainUntil: string | null;
  lastChangedAt: string | null;
}

export interface CustomerRecords {
  subjectKey: string;
  submissions: Array<{
    id: string;
    consentRefId: string | null;
    formName: string;
    captureChannel: string | null;
    localReference: string | null;
    submittedAt: string;
    vaultState: string;
    /** Where the Gateway keeps the receipt, relative to the vault folder. */
    receiptPath: string | null;
    files: Array<{
      fieldLabel: string;
      filename: string;
      byteSize: number;
      contentType: string | null;
    }>;
  }>;
  purposes: CustomerPurpose[];
  consentHistory: Array<{
    purposeId: string;
    purposeName: string | null;
    status: string;
    occurredAt: string;
    source: string;
  }>;
}

/**
 * The consent side of Customer Detail Lookup: turn a consent reference, subject
 * key, local reference (folio / client code) or contact into subject keys, and
 * gather what the platform holds for each — metadata only. The person's field
 * values and files are in the business's vault, never here.
 */
@Injectable()
export class CustomerRecordsService {
  constructor(
    private readonly consent: ConsentService,
    private readonly consentRepo: ConsentRepository,
    private readonly forms: ConsentFormsRepository,
    private readonly delivery: SubmissionDeliveryService,
  ) {}

  /** Subject keys for a lookup value (at most 5). The raw contact is hashed
   *  and dropped here; it is never stored, logged or returned. */
  async resolve(by: LookupKey, rawValue: string): Promise<string[]> {
    const value = rawValue.trim();
    if (!value || value.length > 254) throw new BadRequestException('Enter a value to look up.');
    switch (by) {
      case 'subject_key':
        if (!/^[0-9a-f]{64}$/i.test(value))
          throw new BadRequestException('A subject key is 64 hexadecimal characters.');
        return [value.toLowerCase()];
      case 'contact':
        return [await this.consent.deriveSubjectRef(normaliseContact(value))];
      case 'consent_ref': {
        const ref = value.toUpperCase();
        if (!CONSENT_REF_PATTERN.test(ref))
          throw new BadRequestException('A consent reference looks like CR-7K3M9QXA.');
        return this.forms.subjectRefsFor('consent_ref', ref);
      }
      case 'local_reference':
        if (value.length > 80)
          throw new BadRequestException('A local reference is at most 80 characters.');
        return this.forms.subjectRefsFor('local_reference', value);
    }
  }

  /** Has this person any form submission (so the vault may hold records)? */
  hasVaultRecords(subjectRef: string): Promise<boolean> {
    return this.forms.hasSubmissionsForSubject(subjectRef);
  }

  async recordsFor(subjectRef: string): Promise<CustomerRecords> {
    // Sequential on purpose: inside a request these share ONE transaction
    // connection, and pg must not run two queries on it at once.
    const submissions = await this.forms.listSubmissionsForSubject(subjectRef);
    const history = await this.consentRepo.history(subjectRef, null, 200);
    const current = await this.consentRepo.currentStatus(subjectRef);
    const deliveries = await this.delivery.latestStatuses(submissions.map((s) => s.id));
    const currentByPurpose = new Map(current.map((e) => [e.purpose_id, e]));

    // One entry per purpose the person was ever asked about.
    const purposes = new Map<string, CustomerPurpose>();
    for (const s of [...submissions].reverse()) {
      for (const a of s.answers) {
        const statutory = a.legal_basis === 'STATUTORY_OR_SERVICE';
        const retainUntil =
          statutory && a.retention_months
            ? addMonths(s.submitted_at, a.retention_months).toISOString().slice(0, 10)
            : null;
        const prev = purposes.get(a.consent_purpose_id);
        purposes.set(a.consent_purpose_id, {
          purposeId: a.consent_purpose_id,
          purposeName: a.consent_purpose_name,
          purposeKey: a.purpose_key,
          legalBasis: a.legal_basis,
          status: statutory ? 'held' : 'not_given',
          holdReason: statutory
            ? (a.statutory_hold_reason ?? 'Required for service / by law.')
            : null,
          retainUntil: maxDate(prev?.retainUntil ?? null, retainUntil),
          lastChangedAt: s.submitted_at.toISOString(),
        });
      }
    }
    // Consent purposes take their status from the consent register.
    for (const [purposeId, e] of currentByPurpose) {
      const p = purposes.get(purposeId);
      const status: PurposeStatus =
        e.status === 'GRANTED' ? 'active' : e.status === 'WITHDRAWN' ? 'withdrawn' : 'expired';
      if (p && p.legalBasis === 'STATUTORY_OR_SERVICE') continue;
      purposes.set(purposeId, {
        purposeId,
        purposeName: e.purpose_name ?? p?.purposeName ?? null,
        purposeKey: p?.purposeKey ?? null,
        legalBasis: 'CONSENT',
        status,
        holdReason: null,
        retainUntil: null,
        lastChangedAt: e.occurred_at.toISOString(),
      });
    }

    return {
      subjectKey: subjectRef,
      submissions: submissions.map((s) => ({
        id: s.id,
        consentRefId: s.consent_ref_id,
        formName: s.form_name,
        captureChannel: s.capture_channel,
        localReference: s.local_reference,
        submittedAt: s.submitted_at.toISOString(),
        vaultState: deriveDeliveryState({
          localSyncedAt: null,
          deliveries: deliveries.get(s.id) ?? [],
          centralConfigured: true,
        }).state,
        receiptPath: s.consent_ref_id
          ? `01_Registers/Consent/Customers/…__${s.consent_ref_id}/Consent_Receipt.pdf`
          : null,
        files: s.files.map((f) => ({
          fieldLabel: f.field_label,
          filename: f.filename,
          byteSize: f.byte_size,
          contentType: f.content_type,
        })),
      })),
      purposes: [...purposes.values()],
      consentHistory: history.map((e) => ({
        purposeId: e.purpose_id,
        purposeName: e.purpose_name,
        status: e.status,
        occurredAt: e.occurred_at.toISOString(),
        source: e.source,
      })),
    };
  }
}

function addMonths(d: Date, months: number): Date {
  const out = new Date(d.getTime());
  out.setMonth(out.getMonth() + months);
  return out;
}

function maxDate(a: string | null, b: string | null): string | null {
  if (!a) return b;
  if (!b) return a;
  return a > b ? a : b;
}
