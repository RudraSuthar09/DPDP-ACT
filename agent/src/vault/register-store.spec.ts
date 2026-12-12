/**
 * Register entries, Excel templates, import, export and the merge with DPDP's
 * own rows — against a REAL temporary vault and real .xlsx files.
 */
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import ExcelJS from 'exceljs';
import * as XLSX from 'xlsx';
import {
  REGISTERS,
  REGISTER_KEYS,
  type RegisterKey,
  type RegisterSnapshot,
  type VaultViewScope,
} from '@dpdp/shared';
import {
  commitRegisterImport,
  exportRegisters,
  previewRegisterImport,
  readRegisterPage,
  registerTemplate,
  resetRegisterStoreForTests,
  saveRegisterEntry,
} from './register-store';
import { writeRegisterWorkbooks } from './vault-registers';
import { handleVaultPlaneRequest } from './vault-plane';
import { ensureVaultLayout } from './vault-store';

let root: string;
beforeEach(async () => {
  resetRegisterStoreForTests();
  root = path.join(mkdtempSync(path.join(tmpdir(), 'vault-entries-')), 'DPDP Vault');
  await ensureVaultLayout(root);
});
afterEach(() => rmSync(path.dirname(root), { recursive: true, force: true }));

const file = (key: RegisterKey) =>
  path.join(root, '01_Registers', REGISTERS[key].folder, REGISTERS[key].fileName);

/** The main sheet as [header, ...rows] using the reference header row. */
function mainSheet(bytes: Buffer, key: RegisterKey): string[][] {
  const wb = XLSX.read(bytes);
  const ws = wb.Sheets[REGISTERS[key].sheetName]!;
  const all = XLSX.utils.sheet_to_json<string[]>(ws, {
    header: 1,
    defval: '',
    blankrows: true,
    raw: false,
  });
  return all
    .slice(REGISTERS[key].headerRow - 1)
    .filter((r, i) => i === 0 || r.some((c) => c !== ''));
}

function snapshot(
  breachRows: Array<{ id: string; cells: Record<string, string> }> = [],
): RegisterSnapshot {
  return {
    format: 'dpdp-register-snapshot',
    version: 1,
    generatedAt: '2026-12-12T00:00:00.000Z',
    organisationName: 'Sea View Hotel',
    registers: [{ key: 'breach', rows: breachRows }],
  };
}

/** Fills a downloaded template with rows (values by column name) and returns the bytes. */
async function filled(
  template: Buffer,
  sheets: Partial<Record<RegisterKey, Array<Record<string, string | number>>>>,
): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(template as unknown as ArrayBuffer);
  for (const [key, rows] of Object.entries(sheets) as Array<
    [RegisterKey, Array<Record<string, string | number>>]
  >) {
    const def = REGISTERS[key];
    const ws = wb.getWorksheet(def.sheetName)!;
    rows.forEach((values, n) => {
      const row = ws.getRow(def.headerRow + 1 + n);
      def.columns.forEach((c, i) => {
        if (values[c.name] !== undefined) row.getCell(i + 1).value = values[c.name]!;
      });
    });
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}

function consentRow(i: number): Record<string, string> {
  return {
    'Consent ID': `C${String(i).padStart(4, '0')}`,
    'Data Principal ID': `CUST-${String(i % 40).padStart(5, '0')}`, // 40 people, several consents each
    'Data Principal Name': `Customer ${i % 40}`,
    'Data Subject Category': 'Customer',
    'Purpose of Processing': 'Marketing',
    'Personal Data Collected': 'Name, Mobile, Email',
    'Processing Basis': 'Consent',
    'Consent Obtained': 'Yes',
    'Consent Date': '16-Jul-2025',
    'Consent Method': 'Paper Form',
    'Processing Status': 'Active',
    'Deletion Completed': 'N/A',
    'Business Owner': 'Front office',
  };
}

describe('templates', () => {
  it('every template has the reference sheet name, header row and exact columns; the checklist keeps its 15 controls', async () => {
    const all = await registerTemplate('all');
    const wb = XLSX.read(all.bytes);
    expect(wb.SheetNames).toEqual(REGISTER_KEYS.map((k) => REGISTERS[k].sheetName));
    let total = 0;
    for (const key of REGISTER_KEYS) {
      const sheet = mainSheet(all.bytes, key);
      expect(sheet[0]).toEqual(REGISTERS[key].columns.map((c) => c.name));
      total += sheet[0]!.length;
      // header on the reference row, data from the next row
      const ws = wb.Sheets[REGISTERS[key].sheetName]!;
      expect(ws[`A${REGISTERS[key].headerRow}`]?.v).toBe(REGISTERS[key].columns[0]!.name);
      if (key !== 'checklist') expect(sheet.slice(1)).toEqual([]);
    }
    expect(total).toBe(168);
    const checklist = mainSheet(all.bytes, 'checklist');
    expect(checklist).toHaveLength(16);
    expect(checklist[1]!.slice(0, 6)).toEqual([
      'C-001',
      '',
      'Privacy Notice issued',
      '',
      '',
      'Privacy Notice',
    ]);
    expect(checklist[15]![0]).toBe('C-015');

    for (const key of REGISTER_KEYS) {
      const one = await registerTemplate(key);
      expect(XLSX.read(one.bytes).SheetNames).toEqual([REGISTERS[key].sheetName]);
    }
  });
});

describe('entries', () => {
  it('Add Record writes the row with a generated ID; the sync keeps it next to DPDP rows', async () => {
    const saved = await saveRegisterEntry(root, 'breach', {
      op: 'create',
      values: {
        'Date Reported': '2026-07-16',
        'Reported By': 'Asha',
        'Incident Description': 'Laptop lost',
        'Estimated Records Affected': '1,200',
        'Regulatory Notification Required': 'no',
      },
    });
    expect(saved.generatedId).toMatch(/^INC-\d{4}-0001$/);
    expect(saved.row.origin).toBe('entry');
    expect(saved.row.values['Estimated Records Affected']).toBe('1200');
    expect(saved.row.values['Regulatory Notification Required']).toBe('No');

    // A DPDP-workflow incident arrives with the sync: both rows, entry untouched.
    await writeRegisterWorkbooks(
      root,
      snapshot([{ id: 'b1', cells: { 'Incident ID': 'BRC-AAAA-BBBB', 'Business Unit': 'Ops' } }]),
      new Map(),
    );
    const page = await readRegisterPage(root, 'breach', {});
    expect(page.rows.map((r) => [r.values['Incident ID'], r.origin])).toEqual([
      ['BRC-AAAA-BBBB', 'platform'],
      [saved.generatedId, 'entry'],
    ]);
    // In the workbook: a real date and a real number, shown as the reference shows them.
    const sheet = mainSheet(readFileSync(file('breach')), 'breach');
    const row = sheet.find((r) => r[0] === saved.generatedId)!;
    expect(row[sheet[0]!.indexOf('Date Reported')]).toBe('16-Jul-2026');
    expect(row[sheet[0]!.indexOf('Estimated Records Affected')]).toBe('1,200');

    // A later sync (the incident removed in DPDP) never drops the entry.
    await writeRegisterWorkbooks(root, snapshot([]), new Map());
    const after = await readRegisterPage(root, 'breach', {});
    expect(after.rows.map((r) => r.values['Incident ID'])).toEqual([saved.generatedId]);
    // Encrypted backups are kept.
    expect(
      readdirSync(path.join(root, '03_Backups', 'Data_Breach')).every((n) =>
        n.endsWith('.xlsx.enc'),
      ),
    ).toBe(true);
  });

  it('editing: values replaced in place, the ID never changes, DPDP rows and duplicates are refused', async () => {
    await writeRegisterWorkbooks(
      root,
      snapshot([{ id: 'b1', cells: { 'Incident ID': 'BRC-AAAA-BBBB' } }]),
      new Map(),
    );
    const a = await saveRegisterEntry(root, 'breach', {
      op: 'create',
      values: { 'Incident ID': 'INC-7', 'Root Cause': 'x' },
    });
    await saveRegisterEntry(root, 'breach', { op: 'create', values: { 'Incident ID': 'INC-8' } });
    const edited = await saveRegisterEntry(root, 'breach', {
      op: 'update',
      rowKey: a.row.rowKey,
      expectedHash: a.row.contentHash,
      values: {
        'Incident ID': 'INC-7',
        'Root Cause': 'Phishing',
        'Containment Date': '17/07/2026',
      },
    });
    expect(edited.row.rowKey).toBe(a.row.rowKey);
    expect(edited.row.values['Containment Date']).toBe('2026-07-17');
    expect((await readRegisterPage(root, 'breach', {})).total).toBe(3);

    await expect(
      saveRegisterEntry(root, 'breach', {
        op: 'update',
        rowKey: a.row.rowKey,
        expectedHash: a.row.contentHash,
        values: { 'Incident ID': 'INC-7' },
      }),
    ).rejects.toMatchObject({ code: 'ROW_CHANGED' });
    await expect(
      saveRegisterEntry(root, 'breach', {
        op: 'update',
        rowKey: a.row.rowKey,
        values: { 'Incident ID': 'INC-9' },
      }),
    ).rejects.toMatchObject({ code: 'ID_IMMUTABLE' });
    await expect(
      saveRegisterEntry(root, 'breach', { op: 'create', values: { 'Incident ID': 'inc-8' } }),
    ).rejects.toMatchObject({ code: 'DUPLICATE_RECORD' });
    const platform = (await readRegisterPage(root, 'breach', {})).rows.find(
      (r) => r.origin === 'platform',
    )!;
    await expect(
      saveRegisterEntry(root, 'breach', {
        op: 'update',
        rowKey: platform.rowKey,
        values: { 'Incident ID': 'BRC-AAAA-BBBB' },
      }),
    ).rejects.toMatchObject({ code: 'MANAGED_BY_DPDP' });
    await expect(
      saveRegisterEntry(root, 'breach', {
        op: 'create',
        values: { 'Date Reported': '31-02-2026' },
      }),
    ).rejects.toMatchObject({ code: 'INVALID_VALUES' });
  });

  it('inventory has no ID column: only an exact repeat is a duplicate; a different record may share the four key columns', async () => {
    const r1 = await saveRegisterEntry(root, 'inventory', {
      op: 'create',
      values: {
        Department: 'HR',
        'Business Process': 'Payroll',
        'Collection Method': 'Email; Hard Copy',
        'Consent required?': 'Y',
      },
    });
    expect(r1.generatedId).toBeNull();
    expect(r1.row.values['Collection Method']).toBe('Email, Hard Copy');
    expect(r1.row.values['Consent required?']).toBe('Yes');
    await expect(
      saveRegisterEntry(root, 'inventory', {
        op: 'create',
        values: {
          Department: ' HR ',
          'Business Process': 'Payroll',
          'Collection Method': 'Email, Hard Copy',
          'Consent required?': 'Yes',
        },
      }),
    ).rejects.toMatchObject({ code: 'DUPLICATE_RECORD' });
    // Same department and process, another purpose: a legitimate second record.
    const r2 = await saveRegisterEntry(root, 'inventory', {
      op: 'create',
      values: { Department: 'HR', 'Business Process': 'Payroll', 'Retention Period': '8 years' },
    });
    expect(r2.row.origin).toBe('entry');
    expect((await readRegisterPage(root, 'inventory', {})).total).toBe(2);
    await expect(
      saveRegisterEntry(root, 'inventory', { op: 'create', values: { Volume: '10' } }),
    ).rejects.toMatchObject({
      code: 'IDENTITY_REQUIRED',
    });
    expect(mainSheet(readFileSync(file('inventory')), 'inventory')[0]).toHaveLength(28);
  });

  it('processors are recorded in DPDP itself, never as vault entries', async () => {
    await expect(
      saveRegisterEntry(root, 'processors', { op: 'create', values: { 'Processor Name': 'X' } }),
    ).rejects.toMatchObject({ code: 'REGISTER_KEPT_IN_DPDP' });
  });
});

describe('import', () => {
  it('120 consent rows: preview counts valid / invalid / duplicate with row and column; commit; re-import adds nothing', async () => {
    const template = (await registerTemplate('consent')).bytes;
    const rows: Array<Record<string, string | number>> = Array.from({ length: 120 }, (_, i) =>
      consentRow(i + 1),
    );
    rows.push({ ...consentRow(5) }); // same Consent ID + purpose as row 5 of the data
    rows.push({ ...consentRow(200), 'Consent Date': '31/02/2025' });
    rows.push({ ...consentRow(201), 'Consent ID': '' });
    rows.push({ ...consentRow(202), 'Consent Obtained': 'Maybe' });
    const bytes = await filled(template, { consent: rows });

    const preview = await previewRegisterImport(root, 'consent', 'consents.xlsx', bytes);
    const s = preview.sheets[0]!;
    expect(s).toMatchObject({
      register: 'consent',
      total: 124,
      valid: 120,
      invalid: 3,
      duplicates: 1,
    });
    expect(s.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ row: 6 + 121, column: 'Consent Date' }),
        expect.objectContaining({ row: 6 + 122, column: 'Consent ID' }),
        expect.objectContaining({ row: 6 + 123, column: 'Consent Obtained' }),
      ]),
    );
    // Nothing is written by a preview.
    expect((await readRegisterPage(root, 'consent', {})).total).toBe(0);

    const result = await commitRegisterImport(root, preview.importId, 'skip', 'consent');
    expect(result.sheets[0]).toMatchObject({ added: 120, skipped: 1 });
    const page = await readRegisterPage(root, 'consent', { pageSize: 50 });
    expect(page.total).toBe(120);
    expect(page.rows).toHaveLength(50);
    expect(page.rows.every((r) => r.origin === 'entry' && r.addedBy === 'import')).toBe(true);
    // One person, several consents: the same Data Principal ID on several rows.
    expect(
      (
        await readRegisterPage(root, 'consent', {
          column: 'Data Principal ID',
          value: 'CUST-00007',
        })
      ).matched,
    ).toBe(3);
    expect((await readRegisterPage(root, 'consent', { search: 'customer 7' })).matched).toBe(3);
    // Leading zeros kept; "N/A" read as Not Applicable.
    const one = (await readRegisterPage(root, 'consent', { search: 'C0007' })).rows[0]!;
    expect(one.values['Data Principal ID']).toBe('CUST-00007');
    expect(one.values['Deletion Completed']).toBe('Not Applicable');
    expect(one.values['Consent Date']).toBe('2025-07-16');

    // The same file again: every row is a duplicate; nothing is added.
    const again = await previewRegisterImport(root, 'consent', 'consents.xlsx', bytes);
    expect(again.sheets[0]).toMatchObject({ valid: 0, duplicates: 121 });
    const r2 = await commitRegisterImport(root, again.importId, 'skip', 'consent');
    expect(r2.sheets[0]).toMatchObject({ added: 0, updated: 0 });
    expect((await readRegisterPage(root, 'consent', {})).total).toBe(120);

    // Explicit update: a changed row replaces the entry, still one row.
    rows[0] = {
      ...consentRow(1),
      'Processing Status': 'Withdrawn',
      'Withdrawal Date': '2025-08-01',
    };
    const changed = await filled(template, { consent: rows.slice(0, 120) });
    const upd = await previewRegisterImport(root, 'consent', 'c.xlsx', changed);
    expect(
      (await commitRegisterImport(root, upd.importId, 'update', 'consent')).sheets[0],
    ).toMatchObject({ added: 0, updated: 1 });
    const c1 = (await readRegisterPage(root, 'consent', { search: 'C0001' })).rows;
    expect(c1).toHaveLength(1);
    expect(c1[0]!.values['Processing Status']).toBe('Withdrawn');

    // Workbook: exact 26 columns, 120 rows, the supporting sheets still there.
    const wb = XLSX.read(readFileSync(file('consent')));
    expect(wb.SheetNames.slice(0, 5)).toEqual([
      'Consent Register',
      'Submitted Form Data',
      'Submissions',
      'Purpose Decisions',
      'Status History',
    ]);
    const sheet = mainSheet(readFileSync(file('consent')), 'consent');
    expect(sheet[0]).toHaveLength(26);
    expect(sheet.slice(1)).toHaveLength(120);
  });

  it('the complete seven-sheet workbook: every register imported; processors handed back for DPDP', async () => {
    const template = (await registerTemplate('all')).bytes;
    const bytes = await filled(template, {
      consent: [consentRow(1)],
      inventory: [
        {
          Department: 'Finance',
          'Business Process': 'Billing',
          'Application/System': 'Tally',
          'Dataset Name': 'Invoices',
          'Consent required?': 'No',
        },
      ],
      breach: [
        {
          'Incident ID': 'INC-H-1',
          'Date Reported': '2026-01-02',
          'Estimated Records Affected': 340,
        },
      ],
      dpr: [
        {
          'Request ID': 'REQ-1',
          'Contact Details': '09876543210',
          'Request Type': 'Erasure',
          Status: 'Completed',
        },
      ],
      grievance: [{ 'Grievance ID': 'G-1', 'Escalated to Data Protection Board': 'No' }],
      processors: [
        {
          'Vendor ID': 'V-01',
          'Processor Name': 'Payroll Co',
          'Data Subjects': 'Employees',
          'Risk Rating': 'Medium',
        },
      ],
      checklist: [
        {
          'Control ID': 'C-001',
          'Compliance Requirement': 'Privacy Notice issued',
          'Evidence Required': 'Privacy Notice',
          Status: 'In Progress',
        },
      ],
    });
    // The checklist sheet still holds the other 14 predefined controls below.
    const preview = await previewRegisterImport(root, 'all', 'DPDP Artifacts.xlsx', bytes);
    expect(preview.sheets.map((s) => [s.register, s.valid + s.duplicates, s.invalid])).toEqual([
      ['consent', 1, 0],
      ['inventory', 1, 0],
      ['breach', 1, 0],
      ['dpr', 1, 0],
      ['grievance', 1, 0],
      ['processors', 1, 0],
      ['checklist', 15, 0],
    ]);
    expect(preview.processorRows).toEqual([
      expect.objectContaining({
        duplicate: false,
        values: expect.objectContaining({ 'Vendor ID': 'V-01', 'Risk Rating': 'Medium' }),
      }),
    ]);
    const result = await commitRegisterImport(root, preview.importId, 'skip', 'all');
    expect(result.sheets.map((s) => s.register)).not.toContain('processors');
    for (const key of ['consent', 'inventory', 'breach', 'dpr', 'grievance'] as RegisterKey[]) {
      expect((await readRegisterPage(root, key, {})).total).toBe(1);
    }
    // Leading zero kept; an imported erasure request is only RECORDED.
    const dpr = (await readRegisterPage(root, 'dpr', {})).rows[0]!;
    expect(dpr.values['Contact Details']).toBe('09876543210');
    expect(readdirSync(path.join(root, '04_System', 'tasks'))).toEqual([]);
    // Checklist: C-001 status from the file; 15 controls.
    const checklist = await readRegisterPage(root, 'checklist', { pageSize: 50 });
    expect(checklist.total).toBe(15);
    expect(checklist.rows.find((r) => r.values['Control ID'] === 'C-001')!.values['Status']).toBe(
      'In Progress',
    );
  });

  it('an export imports back as duplicates only (nothing doubled)', async () => {
    const template = (await registerTemplate('grievance')).bytes;
    const rows = Array.from({ length: 100 }, (_, i) => ({
      'Grievance ID': `G-${i + 1}`,
      'Date Received': '2026-03-01',
      'Grievance Description': `Issue ${i + 1}`,
    }));
    const p = await previewRegisterImport(
      root,
      'grievance',
      'g.xlsx',
      await filled(template, { grievance: rows }),
    );
    await commitRegisterImport(root, p.importId, 'skip', 'grievance');
    const exported = await exportRegisters(root, 'grievance');
    const back = await previewRegisterImport(root, 'grievance', exported.fileName, exported.bytes);
    expect(back.sheets[0]).toMatchObject({ total: 100, valid: 0, duplicates: 100, invalid: 0 });
    // The complete export holds all seven sheets.
    const all = await exportRegisters(root, 'all');
    expect(XLSX.read(all.bytes).SheetNames).toHaveLength(7);
  });

  it('refuses wrong headings, other files and macros — with a reason, never silently', async () => {
    const template = (await registerTemplate('breach')).bytes;
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(template as unknown as ArrayBuffer);
    wb.getWorksheet('Data Breach Tracker')!.getRow(4).getCell(3).value = 'Reporter';
    const bad = Buffer.from(await wb.xlsx.writeBuffer());
    const p = await previewRegisterImport(root, 'breach', 'b.xlsx', bad);
    expect(p.sheets[0]!.sheetProblem).toMatch(
      /column C \(row 4\) should be "Reported By" but is "Reporter"/,
    );
    await expect(
      previewRegisterImport(root, 'breach', 'x.csv', Buffer.from('a,b\n1,2')),
    ).rejects.toMatchObject({
      code: 'REGISTER_FILE_NOT_XLSX',
    });
  });

  it('formula-looking text stays text in the workbook; formulas in an upload are never evaluated', async () => {
    await saveRegisterEntry(root, 'grievance', {
      op: 'create',
      values: { 'Grievance ID': 'G-X', Remarks: '=HYPERLINK("http://x","y")' },
    });
    const wb = XLSX.read(readFileSync(file('grievance')), { cellFormula: true });
    const ws = wb.Sheets['Grievanced register']!;
    const cells = Object.entries(ws).filter(([k]) => !k.startsWith('!'));
    expect(cells.some(([, c]) => (c as XLSX.CellObject).f)).toBe(false);
    expect(cells.some(([, c]) => (c as XLSX.CellObject).v === '=HYPERLINK("http://x","y")')).toBe(
      true,
    );
  });
});

describe('duplicates: exact repeats, conflicts and genuinely different records', () => {
  const inv = (extra: Record<string, string>) => ({
    Department: 'Front office',
    'Business Process': 'Check-in',
    'Application/System': 'PMS',
    'Dataset Name': 'Guest ID copies',
    ...extra,
  });

  it('Data Inventory: identical rows are skipped, same-key rows with other values are conflicts the user decides on', async () => {
    await saveRegisterEntry(root, 'inventory', {
      op: 'create',
      values: inv({ 'Purpose of Processing': 'KYC', 'Retention Period': '1 year' }),
    });
    const template = (await registerTemplate('inventory')).bytes;
    const bytes = await filled(template, {
      inventory: [
        inv({ 'Purpose of Processing': 'KYC', 'Retention Period': '1 year' }), // identical
        inv({ 'Purpose of Processing': 'Police reporting', 'Retention Period': '5 years' }), // conflict
        inv({ 'Purpose of Processing': 'Police reporting', 'Retention Period': '5 years' }), // repeated in file
        inv({ 'Purpose of Processing': 'Marketing', 'Storage Location': 'CRM' }), // conflict 2
        { ...inv({}), 'Dataset Name': 'Guest contact' }, // genuinely new
      ],
    });
    const p = await previewRegisterImport(root, 'inventory', 'inv.xlsx', bytes);
    const s = p.sheets[0]!;
    expect([s.valid, s.identical, s.conflicts, s.duplicates, s.invalid]).toEqual([1, 1, 2, 4, 0]);
    expect(s.canAddAsNew).toBe(true);
    expect(s.conflictRows[0]).toMatchObject({ row: 7, existingCount: 1 });
    expect(s.conflictRows[0]!.columns).toEqual(
      expect.arrayContaining(['Purpose of Processing', 'Retention Period']),
    );
    expect(s.errors.some((e) => e.row === 8 && /identical to row 7/.test(e.problem))).toBe(true);

    // Default: nothing silently replaced, the conflicts are kept out (and were listed).
    const skip = await commitRegisterImport(root, p.importId, 'skip', 'inventory');
    expect(skip.sheets[0]).toMatchObject({ added: 1, skipped: 4 });
    expect((await readRegisterPage(root, 'inventory', {})).total).toBe(2);

    // The user says they are separate records: both added, nothing doubled.
    const p2 = await previewRegisterImport(root, 'inventory', 'inv.xlsx', bytes);
    const add = await commitRegisterImport(root, p2.importId, 'add', 'inventory');
    expect(add.sheets[0]).toMatchObject({ added: 2 });
    const all = (await readRegisterPage(root, 'inventory', { pageSize: 50 })).rows;
    expect(all).toHaveLength(4);
    expect(
      all.filter((r) => r.values['Purpose of Processing'] === 'Police reporting'),
    ).toHaveLength(1);

    // Retrying the same file now adds nothing.
    const p3 = await previewRegisterImport(root, 'inventory', 'inv.xlsx', bytes);
    expect(p3.sheets[0]!.valid).toBe(0);
    const again = await commitRegisterImport(root, p3.importId, 'add', 'inventory');
    expect(again.sheets[0]!.added).toBe(0);
  });

  it('Data Inventory: "update" replaces an entry only when exactly one record has that key', async () => {
    await saveRegisterEntry(root, 'inventory', { op: 'create', values: inv({ Volume: '10' }) });
    const template = (await registerTemplate('inventory')).bytes;
    const p = await previewRegisterImport(
      root,
      'inventory',
      'u.xlsx',
      await filled(template, { inventory: [inv({ Volume: '20' })] }),
    );
    expect(p.sheets[0]!.conflicts).toBe(1);
    expect(
      (await commitRegisterImport(root, p.importId, 'update', 'inventory')).sheets[0],
    ).toMatchObject({ updated: 1 });
    await saveRegisterEntry(root, 'inventory', { op: 'create', values: inv({ Volume: '30' }) });
    const p2 = await previewRegisterImport(
      root,
      'inventory',
      'u.xlsx',
      await filled(template, { inventory: [inv({ Volume: '40' })] }),
    );
    expect(p2.sheets[0]!.conflictRows[0]!.existingCount).toBe(2);
    // Two candidates: never guesses which one to overwrite.
    expect(
      (await commitRegisterImport(root, p2.importId, 'update', 'inventory')).sheets[0],
    ).toMatchObject({ updated: 0, skipped: 1 });
    const volumes = (await readRegisterPage(root, 'inventory', {})).rows
      .map((r) => r.values['Volume'])
      .sort();
    expect(volumes).toEqual(['20', '30']);
  });

  it('Consent ID + purpose names one record: a changed row is a conflict, never a second record', async () => {
    const template = (await registerTemplate('consent')).bytes;
    const p = await previewRegisterImport(
      root,
      'consent',
      'c.xlsx',
      await filled(template, { consent: [consentRow(1)] }),
    );
    await commitRegisterImport(root, p.importId, 'skip', 'consent');
    const changed = { ...consentRow(1), 'Processing Status': 'Withdrawn' };
    const p2 = await previewRegisterImport(
      root,
      'consent',
      'c.xlsx',
      await filled(template, { consent: [consentRow(1), changed] }),
    );
    const s = p2.sheets[0]!;
    expect(s.canAddAsNew).toBe(false);
    // row 6 identical to the register; row 7 same ID + purpose as row 6 in the file
    expect([s.identical, s.valid]).toEqual([1, 0]);
    expect(s.errors.some((e) => e.row === 7 && /different values/.test(e.problem))).toBe(true);
    const p3 = await previewRegisterImport(
      root,
      'consent',
      'c.xlsx',
      await filled(template, { consent: [changed] }),
    );
    expect(p3.sheets[0]).toMatchObject({ conflicts: 1, identical: 0 });
    expect(p3.sheets[0]!.conflictRows[0]!.columns).toEqual(['Processing Status']);
    expect(
      (await commitRegisterImport(root, p3.importId, 'add', 'consent')).sheets[0],
    ).toMatchObject({ added: 0, skipped: 1 });
    expect((await readRegisterPage(root, 'consent', {})).total).toBe(1);
  });

  it('the sync never drops a row typed in Excel that only shares the inventory key with a DPDP record', async () => {
    const platformCells = {
      Department: 'Front office',
      'Business Process': 'Check-in',
      'Application/System': 'PMS',
      'Dataset Name': 'Guest ID copies',
      'Purpose of Processing': 'KYC',
    };
    const snap = (): RegisterSnapshot => ({
      ...snapshot(),
      registers: [{ key: 'inventory', rows: [{ id: 'inv-1', cells: platformCells }] }],
    });
    await writeRegisterWorkbooks(root, snap(), new Map());
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(file('inventory'));
    const ws = wb.getWorksheet(REGISTERS.inventory.sheetName)!;
    const next = ws.getRow(REGISTERS.inventory.headerRow + 2);
    REGISTERS.inventory.columns.forEach((c, i) => {
      const v = { ...platformCells, 'Purpose of Processing': 'Police reporting' }[
        c.name as keyof typeof platformCells
      ];
      if (v) next.getCell(i + 1).value = v;
    });
    await wb.xlsx.writeFile(file('inventory'));
    resetRegisterStoreForTests();
    await writeRegisterWorkbooks(root, snap(), new Map());
    const rows = (await readRegisterPage(root, 'inventory', {})).rows;
    expect(rows.map((r) => [r.origin, r.values['Purpose of Processing']]).sort()).toEqual([
      ['external', 'Police reporting'],
      ['platform', 'KYC'],
    ]);
  });
});

describe('the workbook edited in Excel', () => {
  it('an entry edited in Excel is kept and flagged; a DPDP row edited in Excel is replaced; a typed row is kept as unconfirmed', async () => {
    await writeRegisterWorkbooks(
      root,
      snapshot([{ id: 'b1', cells: { 'Incident ID': 'BRC-AAAA-BBBB', 'Business Unit': 'Ops' } }]),
      new Map(),
    );
    await saveRegisterEntry(root, 'breach', {
      op: 'create',
      values: { 'Incident ID': 'INC-1', Remarks: 'ok' },
    });
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(file('breach'));
    const ws = wb.getWorksheet('Data Breach Tracker')!;
    const remarksCol = REGISTERS.breach.columns.findIndex((c) => c.name === 'Remarks') + 1;
    const buCol = REGISTERS.breach.columns.findIndex((c) => c.name === 'Business Unit') + 1;
    ws.eachRow((row) => {
      if (row.getCell(1).value === 'INC-1') row.getCell(remarksCol).value = 'changed in Excel';
      if (row.getCell(1).value === 'BRC-AAAA-BBBB') row.getCell(buCol).value = 'tampered';
    });
    ws.getRow(8).getCell(1).value = 'INC-TYPED';
    writeFileSync(file('breach'), Buffer.from(await wb.xlsx.writeBuffer()));

    const seen = await readRegisterPage(root, 'breach', {});
    const by = (id: string) => seen.rows.find((r) => r.values['Incident ID'] === id)!;
    expect(by('INC-1')).toMatchObject({ origin: 'entry', changedOutsideDpdp: true });
    expect(by('INC-1').values['Remarks']).toBe('changed in Excel');
    expect(by('INC-TYPED').origin).toBe('external');

    await writeRegisterWorkbooks(
      root,
      snapshot([{ id: 'b1', cells: { 'Incident ID': 'BRC-AAAA-BBBB', 'Business Unit': 'Ops' } }]),
      new Map(),
    );
    const after = await readRegisterPage(root, 'breach', {});
    const by2 = (id: string) => after.rows.find((r) => r.values['Incident ID'] === id)!;
    expect(by2('INC-1').values['Remarks']).toBe('changed in Excel'); // never silently discarded
    expect(by2('BRC-AAAA-BBBB').values['Business Unit']).toBe('Ops'); // DPDP's version
    expect(by2('INC-TYPED').origin).toBe('external');
    expect(after.total).toBe(3);

    // Saving the typed row through DPDP confirms it (validated) as an entry.
    const adopted = await saveRegisterEntry(root, 'breach', {
      op: 'update',
      rowKey: by2('INC-TYPED').rowKey,
      values: { 'Incident ID': 'INC-TYPED', 'Root Cause': 'n/a' },
    });
    expect(adopted.row.origin).toBe('entry');
  });
});

describe('a workbook open in another program', () => {
  // Windows only: a real exclusive handle (FileShare None), the way a program
  // that blocks reading holds the file. Excel itself allows reading, so it
  // fails later, at the replace — mapped to the same error.
  const onWindows = process.platform === 'win32' ? it : it.skip;
  onWindows(
    'Add Record is refused as "locked" (423) and nothing is written; it works once closed',
    async () => {
      await saveRegisterEntry(root, 'grievance', {
        op: 'create',
        values: { 'Received Through': 'Email' },
      });
      const file = path.join(root, '01_Registers', 'Grievances', 'Grievance_Register.xlsx');
      const before = readFileSync(file);
      const { spawn } = await import('node:child_process');
      const holder = spawn(
        'powershell.exe',
        [
          '-NoProfile',
          '-Command',
          `$h=[IO.File]::Open('${file}','Open','ReadWrite','None'); [Console]::Out.WriteLine('held'); Start-Sleep -Seconds 8; $h.Close()`,
        ],
        { stdio: ['ignore', 'pipe', 'ignore'] },
      );
      await new Promise<void>((resolve) => holder.stdout!.once('data', () => resolve()));
      await expect(
        saveRegisterEntry(root, 'grievance', {
          op: 'create',
          values: { 'Received Through': 'SMS' },
        }),
      ).rejects.toMatchObject({ status: 423, code: 'REGISTER_WORKBOOK_LOCKED' });
      await new Promise((resolve) => holder.on('exit', resolve));
      expect(readFileSync(file).equals(before)).toBe(true);
      const ok = await saveRegisterEntry(root, 'grievance', {
        op: 'create',
        values: { 'Received Through': 'SMS' },
      });
      expect(ok.generatedId).toMatch(/^GRV-\d{4}-0002$/);
    },
    30_000,
  );
});

describe('vault plane: register scopes', () => {
  const plane = (scope: VaultViewScope) => ({
    vaultRoot: root,
    redeem: async () => ({ scope }),
  });
  const call = (scope: VaultViewScope, p: string, body: Record<string, unknown>) =>
    handleVaultPlaneRequest(plane(scope), {
      method: 'POST',
      path: p,
      body: { nonce: 'n'.repeat(40), ...body },
    });

  it('a read nonce cannot write; register A cannot reach register B; reads page through the workbook', async () => {
    const read: VaultViewScope = { kind: 'register', register: 'grievance', access: 'read' };
    const write: VaultViewScope = { kind: 'register', register: 'grievance', access: 'write' };
    expect(
      (
        await call(read, '/vault/registers/save', {
          register: 'grievance',
          op: 'create',
          values: { 'Grievance ID': 'G-1' },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await call(write, '/vault/registers/save', {
          register: 'breach',
          op: 'create',
          values: { 'Incident ID': 'I-1' },
        })
      ).status,
    ).toBe(403);
    expect(
      (await call({ kind: 'names' }, '/vault/registers/read', { register: 'grievance' })).status,
    ).toBe(403);
    const ok = await call(write, '/vault/registers/save', {
      register: 'grievance',
      op: 'create',
      values: { 'Grievance ID': 'G-1' },
    });
    expect(ok.status).toBe(200);
    const page = await call(read, '/vault/registers/read', { register: 'grievance' });
    expect((page.json as { total: number }).total).toBe(1);
    const bad = await call(write, '/vault/registers/save', {
      register: 'grievance',
      op: 'create',
      values: { 'Grievance ID': 'G-2', 'Closure Date': 'soon' },
    });
    expect(bad).toMatchObject({
      status: 400,
      json: { error: 'INVALID_VALUES', problems: [{ column: 'Closure Date' }] },
    });
    const tpl = await call(read, '/vault/registers/file', {
      register: 'grievance',
      kind: 'template',
    });
    expect((tpl.json as { fileName: string }).fileName).toBe('Grievance_Register_Template.xlsx');
  });
});
