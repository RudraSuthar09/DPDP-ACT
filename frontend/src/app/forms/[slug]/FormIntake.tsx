'use client';

import { useState } from 'react';
import { formPortalFetch, FormPortalApiError } from '../../../lib/form-portal-api';
import type { ConsentFormFileKind } from '@dpdp/shared';
import { FileUploadField } from './FileUploadField';
interface PublicFormRow {
  consentPurposeId: string;
  label: string;
  noticeText: string;
  legalBasis: 'CONSENT' | 'STATUTORY_OR_SERVICE';
}

interface PublicFormField {
  id: string;
  label: string;
  fieldType: 'text' | 'file' | 'pdf' | 'excel';
  required: boolean;
  /** Client-authored instructions shown under the label, or null. */
  description: string | null;
  /** 'file' fields only — which kinds this question accepts, and the cap. */
  allowedFileKinds: ConsentFormFileKind | null;
  maxFileBytes: number | null;
  /** The purpose this field is collected for. */
  purposeLabel: string | null;
}

/** The standalone itemised notice (DPDP §5, Rules 3 and 9), built by the
 *  backend from the form's own purposes, fields and published contacts. */
export interface ItemisedNotice {
  businessName: string | null;
  purposes: Array<{
    purposeId: string;
    label: string;
    legalBasis: 'CONSENT' | 'STATUTORY_OR_SERVICE';
    description: string;
    dataItems: string[];
    retentionMonths: number | null;
  }>;
  contactItem: string;
  contacts: {
    dpo: { fullName: string; email: string } | null;
    grievanceOfficer: { fullName: string; email: string } | null;
  };
  requestPortalPath: string | null;
  withdrawalText: string;
  boardComplaintText: string;
}

interface SubmitResponse {
  /** The receipt reference shown to the person (e.g. CR-7K3M9QXA). */
  consentRefId: string;
  submissionId: string;
  subjectRef: string;
  answers: Array<{ consentPurposeId: string; granted: boolean }>;
}

interface ServerFieldValue {
  fieldId: string;
  textValue?: string;
  file?: { filename: string; contentBase64: string };
}

/**
 * Builds the `fieldValues` sent with a hosted-link submission. The backend
 * puts them (encrypted) into the vault record for the business's own Gateway,
 * which writes them into the local vault; they are never stored centrally.
 * Files are base64-encoded for JSON transit and decoded back to the original
 * bytes by the Gateway.
 */
async function buildFieldValuesForSubmit(
  fields: PublicFormField[],
  textValues: Record<string, string>,
  files: Record<string, File>,
): Promise<ServerFieldValue[]> {
  const out: ServerFieldValue[] = [];
  for (const field of fields) {
    if (field.fieldType === 'text') {
      const value = textValues[field.id];
      if (value && value.trim()) out.push({ fieldId: field.id, textValue: value });
    } else {
      const file = files[field.id];
      if (file)
        out.push({
          fieldId: field.id,
          file: { filename: file.name || 'value', contentBase64: await fileToBase64(file) },
        });
    }
  }
  return out;
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = reader.result as string;
      // "data:<mime>;base64,<data>" — only the part after the comma is needed.
      resolve(result.slice(result.indexOf(',') + 1));
    };
    reader.onerror = () => reject(reader.error ?? new Error('Could not read the selected file.'));
    reader.readAsDataURL(file);
  });
}

const ACCEPT: Record<'pdf' | 'excel', string> = {
  pdf: 'application/pdf',
  excel:
    '.xlsx,.xls,application/vnd.ms-excel,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};

/**
 * The interactive half of the hosted consent form: the itemised notice
 * first, then the fixed contact input, the form's own fields, and one
 * tick-box per optional (CONSENT) purpose. Submitting records consent and
 * returns the consent reference shown on the receipt.
 */
export function FormIntake({
  slug,
  rows,
  fields,
  notice,
  formNoticeText,
  captureChannel,
}: {
  slug: string;
  rows: PublicFormRow[];
  fields: PublicFormField[];
  notice: ItemisedNotice;
  formNoticeText: string | null;
  captureChannel: 'WEB_LINK' | 'QR_DESK' | 'CA_ONBOARDING';
}) {
  // Step 1 is the standalone itemised notice; no tick-box is shown until the
  // person has read it and chosen to continue.
  const [step, setStep] = useState<'notice' | 'form'>('notice');
  const [contact, setContact] = useState('');
  const [localReference, setLocalReference] = useState('');
  const [consentRefId, setConsentRefId] = useState<string | null>(null);
  const consentRows = rows.filter((r) => r.legalBasis === 'CONSENT');
  const requiredRows = rows.filter((r) => r.legalBasis !== 'CONSENT');
  const [granted, setGranted] = useState<Record<string, boolean>>({});
  const [fieldValues, setFieldValues] = useState<Record<string, string>>({});
  const [fieldFiles, setFieldFiles] = useState<Record<string, File>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  function missingRequiredField(): string | null {
    if (!contact.trim()) return 'Mobile number or email';
    for (const field of fields) {
      if (!field.required) continue;
      if (field.fieldType === 'text' && !fieldValues[field.id]?.trim()) return field.label;
      if (field.fieldType !== 'text' && !fieldFiles[field.id]) return field.label;
    }
    return null;
  }
  const canSubmit = missingRequiredField() === null;

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    const missing = missingRequiredField();
    if (missing) {
      setError(`"${missing}" is required.`);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const submitFieldValues = await buildFieldValuesForSubmit(fields, fieldValues, fieldFiles);

      const response = await formPortalFetch<SubmitResponse>(
        `/forms/${encodeURIComponent(slug)}/submit`,
        {
          method: 'POST',
          body: {
            // Identity: the fixed contact input only (normalised + hashed
            // server-side into the subject_key; never stored by DPDP).
            contact: contact.trim(),
            localReference: localReference.trim() || undefined,
            captureChannel,
            language: 'en',
            noticeAcknowledged: true,
            // Only optional (CONSENT) purposes are answers; unticked = not given.
            answers: consentRows.map((r) => ({
              consentPurposeId: r.consentPurposeId,
              granted: !!granted[r.consentPurposeId],
            })),
            fieldValues: submitFieldValues.length > 0 ? submitFieldValues : undefined,
          },
        },
      );
      setConsentRefId(response.consentRefId);
      setDone(true);
    } catch (err) {
      setError(
        err instanceof FormPortalApiError ? err.message : 'Something went wrong. Please try again.',
      );
    } finally {
      setBusy(false);
    }
  }

  if (done) {
    const receipt = consentRefId && (
      <p>
        Your reference:{' '}
        <strong className="mono" data-testid="consent-ref-id">
          {consentRefId}
        </strong>
        <br />
        <span className="muted" style={{ fontSize: '0.85rem' }}>
          Keep this to withdraw consent or make a request later
          {notice.requestPortalPath ? (
            <>
              {' '}
              at <a href={notice.requestPortalPath}>our request portal</a>
            </>
          ) : null}
          .
        </span>
      </p>
    );
    return (
      <div>
        <h2>Thank you</h2>
        <p className="muted">Your choices have been recorded.</p>
        {receipt}
      </div>
    );
  }

  if (step === 'notice') {
    return (
      <div data-testid="itemised-notice">
        <h2>Before you continue: how we use your information</h2>
        {notice.businessName && (
          <p className="muted" style={{ marginTop: 0 }}>
            {notice.businessName} explains below what it collects, why, and your rights.
          </p>
        )}
        {notice.purposes.map((p) => (
          <div key={p.purposeId} className="panel" style={{ padding: 12, marginBottom: 10 }}>
            <strong>{p.label}</strong>{' '}
            <span className={`badge ${p.legalBasis === 'CONSENT' ? 'info' : 'warning'}`}>
              {p.legalBasis === 'CONSENT'
                ? 'Optional — only with your consent'
                : 'Needed for the service / by law'}
            </span>
            <p style={{ margin: '6px 0' }}>{p.description}</p>
            {p.dataItems.length > 0 && (
              <p className="muted" style={{ margin: 0, fontSize: '0.85rem' }}>
                Information collected: {p.dataItems.join(', ')}
              </p>
            )}
            {p.retentionMonths && (
              <p className="muted" style={{ margin: 0, fontSize: '0.85rem' }}>
                Kept for: {p.retentionMonths} months
              </p>
            )}
          </div>
        ))}
        <p className="muted" style={{ fontSize: '0.85rem' }}>
          Also collected for every purpose: {notice.contactItem}.
        </p>
        <h3>Your rights</h3>
        <p style={{ fontSize: '0.9rem' }}>{notice.withdrawalText}</p>
        <p style={{ fontSize: '0.9rem' }}>
          You can ask for a summary of your data, correction, erasure or to nominate someone
          {notice.requestPortalPath ? (
            <>
              {' '}
              through <a href={notice.requestPortalPath}>our request portal</a>
            </>
          ) : null}
          .
        </p>
        <p style={{ fontSize: '0.9rem' }}>{notice.boardComplaintText}</p>
        <h3>Contact</h3>
        <ul style={{ fontSize: '0.9rem' }}>
          {notice.contacts.dpo && (
            <li>
              Data Protection Officer: {notice.contacts.dpo.fullName} —{' '}
              <a href={`mailto:${notice.contacts.dpo.email}`}>{notice.contacts.dpo.email}</a>
            </li>
          )}
          {notice.contacts.grievanceOfficer && (
            <li>
              Grievance Officer: {notice.contacts.grievanceOfficer.fullName} —{' '}
              <a href={`mailto:${notice.contacts.grievanceOfficer.email}`}>
                {notice.contacts.grievanceOfficer.email}
              </a>
            </li>
          )}
        </ul>
        <button
          className="primary"
          type="button"
          onClick={() => setStep('form')}
          data-testid="notice-continue"
        >
          I have read this — continue
        </button>
      </div>
    );
  }

  return (
    <form onSubmit={onSubmit}>
      {error && <div className="error">{error}</div>}
      {formNoticeText && <p style={{ whiteSpace: 'pre-wrap' }}>{formNoticeText}</p>}

      <div style={{ margin: '0.75em 0' }}>
        <label htmlFor="contact">Mobile number or email *</label>
        <input
          id="contact"
          value={contact}
          onChange={(e) => setContact(e.target.value)}
          required
          autoComplete="tel"
          placeholder="e.g. 98765 43210"
        />
        <span className="muted" style={{ fontSize: '0.8rem' }}>
          Used only to identify you if you later withdraw consent or make a request.
        </span>
      </div>
      <div style={{ margin: '0.75em 0' }}>
        <label htmlFor="local-ref">Booking, folio or client code (optional)</label>
        <input
          id="local-ref"
          value={localReference}
          onChange={(e) => setLocalReference(e.target.value)}
          maxLength={100}
        />
      </div>

      {fields.map((field) =>
        field.fieldType === 'file' ? (
          <FileUploadField
            key={field.id}
            fieldId={field.id}
            label={field.label}
            required={field.required}
            description={field.description}
            kind={field.allowedFileKinds ?? 'image_pdf'}
            maxFileBytes={field.maxFileBytes}
            file={fieldFiles[field.id]}
            onPick={(picked) =>
              setFieldFiles((prev) => {
                const next = { ...prev };
                if (picked) next[field.id] = picked;
                else delete next[field.id];
                return next;
              })
            }
          />
        ) : (
          <div key={field.id} style={{ margin: '0.75em 0' }}>
            <label htmlFor={`field-${field.id}`}>
              {field.label}
              {field.required ? ' *' : ''}
            </label>
            {field.fieldType === 'text' ? (
              <input
                id={`field-${field.id}`}
                value={fieldValues[field.id] ?? ''}
                onChange={(e) =>
                  setFieldValues((prev) => ({ ...prev, [field.id]: e.target.value }))
                }
                required={field.required}
              />
            ) : (
              // The two LEGACY upload types keep the plain input they always
              // had; only 'file' carries the configuration the richer control
              // needs. Nothing migrates a live form behind its owner's back.
              <input
                id={`field-${field.id}`}
                type="file"
                accept={ACCEPT[field.fieldType as 'pdf' | 'excel']}
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  setFieldFiles((prev) => (file ? { ...prev, [field.id]: file } : prev));
                }}
                required={field.required}
              />
            )}
          </div>
        ),
      )}

      {requiredRows.length > 0 && (
        <>
          <h3>Needed for the service</h3>
          {requiredRows.map((r) => (
            <p
              key={r.consentPurposeId}
              style={{ margin: '0.5em 0' }}
              data-testid={`required-purpose-${r.consentPurposeId}`}
            >
              <strong>{r.label}</strong>
              {r.noticeText && <span className="muted"> — {r.noticeText}</span>}
            </p>
          ))}
        </>
      )}

      {consentRows.length > 0 && (
        <>
          <h3>Your choices (optional)</h3>
          {/* Each consent is a separate opt-in, unticked until the person ticks it. */}
          {consentRows.map((r) => (
            <label key={r.consentPurposeId} style={{ display: 'block', margin: '0.75em 0' }}>
              <input
                type="checkbox"
                style={{ width: 'auto', marginRight: 8 }}
                checked={!!granted[r.consentPurposeId]}
                onChange={(e) =>
                  setGranted((prev) => ({ ...prev, [r.consentPurposeId]: e.target.checked }))
                }
                data-testid={`consent-toggle-${r.consentPurposeId}`}
              />
              <strong>{r.label}</strong>
              {r.noticeText && <span className="muted"> — {r.noticeText}</span>}
            </label>
          ))}
        </>
      )}

      <button
        className="primary"
        type="submit"
        disabled={busy || !canSubmit}
        style={{ marginTop: 16 }}
      >
        {busy ? 'Saving…' : 'Save my choices'}
      </button>
    </form>
  );
}
