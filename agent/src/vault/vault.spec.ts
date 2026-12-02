import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as XLSX from 'xlsx';
import type { VaultSubmissionRecord } from '@dpdp/shared';
import {
  ensureVaultLayout,
  listReceipts,
  readEventLines,
  readPurposeRecord,
  safeName,
  vaultPath,
  writeVaultSubmission,
} from './vault-store';
import { exportRegister, exportSubject, rowsToCsv, registerRows } from './vault-export';

const PNG = Buffer.from('89504E470D0A1A0A0000000D4948445200000001000000010806000000', 'hex');
const N1 = '11111111-1111-4111-8111-111111111111';
const N2 = '22222222-2222-4222-8222-222222222222';

function hotelRecord(
  ref: string,
  opts: { marketing: boolean; contact?: string } = { marketing: true },
): VaultSubmissionRecord {
  return {
    format: 'dpdp-vault-submission',
    version: 1,
    consentRefId: ref,
    subjectKey: 'a'.repeat(64),
    contact: opts.contact ?? '9876543210',
    localReference: 'FOLIO-1042',
    captureChannel: 'QR_DESK',
    language: 'en',
    submittedAt: '2026-12-01T10:00:00.000Z',
    form: { id: 'form-1', name: 'Guest Check-In & Offers' },
    businessName: 'Sea View Hotel',
    contacts: {
      dpo: { fullName: 'Priya Rao', email: 'dpo@seaview.example' },
      grievanceOfficer: null,
    },
    purposes: [
      {
        purposeId: 'p-stay',
        purposeKey: 'stay_billing',
        label: 'Check-in, stay & billing record',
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
              filename: 'aadhaar front.png',
              contentBase64: PNG.toString('base64'),
              contentType: 'image/png',
            },
          },
        ],
      },
      {
        purposeId: 'p-mkt',
        purposeKey: 'marketing_optin',
        label: 'Offers & updates',
        legalBasis: 'CONSENT',
        granted: opts.marketing,
        consentEventId: opts.marketing ? 'event-1' : null,
        noticeVersionId: N2,
        noticeText: 'Send offers.',
        retentionMonths: null,
        statutoryHoldReason: null,
        fields: [{ fieldId: 'f-pref', label: 'Preferred channel', textValue: 'WhatsApp' }],
      },
    ],
  };
}

let root: string;
beforeEach(() => {
  root = path.join(mkdtempSync(path.join(tmpdir(), 'vault-')), 'DPDP_Vault');
});
afterEach(() => {
  rmSync(path.dirname(root), { recursive: true, force: true });
});

describe('vault layout', () => {
  it('creates the five fixed folders (idempotently)', async () => {
    await ensureVaultLayout(root);
    await ensureVaultLayout(root);
    expect(readdirSync(root).sort()).toEqual([
      '01_consent_records',
      '02_notices',
      '03_purpose_records',
      '04_requests_and_breaches',
      '05_exports',
    ]);
  });

  it('refuses any path that escapes the vault and sanitises file names', () => {
    expect(() => vaultPath(root, '..', 'elsewhere')).toThrow('VAULT_PATH_NOT_ALLOWED');
    expect(safeName('..\\..\\evil:name?.pdf')).not.toMatch(/[\\/:?]/);
    expect(safeName('...')).toBe('file');
  });
});

describe('writeVaultSubmission', () => {
  it('writes notices, purpose records with SHA-256 file metadata, an event line and a receipt', async () => {
    const r = await writeVaultSubmission(
      root,
      hotelRecord('CR-7K3M9QXA'),
      new Date('2026-12-01T10:00:05Z'),
    );
    expect(r).toMatchObject({ alreadyWritten: false, eventsAppended: 1, discardedFields: 0 });
    expect(r.purposeFolders.sort()).toEqual([
      '03_purpose_records/marketing_optin/Asha_Verma__CR-7K3M9QXA',
      '03_purpose_records/stay_billing/Asha_Verma__CR-7K3M9QXA',
    ]);

    // notice snapshots, write-once
    const notice = JSON.parse(readFileSync(path.join(root, '02_notices', `${N1}.json`), 'utf8'));
    expect(notice).toMatchObject({
      purposeKey: 'stay_billing',
      text: 'Guest register.',
      language: 'en',
      publishedContacts: { dpo: { email: 'dpo@seaview.example' } },
    });

    // statutory record: held, retention 72 months, file with sha256
    const stay = await readPurposeRecord(
      root,
      {
        purposeKey: 'stay_billing',
        recordFolder: '03_purpose_records/stay_billing/Asha_Verma__CR-7K3M9QXA',
      },
      'CR-7K3M9QXA',
    );
    expect(stay).toMatchObject({
      legalBasis: 'STATUTORY_OR_SERVICE',
      statutoryHold: true,
      retentionUntil: '2032-12-01T10:00:00.000Z',
    });
    expect(stay!.values).toEqual([{ fieldId: 'f-name', label: 'Full name', value: 'Asha Verma' }]);
    const f = stay!.files[0]!;
    expect(f).toMatchObject({
      consentRefId: 'CR-7K3M9QXA',
      purposeId: 'p-stay',
      legalBasis: 'STATUTORY_OR_SERVICE',
      statutoryHold: true,
      bytes: PNG.length,
      originalFilename: 'aadhaar front.png',
    });
    const stored = readFileSync(
      path.join(
        root,
        '03_purpose_records',
        'stay_billing',
        'Asha_Verma__CR-7K3M9QXA',
        f.storedFilename,
      ),
    );
    expect(f.sha256).toBe(createHash('sha256').update(stored).digest('hex'));

    // consent event line + receipt
    const events = await readEventLines(root);
    expect(events).toEqual([
      expect.objectContaining({
        status: 'GRANTED',
        purposeKey: 'marketing_optin',
        consentRefId: 'CR-7K3M9QXA',
        captureChannel: 'QR_DESK',
        noticeVersionId: N2,
      }),
    ]);
    const [receipt] = await listReceipts(root);
    expect(receipt).toMatchObject({
      consentRefId: 'CR-7K3M9QXA',
      contact: '9876543210',
      localReference: 'FOLIO-1042',
    });
    expect(receipt!.purposes.map((p) => p.outcome).sort()).toEqual(['GRANTED', 'STATUTORY']);
  });

  it('is idempotent: a retried delivery changes nothing and appends no duplicate event', async () => {
    await writeVaultSubmission(root, hotelRecord('CR-7K3M9QXA'));
    const again = await writeVaultSubmission(root, hotelRecord('CR-7K3M9QXA'));
    expect(again.alreadyWritten).toBe(true);
    expect(await readEventLines(root)).toHaveLength(1);
  });

  it('discards the fields of an optional purpose the person did not tick (no folder, no event)', async () => {
    const r = await writeVaultSubmission(root, hotelRecord('CR-22222222', { marketing: false }));
    expect(r.discardedFields).toBe(1);
    expect(r.eventsAppended).toBe(0);
    expect(
      existsSync(
        path.join(root, '03_purpose_records', 'marketing_optin', 'Asha_Verma__CR-22222222'),
      ),
    ).toBe(false);
    const [receipt] = await listReceipts(root);
    expect(receipt!.purposes.find((p) => p.purposeKey === 'marketing_optin')!.outcome).toBe(
      'NOT_GRANTED',
    );
  });

  it('the consent log is append-only across submissions', async () => {
    await writeVaultSubmission(root, hotelRecord('CR-33333333'));
    const first = readFileSync(
      path.join(root, '01_consent_records', 'consent_events.jsonl'),
      'utf8',
    );
    await writeVaultSubmission(root, hotelRecord('CR-44444444'));
    const second = readFileSync(
      path.join(root, '01_consent_records', 'consent_events.jsonl'),
      'utf8',
    );
    expect(second.startsWith(first)).toBe(true);
    expect(second.trim().split('\n')).toHaveLength(2);
  });

  it('rejects a malformed record before writing anything', async () => {
    const bad = { ...hotelRecord('CR-55555555'), consentRefId: '../../x' };
    await expect(writeVaultSubmission(root, bad)).rejects.toThrow('VAULT_RECORD_REF');
    const badKey = hotelRecord('CR-55555555');
    badKey.purposes[0]!.purposeKey = '../escape';
    await expect(writeVaultSubmission(root, badKey)).rejects.toThrow('VAULT_RECORD_PURPOSE_KEY');
    expect(existsSync(root)).toBe(false);
  });
});

describe('exports (05_exports)', () => {
  beforeEach(async () => {
    await writeVaultSubmission(root, hotelRecord('CR-7K3M9QXA'));
    await writeVaultSubmission(
      root,
      hotelRecord('CR-8888888A', { marketing: false, contact: 'other@example.com' }),
    );
  });

  it('register rows: one per submission x purpose, with status and retention', async () => {
    const rows = await registerRows(root);
    expect(rows).toHaveLength(4);
    expect(
      rows.find((r) => r.consentRefId === 'CR-8888888A' && r.purposeKey === 'marketing_optin')!
        .status,
    ).toBe('Consent not given');
    expect(
      rows.find((r) => r.consentRefId === 'CR-7K3M9QXA' && r.purposeKey === 'stay_billing')!
        .retentionUntil,
    ).toBe('2032-12-01T10:00:00.000Z');
  });

  it.each(['xlsx', 'csv', 'pdf'] as const)(
    'writes the consent register as %s into 05_exports',
    async (format) => {
      const file = await exportRegister(root, format, new Date(2026, 11, 1, 9, 30, 0));
      expect(path.dirname(file)).toBe(path.join(root, '05_exports'));
      expect(path.basename(file)).toBe(`consent_register_20261201-093000.${format}`);
      const bytes = readFileSync(file);
      if (format === 'pdf') expect(bytes.subarray(0, 5).toString()).toBe('%PDF-');
      if (format === 'csv') expect(bytes.toString('utf8')).toContain('CR-7K3M9QXA');
      if (format === 'xlsx') {
        const ws = XLSX.read(bytes, { type: 'buffer' }).Sheets['Consent register']!;
        expect(XLSX.utils.sheet_to_json<string[]>(ws, { header: 1 })).toHaveLength(5); // header + 4
      }
    },
  );

  it('CSV neutralises spreadsheet formulas', () => {
    const csv = rowsToCsv([
      {
        consentRefId: '=HYPERLINK("x")',
        customerName: '',
        submittedAt: '',
        captureChannel: '',
        localReference: '',
        contact: '',
        form: '',
        purpose: '',
        purposeKey: '',
        legalBasis: '',
        status: '',
        retentionUntil: '',
        files: 0,
      },
    ]);
    expect(csv).toContain(`"'=HYPERLINK(""x"")"`);
  });

  it('a person package by contact holds summary.pdf, summary.xlsx and their files only', async () => {
    const r = await exportSubject(root, { contact: '9876543210' }, new Date(2026, 11, 1, 9, 31, 0));
    expect(r).toMatchObject({ receipts: 1, files: 1 });
    const names = readdirSync(r.folder).sort();
    expect(names).toEqual(['files', 'summary.pdf', 'summary.xlsx']);
    expect(readdirSync(path.join(r.folder, 'files', 'stay_billing'))).toHaveLength(1);
    await expect(exportSubject(root, { consentRefId: 'CR-ZZZZZZZZ' })).rejects.toThrow(
      'NO_MATCHING_RECORDS',
    );
  });

  it('a damaged receipt is skipped, never fatal', async () => {
    writeFileSync(
      path.join(root, '01_consent_records', 'receipts', 'CR-99999999.json'),
      '{not json',
    );
    expect(await listReceipts(root)).toHaveLength(2);
  });
});
