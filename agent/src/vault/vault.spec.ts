import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as XLSX from 'xlsx';
import type { VaultSubmissionRecord } from '@dpdp/shared';
import {
  BACKUP_GENERATIONS,
  consentWorkbookReplaceable,
  loadConsentStoreReadOnly,
  workbookPath,
} from './consent-workbook';
import { exportRegister, exportSubject, registerRows, rowsToCsv } from './vault-export';
import { ensureVaultLayout, readEventLines, safeName, vaultPath } from './vault-store';
import { writeVaultSubmission } from './vault-submission';
import { decryptBackup } from './backup-crypto';
import { hotelRecord, N1, PDF, pdfText, PNG, readSheet } from './vault-test-support';

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

let root: string;
beforeEach(() => {
  root = path.join(mkdtempSync(path.join(tmpdir(), 'vault-')), 'DPDP_Vault');
});
afterEach(() => {
  rmSync(path.dirname(root), { recursive: true, force: true });
});

const wbFile = () => workbookPath(root);
const customers = () => path.join(root, '01_Registers', 'Consent', 'Customers');

/** Every file under `dir`, relative. */
function walk(dir: string, base = dir): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory()
      ? walk(path.join(dir, e.name), base)
      : [path.relative(base, path.join(dir, e.name))],
  );
}

describe('vault layout', () => {
  it('creates 01_Registers (seven register folders + Customers), 02_Exports, 03_Backups, 04_System — idempotently', async () => {
    await ensureVaultLayout(root);
    await ensureVaultLayout(root);
    expect(readdirSync(root).sort()).toEqual([
      '01_Registers',
      '02_Exports',
      '03_Backups',
      '04_System',
    ]);
    expect(readdirSync(path.join(root, '01_Registers')).sort()).toEqual([
      'Compliance_Checklist',
      'Consent',
      'Data_Breach',
      'Data_Inventory',
      'Data_Principal_Requests',
      'Grievances',
      'Third_Party_Processors',
    ]);
    expect(readdirSync(path.join(root, '01_Registers', 'Consent'))).toEqual(['Customers']);
    expect(readdirSync(path.join(root, '04_System')).sort()).toEqual(['notices', 'tasks']);
  });

  it('refuses any path that escapes the vault and sanitises file names', () => {
    expect(() => vaultPath(root, '..', 'elsewhere')).toThrow('VAULT_PATH_NOT_ALLOWED');
    expect(safeName('..\\..\\evil:name?.pdf')).not.toMatch(/[\\/:?]/);
    expect(safeName('...')).toBe('file');
  });
});

describe('writeVaultSubmission → Consent_Register.xlsx + customer folder', () => {
  it('stores every answer in the workbook and the documents, in their original format, in the customer folder', async () => {
    const r = await writeVaultSubmission(
      root,
      hotelRecord('CR-7K3M9QXA'),
      new Date('2026-12-01T10:00:05Z'),
    );
    expect(r).toMatchObject({
      alreadyWritten: false,
      customerFolder: 'Asha_Verma__CR-7K3M9QXA',
      purposesKept: 2,
      eventsAppended: 2,
      discardedFields: 0,
    });

    // Customer folder: the receipt + both documents, byte-identical, named by purpose and field.
    const folder = path.join(customers(), 'Asha_Verma__CR-7K3M9QXA');
    expect(readdirSync(folder).sort()).toEqual([
      'Consent_Receipt.pdf',
      'marketing_optin__Membership_card.pdf',
      'stay_billing__ID_proof.png',
    ]);
    expect(readFileSync(path.join(folder, 'stay_billing__ID_proof.png')).equals(PNG)).toBe(true);
    expect(
      readFileSync(path.join(folder, 'marketing_optin__Membership_card.pdf')).equals(PDF),
    ).toBe(true);

    // Submitted Form Data: one row per answer, documents linked by file + SHA-256.
    const answers = await readSheet(wbFile(), 'Submitted Form Data');
    expect(answers).toHaveLength(5);
    expect(answers.find((a) => a['Field Name'] === 'Address')).toMatchObject({
      'Consent ID': 'CR-7K3M9QXA',
      'Form ID': 'form-1',
      'Form Name': 'Guest Check-In & Offers',
      'Privacy Notice Version': N1,
      'Purpose Key': 'stay_billing',
      'Field ID': 'f-addr',
      'Field Type': 'text',
      'Submitted Value': '12 Beach Road, Goa',
      'Submitted At': '2026-12-01T10:00:00.000Z',
      Status: 'ACTIVE',
    });
    expect(answers.find((a) => a['Field Name'] === 'ID proof')).toMatchObject({
      'Field Type': 'document',
      'Document File': 'stay_billing__ID_proof.png',
      'Original File Name': 'aadhaar front.png',
      'Content Type': 'image/png',
      'Size (bytes)': String(PNG.length),
      'SHA-256': sha(PNG),
    });

    // Submissions: who / which form / how / where.
    expect(await readSheet(wbFile(), 'Submissions')).toEqual([
      expect.objectContaining({
        'Consent ID': 'CR-7K3M9QXA',
        'Data Principal Name': 'Asha Verma',
        Contact: '9876543210',
        'Local Reference': 'FOLIO-1042',
        'Subject Key': 'a'.repeat(64),
        'Capture Channel': 'QR_DESK',
        'Customer Folder': 'Asha_Verma__CR-7K3M9QXA',
        'Record Status': 'ACTIVE',
      }),
    ]);
    const decisions = await readSheet(wbFile(), 'Purpose Decisions');
    expect(decisions.map((d) => [d['Purpose Key'], d.Outcome, d.Status])).toEqual([
      ['stay_billing', 'STATUTORY', 'ACTIVE'],
      ['marketing_optin', 'GRANTED', 'ACTIVE'],
    ]);
    expect(decisions[0]!['Retention Until']).toMatch(/^2032-12-01/);
    expect(await readSheet(wbFile(), 'Status History')).toHaveLength(2);

    // Pseudonymous log + notice snapshots in 04_System.
    expect((await readEventLines(root)).map((e) => [e.status, e.purposeKey])).toEqual([
      ['GRANTED', 'marketing_optin'],
    ]);
    expect(existsSync(path.join(root, '04_System', 'notices', `${N1}.json`))).toBe(true);
  });

  it('writes NO persistent JSON containing a submitted value or a name anywhere in the vault', async () => {
    await writeVaultSubmission(root, hotelRecord('CR-7K3M9QXA'));
    const json = walk(root).filter((f) => f.endsWith('.json') || f.endsWith('.jsonl'));
    expect(json.length).toBeGreaterThan(0); // notices + event log only
    for (const f of json) {
      const text = readFileSync(path.join(root, f), 'utf8');
      for (const secret of [
        'Asha',
        'Beach Road',
        '9876543210',
        'FOLIO-1042',
        'WhatsApp',
        'aadhaar',
      ]) {
        expect(`${f}: ${text.includes(secret)}`).toBe(`${f}: false`);
      }
    }
    expect(walk(root).some((f) => /receipts|record\.json/.test(f))).toBe(false);
  });

  it('the consent receipt PDF holds the evidence but no submitted value, name or contact', async () => {
    await writeVaultSubmission(root, hotelRecord('CR-7K3M9QXA'));
    const pdf = readFileSync(
      path.join(customers(), 'Asha_Verma__CR-7K3M9QXA', 'Consent_Receipt.pdf'),
    );
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
    const text = pdfText(pdf);
    expect(text).toContain('CR-7K3M9QXA');
    expect(text).toContain('Offers & updates');
    expect(text).toContain(sha(PNG));
    for (const secret of [
      'Asha',
      'Beach Road',
      '9876543210',
      'FOLIO-1042',
      'aadhaar',
      'WhatsApp',
    ]) {
      expect(text.includes(secret)).toBe(false);
    }
  });

  it('is idempotent: a retried delivery changes nothing and appends no duplicate row or event', async () => {
    await writeVaultSubmission(root, hotelRecord('CR-7K3M9QXA'));
    const sheets = ['Submissions', 'Submitted Form Data', 'Purpose Decisions', 'Status History'];
    const before = await Promise.all(sheets.map((n) => readSheet(wbFile(), n)));
    const again = await writeVaultSubmission(root, hotelRecord('CR-7K3M9QXA'));
    expect(again.alreadyWritten).toBe(true);
    // Re-saved (so the newest backup is current again) but with identical rows.
    expect(await Promise.all(sheets.map((n) => readSheet(wbFile(), n)))).toEqual(before);
    expect(await readSheet(wbFile(), 'Submissions')).toHaveLength(1);
    expect(await readEventLines(root)).toHaveLength(1);
    expect(readdirSync(customers())).toEqual(['Asha_Verma__CR-7K3M9QXA']);
  });

  it('discards the answers and documents of an optional purpose the person did not tick', async () => {
    const r = await writeVaultSubmission(root, hotelRecord('CR-7K3M9QXB', { marketing: false }));
    expect(r.discardedFields).toBe(2);
    const answers = await readSheet(wbFile(), 'Submitted Form Data');
    expect(answers.some((a) => a['Purpose Key'] === 'marketing_optin')).toBe(false);
    expect(readdirSync(path.join(customers(), 'Asha_Verma__CR-7K3M9QXB')).sort()).toEqual([
      'Consent_Receipt.pdf',
      'stay_billing__ID_proof.png',
    ]);
    const mkt = (await readSheet(wbFile(), 'Purpose Decisions')).find(
      (d) => d['Purpose Key'] === 'marketing_optin',
    );
    expect(mkt).toMatchObject({ Outcome: 'NOT_GRANTED', Status: '' });
    expect(await readEventLines(root)).toHaveLength(0);
  });

  it('holds different forms with different questions in the same workbook — no per-form workbook', async () => {
    await writeVaultSubmission(root, hotelRecord('CR-7K3M9QXA'));
    const ca: VaultSubmissionRecord = {
      ...hotelRecord('CR-7K3M9QXC', {
        name: 'Ravi Kumar',
        contact: 'ravi@example.com',
        subjectKey: 'b'.repeat(64),
      }),
      form: { id: 'form-ca', name: 'Client Onboarding (CA)' },
      purposes: [
        {
          purposeId: '66666666-6666-4666-8666-666666666666',
          purposeKey: 'itr_filing',
          label: 'Income-tax return filing',
          legalBasis: 'STATUTORY_OR_SERVICE',
          granted: null,
          consentEventId: null,
          noticeVersionId: '77777777-7777-4777-8777-777777777777',
          noticeText: 'ITR.',
          retentionMonths: 96,
          statutoryHoldReason: 'Income-tax Act.',
          fields: [
            { fieldId: 'c-name', label: 'Client name', textValue: 'Ravi Kumar' },
            { fieldId: 'c-pan', label: 'PAN', textValue: 'ABCDE1234F' },
            { fieldId: 'c-dept', label: 'Department', textValue: 'Finance' },
          ],
        },
      ],
    };
    await writeVaultSubmission(root, ca);
    expect(
      readdirSync(path.join(root, '01_Registers', 'Consent')).filter((f) => f.endsWith('.xlsx')),
    ).toEqual(['Consent_Register.xlsx']);
    const answers = await readSheet(wbFile(), 'Submitted Form Data');
    expect(new Set(answers.map((a) => a['Form ID']))).toEqual(new Set(['form-1', 'form-ca']));
    expect(answers.find((a) => a['Field Name'] === 'PAN')).toMatchObject({
      'Consent ID': 'CR-7K3M9QXC',
      'Submitted Value': 'ABCDE1234F',
    });
    expect(readdirSync(customers()).sort()).toEqual([
      'Asha_Verma__CR-7K3M9QXA',
      'Ravi_Kumar__CR-7K3M9QXC',
    ]);
  });

  it('a submitted value that looks like a formula is stored as text and never becomes a formula', async () => {
    const formula = '=HYPERLINK("https://evil.example","click")';
    await writeVaultSubmission(
      root,
      hotelRecord('CR-7K3M9QXA', { address: formula, name: '+Asha' }),
    );
    const wb = XLSX.read(readFileSync(wbFile()), { cellFormula: true });
    const ws = wb.Sheets['Submitted Form Data']!;
    const cells = Object.entries(ws)
      .filter(([k]) => !k.startsWith('!'))
      .map(([, c]) => c as XLSX.CellObject);
    expect(cells.some((c) => c.f)).toBe(false);
    const cell = cells.find((c) => c.v === formula)!;
    expect(cell.t).toBe('s');
    for (const name of wb.SheetNames) {
      expect(
        Object.values(wb.Sheets[name]!).some(
          (c) => typeof c === 'object' && c !== null && 'f' in (c as object),
        ),
      ).toBe(false);
    }
  });

  it('concurrent submissions are serialised by the single writer: every one stored, workbook intact', async () => {
    const refs = Array.from({ length: 12 }, (_, i) => `CR-7K3M9Q${'ABCDEFGHJKMN'[i]}${'Z'}`);
    await Promise.all(
      refs.map((ref, i) =>
        writeVaultSubmission(
          root,
          hotelRecord(ref, { name: `Guest ${i}`, subjectKey: String(i % 10).repeat(64) }),
        ),
      ),
    );
    const subs = await readSheet(wbFile(), 'Submissions');
    expect(subs.map((s) => s['Consent ID']).sort()).toEqual([...refs].sort());
    expect(await readSheet(wbFile(), 'Submitted Form Data')).toHaveLength(12 * 5);
    expect(readdirSync(customers())).toHaveLength(12);
    expect(
      readdirSync(path.join(root, '01_Registers', 'Consent')).filter((f) => f.endsWith('.tmp')),
    ).toEqual([]);
  });
});

describe('workbook reliability', () => {
  it(`keeps the newest ${BACKUP_GENERATIONS} backups, each a complete copy`, async () => {
    for (let i = 0; i < BACKUP_GENERATIONS + 3; i += 1) {
      await writeVaultSubmission(
        root,
        hotelRecord(`CR-7K3M9Q${'ABCDEFGHJKMNP'[i]}Z`, { name: `Guest ${i}` }),
        new Date(Date.UTC(2026, 11, 1, 10, 0, i)),
      );
    }
    const backups = readdirSync(path.join(root, '03_Backups', 'Consent')).sort();
    expect(backups).toHaveLength(BACKUP_GENERATIONS);
    const newest = path.join(root, '03_Backups', 'Consent', backups[backups.length - 1]!);
    expect(backups.every((n) => n.endsWith('.xlsx.enc'))).toBe(true);
    // Encrypted at rest: no readable value in the file, and it decrypts to exactly the workbook.
    expect(readFileSync(newest).includes(Buffer.from('Submitted Form Data'))).toBe(false);
    expect(decryptBackup(readFileSync(newest)).equals(readFileSync(wbFile()))).toBe(true);
  });

  it('an accidentally deleted workbook is restored from the newest backup before the next write', async () => {
    await writeVaultSubmission(root, hotelRecord('CR-7K3M9QXA'));
    rmSync(wbFile());
    await writeVaultSubmission(root, hotelRecord('CR-7K3M9QXB', { name: 'Ravi Kumar' }));
    const subs = await readSheet(wbFile(), 'Submissions');
    expect(subs.map((s) => s['Consent ID'])).toEqual(['CR-7K3M9QXA', 'CR-7K3M9QXB']);
    expect(
      (await readSheet(wbFile(), 'Submitted Form Data')).some(
        (a) => a['Submitted Value'] === '12 Beach Road, Goa',
      ),
    ).toBe(true);
  });

  it('a damaged workbook is restored from backup and the damaged copy is kept aside, never overwritten blindly', async () => {
    await writeVaultSubmission(root, hotelRecord('CR-7K3M9QXA'));
    writeFileSync(wbFile(), 'not a workbook');
    expect((await loadConsentStoreReadOnly(root))?.submissions).toHaveLength(1); // readers fall back to the backup
    await writeVaultSubmission(root, hotelRecord('CR-7K3M9QXB', { name: 'Ravi Kumar' }));
    expect((await readSheet(wbFile(), 'Submissions')).map((s) => s['Consent ID'])).toEqual([
      'CR-7K3M9QXA',
      'CR-7K3M9QXB',
    ]);
    expect(
      readdirSync(path.join(root, '03_Backups', 'Consent')).some((n) =>
        n.startsWith('Consent_Register_damaged_'),
      ),
    ).toBe(true);
  });

  it('with no usable backup but earlier records present, writing STOPS (nothing silently starts empty)', async () => {
    await writeVaultSubmission(root, hotelRecord('CR-7K3M9QXA'));
    rmSync(wbFile());
    rmSync(path.join(root, '03_Backups', 'Consent'), { recursive: true });
    await expect(writeVaultSubmission(root, hotelRecord('CR-7K3M9QXB'))).rejects.toThrow(
      'CONSENT_WORKBOOK_UNRECOVERABLE',
    );
    expect(existsSync(wbFile())).toBe(false);
  });

  const holdOpen = (file: string): Promise<ChildProcess> =>
    new Promise((resolve, reject) => {
      // Opens the file with NO sharing — exactly what Excel does to an open workbook.
      const ps = spawn(
        'powershell.exe',
        [
          '-NoProfile',
          '-Command',
          `$f=[System.IO.File]::Open('${file.replace(/'/g, "''")}','Open','ReadWrite','None'); Write-Output locked; Start-Sleep -Seconds 30; $f.Close()`,
        ],
        { stdio: ['ignore', 'pipe', 'inherit'] },
      );
      ps.stdout!.on('data', (b: Buffer) => b.toString().includes('locked') && resolve(ps));
      ps.on('error', reject);
    });

  (process.platform === 'win32' ? it : it.skip)(
    'a workbook open in another program is detected; the write fails cleanly and nothing is lost',
    async () => {
      await writeVaultSubmission(root, hotelRecord('CR-7K3M9QXA'));
      const before = readFileSync(wbFile());
      const ps = await holdOpen(wbFile());
      try {
        expect(await consentWorkbookReplaceable(root)).toBe(false);
        await expect(
          writeVaultSubmission(root, hotelRecord('CR-7K3M9QXB', { name: 'Ravi Kumar' })),
        ).rejects.toMatchObject({
          code: expect.stringMatching(/EBUSY|EPERM|EACCES/),
        });
      } finally {
        ps.kill();
        await new Promise((r) => ps.on('exit', r));
      }
      expect(readFileSync(wbFile()).equals(before)).toBe(true);
      expect(await consentWorkbookReplaceable(root)).toBe(true);
      await writeVaultSubmission(root, hotelRecord('CR-7K3M9QXB', { name: 'Ravi Kumar' }));
      expect(await readSheet(wbFile(), 'Submissions')).toHaveLength(2);
      expect(
        readdirSync(path.join(root, '01_Registers', 'Consent')).filter((f) =>
          /tmp|lockprobe/.test(f),
        ),
      ).toEqual([]);
    },
    60_000,
  );
});

describe('on-demand exports (02_Exports)', () => {
  beforeEach(async () => {
    await writeVaultSubmission(root, hotelRecord('CR-7K3M9QXA'));
    await writeVaultSubmission(
      root,
      hotelRecord('CR-7K3M9QXB', {
        marketing: false,
        contact: 'ravi@example.com',
        name: 'Ravi Kumar',
        subjectKey: 'b'.repeat(64),
      }),
    );
  });

  it('register rows: one per submission x purpose, with status and retention', async () => {
    const rows = await registerRows(root);
    expect(rows).toHaveLength(4);
    expect(
      rows.find((r) => r.consentRefId === 'CR-7K3M9QXB' && r.purposeKey === 'marketing_optin'),
    ).toMatchObject({
      status: 'Consent not given',
      files: 0,
    });
    expect(
      rows.find((r) => r.consentRefId === 'CR-7K3M9QXA' && r.purposeKey === 'stay_billing'),
    ).toMatchObject({
      customerName: 'Asha Verma',
      status: 'Required for service / by law',
      files: 1,
    });
  });

  it('register exports go to 02_Exports, never into the registers', async () => {
    const file = await exportRegister(root, 'xlsx', new Date('2026-12-02T09:00:00'));
    expect(path.relative(root, file)).toBe(
      path.join('02_Exports', 'consent_register_20261202-090000.xlsx'),
    );
    expect(readdirSync(path.join(root, '01_Registers', 'Consent')).sort()).toEqual([
      'Consent_Register.xlsx',
      'Customers',
    ]);
  });

  it('falls back to the old 05_exports folder when 02_Exports cannot be written (older installer)', async () => {
    rmSync(path.join(root, '02_Exports'), { recursive: true });
    writeFileSync(path.join(root, '02_Exports'), 'blocked'); // not a writable folder
    const file = await exportRegister(root, 'csv', new Date('2026-12-02T09:00:00'));
    expect(path.relative(root, file)).toBe(
      path.join('05_exports', 'consent_register_20261202-090000.csv'),
    );
  });

  it('CSV neutralises spreadsheet formulas', () => {
    const csv = rowsToCsv([
      {
        consentRefId: 'CR-1',
        customerName: '=cmd()',
        submittedAt: '',
        captureChannel: '',
        localReference: '',
        contact: '+1',
        form: '',
        purpose: '',
        purposeKey: '',
        legalBasis: '',
        status: '',
        retentionUntil: '',
        files: 0,
      },
    ]);
    expect(csv).toContain(`"'=cmd()"`);
    expect(csv).toContain(`"'+1"`);
  });

  it('a person package by contact holds summary.pdf, summary.xlsx and their documents only', async () => {
    const r = await exportSubject(
      root,
      { contact: 'ravi@example.com' },
      new Date('2026-12-02T09:00:00'),
    );
    expect(path.basename(r.folder)).toBe('Ravi_Kumar__CR-7K3M9QXB_20261202-090000');
    expect(r).toMatchObject({ receipts: 1, files: 1 });
    expect(readdirSync(r.folder).sort()).toEqual(['files', 'summary.pdf', 'summary.xlsx']);
    const copied = path.join(r.folder, 'files', 'stay_billing', 'stay_billing__ID_proof.png');
    expect(readFileSync(copied).equals(PNG)).toBe(true);
    expect(statSync(path.join(r.folder, 'summary.xlsx')).size).toBeGreaterThan(0);
  });

  it('no match is a clear error', async () => {
    await expect(exportSubject(root, { contact: 'nobody@example.com' })).rejects.toThrow(
      'NO_MATCHING_RECORDS',
    );
  });
});

it('the registers folder never contains anything but the register workbook + Customers (sanity)', async () => {
  await writeVaultSubmission(root, hotelRecord('CR-7K3M9QXA'));
  mkdirSync(path.join(root, '02_Exports'), { recursive: true });
  expect(readdirSync(path.join(root, '01_Registers', 'Consent')).sort()).toEqual([
    'Consent_Register.xlsx',
    'Customers',
  ]);
});
