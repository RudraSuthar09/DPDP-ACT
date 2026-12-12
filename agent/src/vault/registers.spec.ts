/**
 * Register workbooks (vault-registers.ts), the live vault views
 * (vault-view.ts) and the vault plane's nonce scoping (vault-plane.ts),
 * against a REAL temporary vault written by the real writeVaultSubmission.
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as XLSX from 'xlsx';
import { REGISTERS, type RegisterSnapshot, type VaultSubmissionRecord } from '@dpdp/shared';
import { workbookPath } from './consent-workbook';
import { writeVaultSubmission } from './vault-submission';
import { maskContact, readVaultNames, readVaultRecordView } from './vault-view';
import { writeRegisterWorkbooks } from './vault-registers';
import { handleVaultPlaneRequest } from './vault-plane';

const N1 = '11111111-1111-4111-8111-111111111111';
const PNG = Buffer.from('89504E470D0A1A0A0000000D49484452', 'hex');

function submission(ref: string, name: string, subjectKey: string): VaultSubmissionRecord {
  return {
    format: 'dpdp-vault-submission',
    version: 1,
    consentRefId: ref,
    subjectKey,
    contact: '9876543210',
    localReference: `FOLIO-${ref.slice(-3)}`,
    captureChannel: 'QR_DESK',
    language: 'en',
    submittedAt: '2026-12-01T10:00:00.000Z',
    form: { id: 'form-1', name: 'Guest Check-In' },
    businessName: 'Sea View Hotel',
    contacts: { dpo: null, grievanceOfficer: null },
    purposes: [
      {
        purposeId: 'p-stay',
        purposeKey: 'stay_billing',
        label: 'Stay & billing',
        legalBasis: 'STATUTORY_OR_SERVICE',
        granted: null,
        consentEventId: null,
        noticeVersionId: N1,
        noticeText: 'Guest register.',
        retentionMonths: 72,
        statutoryHoldReason: 'Guest register required by law.',
        fields: [
          { fieldId: 'f-name', label: 'Full name', textValue: name },
          { fieldId: 'f-addr', label: 'Home address', textValue: `${name} street 1` },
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
    ],
  };
}

function snapshot(extraConsentRows = 0, breachBU = 'Front office'): RegisterSnapshot {
  const consentRows = [
    {
      id: 'CR-AAAAAAAA:p-stay',
      vaultMatch: { consentRefId: 'CR-AAAAAAAA' },
      cells: { 'Consent ID': 'CR-AAAAAAAA', 'Purpose of Processing': 'Stay & billing' },
    },
    {
      id: 'CR-BBBBBBBB:p-stay',
      vaultMatch: { consentRefId: 'CR-BBBBBBBB' },
      cells: { 'Consent ID': 'CR-BBBBBBBB', 'Purpose of Processing': 'Stay & billing' },
    },
  ];
  for (let i = 0; i < extraConsentRows; i += 1) {
    consentRows.push({
      id: `CR-CCCCCCC${i}:p`,
      vaultMatch: { consentRefId: `CR-CCCCCCC${i}` },
      cells: { 'Consent ID': `CR-CCCCCCC${i}`, 'Purpose of Processing': 'x' },
    });
  }
  return {
    format: 'dpdp-register-snapshot',
    version: 1,
    generatedAt: '2026-12-10T00:00:00.000Z',
    organisationName: 'Sea View Hotel',
    registers: [
      { key: 'consent', rows: consentRows },
      {
        key: 'breach',
        rows: [{ id: 'b1', cells: { 'Incident ID': 'BR-001', 'Business Unit': breachBU } }],
      },
      {
        key: 'dpr',
        rows: [
          {
            id: 't1',
            vaultMatch: { subjectKey: 'b'.repeat(64) },
            cells: { 'Request ID': 'DPR-1' },
          },
        ],
      },
      { key: 'grievance', rows: [] },
      { key: 'inventory', rows: [] },
      {
        key: 'processors',
        rows: [{ id: 'p1', cells: { 'Vendor ID': 'VND-001', 'Processor Name': 'Cloud Co' } }],
      },
    ],
  };
}

function readSheet(file: string, sheet: string): string[][] {
  const wb = XLSX.read(readFileSync(file));
  return XLSX.utils.sheet_to_json<string[]>(wb.Sheets[sheet]!, {
    header: 1,
    defval: '',
    blankrows: true,
  });
}

const reg = (key: keyof typeof REGISTERS) =>
  path.join(root, '01_Registers', REGISTERS[key].folder, REGISTERS[key].fileName);
/** A register's main sheet: [header row, ...data rows] (title rows dropped). */
const sheetOf = (key: keyof typeof REGISTERS): string[][] => {
  const all = readSheet(reg(key), REGISTERS[key].sheetName);
  return all
    .slice(REGISTERS[key].headerRow - 1)
    .filter((r, i) => i === 0 || r.some((c) => c !== ''));
};
const consentSheet = () => sheetOf('consent');

let root: string;
beforeEach(async () => {
  root = path.join(mkdtempSync(path.join(tmpdir(), 'vault-reg-')), 'DPDP_Vault');
  await writeVaultSubmission(root, submission('CR-AAAAAAAA', 'Asha Verma', 'a'.repeat(64)));
  await writeVaultSubmission(root, submission('CR-BBBBBBBB', 'Ravi Kumar', 'b'.repeat(64)));
});
afterEach(() => rmSync(path.dirname(root), { recursive: true, force: true }));

describe('register workbooks', () => {
  it('writes one workbook per register, each in its own register folder, with the reference headers and vault names', async () => {
    mkdirSync(path.join(root, '02_Exports'), { recursive: true });
    writeFileSync(
      path.join(root, '02_Exports', 'consent_register_20261201-100000.xlsx'),
      'keep me',
    );
    const last = new Map<string, string>();
    const out = await writeRegisterWorkbooks(root, snapshot(), last);
    expect(out.every((o) => o.status === 'written')).toBe(true);
    for (const def of Object.values(REGISTERS)) {
      expect(readdirSync(path.join(root, '01_Registers', def.folder))).toContain(def.fileName);
      expect(
        readdirSync(path.join(root, '01_Registers', def.folder)).filter((f) => f.endsWith('.tmp')),
      ).toEqual([]);
    }
    // Exports are separate and untouched.
    expect(readdirSync(path.join(root, '02_Exports'))).toEqual([
      'consent_register_20261201-100000.xlsx',
    ]);
    expect(
      readFileSync(path.join(root, '02_Exports', 'consent_register_20261201-100000.xlsx'), 'utf8'),
    ).toBe('keep me');

    const titled = readSheet(reg('consent'), 'Consent Register');
    expect(titled[0]![0]).toBe('Consent Register');
    expect(titled[1]![0]).toBe('Sea View Hotel');
    const consent = consentSheet();
    expect(consent[0]).toEqual(REGISTERS.consent.columns.map((c) => c.name));
    expect(consent[0]).toHaveLength(26);
    const nameCol = consent[0]!.indexOf('Data Principal Name');
    expect(consent.slice(1).map((r) => [r[0], r[nameCol]])).toEqual([
      ['CR-AAAAAAAA', 'Asha Verma'],
      ['CR-BBBBBBBB', 'Ravi Kumar'],
    ]);
    // The register sheet is a register, not a dump of every submitted value…
    expect(JSON.stringify(consent)).not.toContain('street 1');
    // …which stay in the Submitted Form Data sheet of the same workbook.
    expect(JSON.stringify(readSheet(reg('consent'), 'Submitted Form Data'))).toContain(
      'Asha Verma street 1',
    );

    const dpr = sheetOf('dpr');
    expect(dpr[0]).toHaveLength(30);
    expect(dpr[1]![dpr[0]!.indexOf('Data Principal Name')]).toBe('Ravi Kumar'); // matched by subject key
    expect(dpr[1]![dpr[0]!.indexOf('Employee/Customer/Vendor ID')]).toBe('FOLIO-BBB');

    // Every main sheet: the reference sheet name, header row and exact columns.
    const counts = {
      consent: 26,
      inventory: 28,
      breach: 27,
      dpr: 30,
      grievance: 24,
      processors: 22,
      checklist: 11,
    };
    for (const [key, n] of Object.entries(counts) as Array<[keyof typeof REGISTERS, number]>) {
      expect(sheetOf(key)[0]).toEqual(REGISTERS[key].columns.map((c) => c.name));
      expect(sheetOf(key)[0]).toHaveLength(n);
    }
    // The checklist starts with its 15 predefined controls, no status filled in.
    const checklist = sheetOf('checklist');
    expect(checklist.slice(1).map((r) => r[0])).toEqual(
      Array.from({ length: 15 }, (_, i) => `C-${String(i + 1).padStart(3, '0')}`),
    );
    expect(checklist.slice(1).every((r) => r[checklist[0]!.indexOf('Status')] === '')).toBe(true);
  });

  it('an edited processor updates its own row (keyed by Vendor ID) — never a second row', async () => {
    const edited = snapshot();
    const proc = edited.registers.find((r) => r.key === 'processors')!;
    await writeRegisterWorkbooks(root, edited, new Map());
    proc.rows = [
      {
        id: 'p1',
        cells: { 'Vendor ID': 'VND-001', 'Processor Name': 'Cloud Co Pvt Ltd', Status: 'Inactive' },
      },
      {
        id: 'p2',
        cells: { 'Vendor ID': 'VND-002', 'Processor Name': 'Payroll Co', Status: 'Active' },
      },
    ];
    await writeRegisterWorkbooks(root, edited, new Map());
    const sheet = sheetOf('processors');
    const header = sheet[0]!;
    const rows = sheet
      .slice(1)
      .map((r) => [
        r[header.indexOf('Vendor ID')],
        r[header.indexOf('Processor Name')],
        r[header.indexOf('Status')],
      ]);
    expect(rows).toEqual([
      ['VND-001', 'Cloud Co Pvt Ltd', 'Inactive'],
      ['VND-002', 'Payroll Co', 'Active'],
    ]);
  });

  it('the sync replaces only the Consent Register sheet — submitted answers are never altered', async () => {
    const sheets = ['Submitted Form Data', 'Submissions', 'Purpose Decisions', 'Status History'];
    const before = sheets.map((n) => JSON.stringify(readSheet(workbookPath(root), n)));
    const last = new Map<string, string>();
    await writeRegisterWorkbooks(root, snapshot(), last);
    await writeRegisterWorkbooks(root, snapshot(2), last);
    expect(sheets.map((n) => JSON.stringify(readSheet(workbookPath(root), n)))).toEqual(before);
  });

  it('a contact shared by two different people is ambiguous: no name, no reference (never the wrong person)', async () => {
    await writeVaultSubmission(root, submission('CR-DDDDDDDD', 'Meera Kumar', 'b'.repeat(64))); // same subject key as Ravi
    await writeRegisterWorkbooks(root, snapshot(), new Map());
    const dpr = sheetOf('dpr');
    expect(dpr[1]![dpr[0]!.indexOf('Data Principal Name')]).toBe('');
    expect(dpr[1]![dpr[0]!.indexOf('Employee/Customer/Vendor ID')]).toBe('');
  });

  it('the same person submitting twice is not ambiguous', async () => {
    await writeVaultSubmission(root, {
      ...submission('CR-DDDDDDDD', 'Ravi Kumar', 'b'.repeat(64)),
      localReference: 'FOLIO-BBB',
    });
    await writeRegisterWorkbooks(root, snapshot(), new Map());
    const dpr = sheetOf('dpr');
    expect(dpr[1]![dpr[0]!.indexOf('Data Principal Name')]).toBe('Ravi Kumar');
  });

  it('an edit updates the row in place; a retry writes nothing and never duplicates', async () => {
    const last = new Map<string, string>();
    await writeRegisterWorkbooks(root, snapshot(), last);
    const again = await writeRegisterWorkbooks(root, snapshot(), last);
    expect(again.every((o) => o.status === 'unchanged')).toBe(true);

    const edited = await writeRegisterWorkbooks(root, snapshot(0, 'Housekeeping'), last);
    expect(edited.find((o) => o.key === 'breach')?.status).toBe('written');
    expect(edited.find((o) => o.key === 'consent')?.status).toBe('unchanged');
    const breach = sheetOf('breach');
    expect(breach.slice(1)).toHaveLength(1);
    expect(breach[1]![breach[0]!.indexOf('Business Unit')]).toBe('Housekeeping');

    await writeRegisterWorkbooks(root, snapshot(2), last);
    expect(
      consentSheet()
        .slice(1)
        .map((r) => r[0]),
    ).toEqual(['CR-AAAAAAAA', 'CR-BBBBBBBB', 'CR-CCCCCCC0', 'CR-CCCCCCC1']);
  });

  it('a deleted workbook is regenerated even when nothing changed (the consent one from its backup)', async () => {
    const last = new Map<string, string>();
    await writeRegisterWorkbooks(root, snapshot(), last);
    rmSync(reg('processors'));
    rmSync(reg('consent'));
    const out = await writeRegisterWorkbooks(root, snapshot(), last);
    expect(out.find((o) => o.key === 'processors')?.status).toBe('written');
    expect(out.find((o) => o.key === 'consent')?.status).toBe('written');
    expect(JSON.stringify(readSheet(reg('consent'), 'Submitted Form Data'))).toContain(
      'Ravi Kumar street 1',
    );
  });

  it('rejects a malformed snapshot without touching any file', async () => {
    const before = readFileSync(reg('consent'));
    await expect(
      writeRegisterWorkbooks(root, { format: 'x' } as unknown as RegisterSnapshot, new Map()),
    ).rejects.toThrow('VAULT_REGISTER_SNAPSHOT_FORMAT');
    expect(readFileSync(reg('consent')).equals(before)).toBe(true);
    expect(readdirSync(path.join(root, '01_Registers', 'Data_Breach'))).toEqual([]);
  });
});

describe('vault views', () => {
  it('returns exactly the requested record, with every submitted value and the file', async () => {
    const view = await readVaultRecordView(root, 'CR-AAAAAAAA');
    expect(view?.customerName).toBe('Asha Verma');
    expect(view?.purposes[0]?.values).toEqual([
      { label: 'Full name', value: 'Asha Verma' },
      { label: 'Home address', value: 'Asha Verma street 1' },
    ]);
    expect(view?.purposes[0]?.files[0]).toMatchObject({
      originalFilename: 'id.png',
      contentBase64: PNG.toString('base64'),
    });
    expect(JSON.stringify(view)).not.toContain('Ravi');
    expect(await readVaultRecordView(root, 'CR-ZZZZZZZZ')).toBeNull();
    expect(await readVaultRecordView(root, '../../etc')).toBeNull();
  });

  it('lists names per consent reference', async () => {
    expect((await readVaultNames(root)).names.map((n) => n.customerName).sort()).toEqual([
      'Asha Verma',
      'Ravi Kumar',
    ]);
  });

  it('lists contacts only MASKED — a full mobile or email never leaves in the names view', async () => {
    const view = await readVaultNames(root);
    expect(
      view.names.every((n) => n.contactKind === 'mobile' && n.contactMasked?.endsWith('3210')),
    ).toBe(true);
    const text = JSON.stringify(view);
    expect(text).not.toContain('9876543210');
    expect(text).not.toContain('98765');
  });

  it('masks emails, mobiles and anything else', () => {
    expect(maskContact('asha.verma@example.com')).toEqual({
      contactMasked: 'as\u2022\u2022\u2022@example.com',
      contactKind: 'email',
    });
    expect(maskContact('+91 98765 43210')).toEqual({
      contactMasked: '\u2022'.repeat(6) + '3210',
      contactKind: 'mobile',
    });
    expect(maskContact('ab@x.in').contactMasked).toBe('a\u2022\u2022\u2022@x.in');
    expect(maskContact('front desk')).toEqual({
      contactMasked: '\u2022'.repeat(6),
      contactKind: 'other',
    });
    expect(maskContact('')).toEqual({ contactMasked: null, contactKind: null });
    expect(maskContact(null)).toEqual({ contactMasked: null, contactKind: null });
  });
});

describe('vault plane', () => {
  const nonce = 'n'.repeat(40);
  const plane = (scope: unknown, fail?: { status: number }) => ({
    vaultRoot: root,
    redeem: async () => {
      if (fail) throw Object.assign(new Error('x'), fail);
      return { scope } as never;
    },
  });

  it('serves only the record the nonce was issued for', async () => {
    const ok = await handleVaultPlaneRequest(
      plane({ kind: 'record', consentRefId: 'CR-BBBBBBBB' }),
      {
        method: 'POST',
        path: '/vault/record',
        body: { nonce },
      },
    );
    expect(ok.status).toBe(200);
    expect((ok.json as { record: { consentRefId: string } }).record.consentRefId).toBe(
      'CR-BBBBBBBB',
    );
    const wrongPath = await handleVaultPlaneRequest(
      plane({ kind: 'record', consentRefId: 'CR-BBBBBBBB' }),
      {
        method: 'POST',
        path: '/vault/names',
        body: { nonce },
      },
    );
    expect(wrongPath.status).toBe(403);
  });

  it('refuses a used/expired nonce, a missing nonce and a missing vault', async () => {
    expect(
      (
        await handleVaultPlaneRequest(plane(null, { status: 401 }), {
          method: 'POST',
          path: '/vault/record',
          body: { nonce },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await handleVaultPlaneRequest(plane(null), {
          method: 'POST',
          path: '/vault/record',
          body: {},
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await handleVaultPlaneRequest(
          { vaultRoot: null, redeem: async () => ({ scope: { kind: 'names' } }) },
          { method: 'POST', path: '/vault/names', body: { nonce } },
        )
      ).status,
    ).toBe(409);
  });
});
