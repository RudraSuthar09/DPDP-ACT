import { ConsentFormsService } from './consent-forms.service';

/**
 * ConsentFormsService.submit() → the vault record staged for the business's
 * Gateway. The consent is recorded first and never depends on staging; the
 * record groups each field under its purpose; fields of an unticked CONSENT
 * purpose still travel (the Gateway discards them — one rule, one place), and
 * the audit entry carries no field value. Collaborators are stubs.
 */

const FORM = 'form-1';
const FIELD_EMAIL = 'field-email';
const FIELD_PROOF = 'field-proof';
const FIELD_LOOSE = 'field-loose';

function build(opts: { stageSucceeds?: boolean } = {}) {
  const calls = {
    recordConsent: jest.fn(async () => ({ receipt: { eventId: 'event-1' } })),
    stageVaultRecord: jest.fn(async () => opts.stageSucceeds ?? true),
    annotate: jest.fn(),
  };
  const repo = {
    getForm: async () => ({ id: FORM, name: 'KYC', is_active: true, retention_months: null }),
    listRows: async () => [
      {
        id: 'row-1',
        consent_purpose_id: 'p1',
        notice_version_id: 'n1',
        notice_text: 'Offers notice',
        label: 'Offers',
        legal_basis: 'CONSENT',
        purpose_key: 'offers',
        retention_months: null,
        statutory_hold_reason: null,
      },
      {
        id: 'row-2',
        consent_purpose_id: 'p2',
        notice_version_id: 'n2',
        notice_text: 'KYC notice',
        label: 'KYC record',
        legal_basis: 'STATUTORY_OR_SERVICE',
        purpose_key: 'kyc',
        retention_months: 96,
        statutory_hold_reason: 'Income-tax records',
      },
    ],
    consentRefExists: async () => false,
    listCustomerFields: async () => [
      { id: FIELD_EMAIL, label: 'Email', purpose_row_id: 'row-1' },
      { id: FIELD_PROOF, label: 'ID proof', purpose_row_id: 'row-2' },
      { id: FIELD_LOOSE, label: 'Notes', purpose_row_id: null },
    ],
    createSubmission: async () => ({ id: 'sub-1' }),
    organisationForNotice: async () => ({ name: 'Hill Inn' }),
    formLastEditedAt: async () => new Date('2026-11-30T08:00:00.000Z'),
  };
  const svc = new ConsentFormsService(
    repo as never,
    { recordConsent: calls.recordConsent } as never,
    {} as never,
    { hash: async () => 'subject-ref' } as never,
    {} as never,
    {} as never,
    { stageVaultRecord: calls.stageVaultRecord } as never,
    { getOrThrow: () => ({ tenantId: 't', userId: 'u' }) } as never,
    { annotate: calls.annotate } as never,
    {
      resolveEscalationLadder: async () =>
        new Map([['grievance_officer', { fullName: 'Meera', email: 'go@hill.example' }]]),
    } as never,
  );
  return { svc, calls };
}

const submit = (svc: ConsentFormsService) =>
  svc.submitLink(FORM, {
    contact: 'Asha@Example.com',
    localReference: 'FOLIO-7',
    captureChannel: 'QR_DESK',
    language: 'en',
    noticeAcknowledged: true,
    answers: [{ consentPurposeId: 'p1', granted: true }],
    fieldValues: [
      { fieldId: FIELD_EMAIL, textValue: 'asha@example.com' },
      { fieldId: FIELD_PROOF, file: { filename: 'scan.pdf', contentBase64: 'JVBERg==' } },
      { fieldId: FIELD_LOOSE, textValue: 'late arrival' },
      { fieldId: 'not-on-this-form', textValue: 'dropped' },
    ],
  } as never);

describe('submit() stages one vault record for the Gateway', () => {
  it('records consent with the system reference, then stages a record grouped by purpose', async () => {
    const { svc, calls } = build();
    const r = await submit(svc);
    expect(r.answers).toEqual([
      { consentPurposeId: 'p1', granted: true, legalBasis: 'CONSENT' },
      { consentPurposeId: 'p2', granted: false, legalBasis: 'STATUTORY_OR_SERVICE' },
    ]);
    const recorded = (calls.recordConsent.mock.calls[0] as unknown[])[0] as Record<string, unknown>;
    expect(recorded).toMatchObject({
      customerId: 'asha@example.com',
      captureChannel: 'QR_DESK',
      language: 'en',
    });
    expect(r.consentRefId).toBe(recorded.consentRefId);

    expect(calls.stageVaultRecord).toHaveBeenCalledTimes(1);
    const [submissionId, formId, record] = calls.stageVaultRecord.mock.calls[0] as unknown as [
      string,
      string,
      Record<string, any>,
    ];
    expect(submissionId).toBe('sub-1');
    expect(formId).toBe(FORM);
    expect(record).toMatchObject({
      format: 'dpdp-vault-submission',
      version: 1,
      consentRefId: r.consentRefId,
      subjectKey: 'subject-ref',
      contact: 'asha@example.com',
      localReference: 'FOLIO-7',
      businessName: 'Hill Inn',
      // When the form was last edited — not the privacy-notice version (per purpose).
      form: { id: FORM, lastEditedAt: '2026-11-30T08:00:00.000Z' },
      contacts: { grievanceOfficer: { fullName: 'Meera', email: 'go@hill.example' }, dpo: null },
    });
    const byKey = Object.fromEntries(
      (record.purposes as Array<Record<string, any>>).map((p) => [p.purposeKey, p]),
    );
    expect(Object.keys(byKey)).toEqual(['offers', 'kyc', 'general']);
    expect(byKey.offers).toMatchObject({
      legalBasis: 'CONSENT',
      granted: true,
      fields: [{ fieldId: FIELD_EMAIL, textValue: 'asha@example.com' }],
    });
    expect(byKey.kyc).toMatchObject({
      legalBasis: 'STATUTORY_OR_SERVICE',
      granted: null,
      retentionMonths: 96,
      statutoryHoldReason: 'Income-tax records',
      noticeVersionId: 'n2',
    });
    expect(byKey.kyc.fields[0]).toMatchObject({
      fieldId: FIELD_PROOF,
      file: { filename: 'scan.pdf', contentBase64: 'JVBERg==' },
    });
    expect(byKey.general.fields).toEqual([
      { fieldId: FIELD_LOOSE, label: 'Notes', textValue: 'late arrival' },
    ]);
    // A value for a field not on this form never travels.
    expect(JSON.stringify(record)).not.toContain('dropped');
  });

  it('a staging failure never fails the submission: consent is still recorded', async () => {
    const { svc, calls } = build({ stageSucceeds: false });
    const r = await submit(svc);
    expect(r.submissionId).toBe('sub-1');
    expect(calls.recordConsent).toHaveBeenCalledTimes(1);
    const annotation = calls.annotate.mock.calls[0]![0] as { afterState: Record<string, unknown> };
    expect(annotation.afterState.vaultQueued).toBe(false);
  });

  it('the audit entry carries the reference and queue flag, never a value', async () => {
    const { svc, calls } = build();
    await submit(svc);
    const annotation = calls.annotate.mock.calls[0]![0] as { afterState: Record<string, unknown> };
    expect(annotation.afterState.vaultQueued).toBe(true);
    expect(annotation.afterState.consentRefId).toMatch(/^CR-/);
    expect(JSON.stringify(annotation)).not.toContain('asha@example.com');
    expect(JSON.stringify(annotation)).not.toContain('JVBERg==');
  });
});
