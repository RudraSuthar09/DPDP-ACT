import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { VaultSubmissionRecord, VaultTask } from '@dpdp/shared';
import { writeVaultSubmission } from './vault-store';
import { applyVaultTask } from './vault-tasks';
import { exportSubject, registerRows } from './vault-export';

const PNG = Buffer.from('89504E470D0A1A0A0000000D4948445200000001000000010806000000', 'hex');
const N1 = '11111111-1111-4111-8111-111111111111';
const N2 = '22222222-2222-4222-8222-222222222222';
const P_STAY = '33333333-3333-4333-8333-333333333333';
const P_MKT = '44444444-4444-4444-8444-444444444444';
const ASHA = 'a'.repeat(64);
const RAVI = 'b'.repeat(64);

function record(ref: string, subjectKey = ASHA): VaultSubmissionRecord {
  return {
    format: 'dpdp-vault-submission',
    version: 1,
    consentRefId: ref,
    subjectKey,
    contact: '9876543210',
    localReference: 'FOLIO-1042',
    captureChannel: 'QR_DESK',
    language: 'en',
    submittedAt: '2026-12-01T10:00:00.000Z',
    form: { id: 'form-1', name: 'Guest Check-In & Offers' },
    businessName: 'Sea View Hotel',
    contacts: { dpo: null, grievanceOfficer: null },
    purposes: [
      {
        purposeId: P_STAY,
        purposeKey: 'stay_billing',
        label: 'Stay & billing record',
        legalBasis: 'STATUTORY_OR_SERVICE',
        granted: null,
        consentEventId: null,
        noticeVersionId: N1,
        noticeText: 'Guest register.',
        retentionMonths: 72,
        statutoryHoldReason: 'Guest register required by law.',
        fields: [
          { fieldId: 'f-name', label: 'Full name', textValue: 'Asha Verma' },
          {
            fieldId: 'f-id',
            label: 'ID proof',
            file: {
              filename: 'id.png',
              contentBase64: PNG.toString('base64'),
              contentType: 'image/png',
            },
          },
        ],
      },
      {
        purposeId: P_MKT,
        purposeKey: 'marketing_optin',
        label: 'Offers & updates',
        legalBasis: 'CONSENT',
        granted: true,
        consentEventId: 'event-1',
        noticeVersionId: N2,
        noticeText: 'Send offers.',
        retentionMonths: null,
        statutoryHoldReason: null,
        fields: [
          { fieldId: 'f-pref', label: 'Preferred channel', textValue: 'WhatsApp' },
          {
            fieldId: 'f-photo',
            label: 'Photo',
            file: {
              filename: 'me.png',
              contentBase64: PNG.toString('base64'),
              contentType: 'image/png',
            },
          },
        ],
      },
    ],
  };
}

const task = (over: Partial<VaultTask>): VaultTask => ({
  id: '55555555-5555-4555-8555-555555555555',
  kind: 'ERASURE',
  subjectKey: ASHA,
  purposeId: null,
  consentEventId: null,
  requestReference: 'DPR-AB12',
  requestedAt: '2026-12-02T09:00:00.000Z',
  ...over,
});

const read = (root: string, ...p: string[]) =>
  JSON.parse(readFileSync(path.join(root, ...p), 'utf8'));
const logLines = (root: string) =>
  readFileSync(path.join(root, '01_consent_records', 'consent_events.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));

describe('vault withdrawal & erasure tasks', () => {
  let root: string;
  beforeEach(async () => {
    root = path.join(mkdtempSync(path.join(tmpdir(), 'dpdp-vault-task-')), 'DPDP_Vault');
    await writeVaultSubmission(root, record('CR-AAAA2345'));
    await writeVaultSubmission(root, record('CR-BBBB2345', RAVI));
  });
  afterEach(() => rmSync(path.dirname(root), { recursive: true, force: true }));

  it('WITHDRAWAL erases only that CONSENT purpose and logs WITHDRAWN; the statutory record is untouched', async () => {
    const out = await applyVaultTask(
      root,
      task({ kind: 'WITHDRAWAL', purposeId: P_MKT, consentEventId: 'event-9' }),
    );
    expect(out).toMatchObject({
      status: 'COMPLETED',
      holdReason: null,
      retainUntil: null,
      recordsMatched: 1,
      purposesErased: 1,
      purposesHeld: 0,
      filesRemoved: 1,
    });

    const mkt = read(root, '03_purpose_records', 'marketing_optin', 'CR-AAAA2345', 'record.json');
    expect(mkt.status).toBe('ERASED');
    expect(mkt.values).toEqual([]);
    expect(mkt.files[0].erasedAt).toBeTruthy();
    expect(mkt.files[0].sha256).toMatch(/^[0-9a-f]{64}$/); // the tombstone keeps the hash
    expect(
      readdirSync(path.join(root, '03_purpose_records', 'marketing_optin', 'CR-AAAA2345')),
    ).toEqual(['record.json']);

    expect(
      read(root, '03_purpose_records', 'stay_billing', 'CR-AAAA2345', 'record.json').status,
    ).toBe('ACTIVE');
    // Another person's records are never touched.
    expect(
      read(root, '03_purpose_records', 'marketing_optin', 'CR-BBBB2345', 'record.json').status,
    ).toBe('ACTIVE');

    const withdrawn = logLines(root).filter((l) => l.status === 'WITHDRAWN');
    expect(withdrawn).toEqual([
      expect.objectContaining({
        type: 'CONSENT_EVENT',
        eventId: 'event-9',
        consentRefId: 'CR-AAAA2345',
        purposeKey: 'marketing_optin',
      }),
    ]);
  });

  it('ERASURE erases CONSENT records, HOLDS statutory ones with reason and date, and logs ERASURE_REQUESTED', async () => {
    const out = await applyVaultTask(root, task({}));
    expect(out).toMatchObject({
      status: 'HELD_BY_STATUTORY_LAW',
      holdReason: 'Guest register required by law.',
      retainUntil: '2032-12-01',
      recordsMatched: 2,
      purposesErased: 1,
      purposesHeld: 1,
      filesRemoved: 1,
    });
    const stay = read(root, '03_purpose_records', 'stay_billing', 'CR-AAAA2345', 'record.json');
    expect(stay.status).toBe('HELD');
    expect(stay.values).toHaveLength(1); // kept — required by law
    expect(
      existsSync(
        path.join(
          root,
          '03_purpose_records',
          'stay_billing',
          'CR-AAAA2345',
          stay.files[0].storedFilename,
        ),
      ),
    ).toBe(true);
    expect(stay.history.at(-1)).toMatchObject({ status: 'HELD' });

    const erasure = logLines(root).filter((l) => l.type === 'ERASURE_REQUESTED');
    expect(erasure).toEqual([
      expect.objectContaining({
        subjectKey: ASHA,
        requestReference: 'DPR-AB12',
        outcome: 'HELD_BY_STATUTORY_LAW',
        purposesHeld: 1,
      }),
    ]);
    // Central statuses never appear as ERASURE_* in consent lines.
    expect(
      logLines(root)
        .filter((l) => l.type === 'CONSENT_EVENT')
        .map((l) => l.status),
    ).toEqual(['GRANTED', 'GRANTED']);
    expect(
      existsSync(
        path.join(
          root,
          '04_requests_and_breaches',
          'tasks',
          '55555555-5555-4555-8555-555555555555.json',
        ),
      ),
    ).toBe(true);
  });

  it('is idempotent: a retried task reports the same outcome and writes nothing new', async () => {
    const first = await applyVaultTask(root, task({}));
    const before = readFileSync(
      path.join(root, '01_consent_records', 'consent_events.jsonl'),
      'utf8',
    );
    const again = await applyVaultTask(root, task({}));
    expect(again).toEqual({ ...first, alreadyDone: true });
    expect(
      readFileSync(path.join(root, '01_consent_records', 'consent_events.jsonl'), 'utf8'),
    ).toBe(before);
  });

  it('a person with nothing in the vault completes with zero matches', async () => {
    const out = await applyVaultTask(root, task({ subjectKey: 'c'.repeat(64) }));
    expect(out).toMatchObject({
      status: 'COMPLETED',
      recordsMatched: 0,
      purposesErased: 0,
      purposesHeld: 0,
    });
  });

  it('refuses a malformed task with a fixed code', async () => {
    await expect(applyVaultTask(root, task({ subjectKey: '../x' }))).rejects.toThrow(
      'VAULT_TASK_INVALID',
    );
    await expect(
      applyVaultTask(root, task({ kind: 'WITHDRAWAL', purposeId: null })),
    ).rejects.toThrow('VAULT_TASK_INVALID');
  });

  it('exports still work after an erasure and never include an erased file', async () => {
    await applyVaultTask(root, task({}));
    const rows = await registerRows(root);
    const mkt = rows.find(
      (r) => r.consentRefId === 'CR-AAAA2345' && r.purposeKey === 'marketing_optin',
    )!;
    expect(mkt.status).toBe('ERASED');
    expect(mkt.files).toBe(0);
    const pkg = await exportSubject(root, { consentRefId: 'CR-AAAA2345' });
    expect(pkg.files).toBe(1); // the held statutory ID proof only
  });
});
