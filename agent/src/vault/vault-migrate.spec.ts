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
import type { VaultTask } from '@dpdp/shared';
import { workbookPath } from './consent-workbook';
import { applyLegacyErasure } from './vault-legacy';
import { migrateLegacyVault, rollbackMigration } from './vault-migrate';
import { readEventLines } from './vault-store';
import { writeVaultSubmission } from './vault-submission';
import { applyVaultTask } from './vault-tasks';
import { readVaultRecordView } from './vault-view';
import {
  hotelRecord,
  PDF,
  PNG,
  P_MKT,
  readSheet,
  writeLegacyVaultSubmission,
} from './vault-test-support';

const TASK_ID = '2a2b2c2d-3e3f-4a4b-8c8d-9e9fa0a1a2a3';

/** path -> sha256 of every file under dir. */
function tree(dir: string, base = dir): Record<string, string> {
  if (!existsSync(dir)) return {};
  const out: Record<string, string> = {};
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) Object.assign(out, tree(p, base));
    else out[path.relative(base, p)] = createHash('sha256').update(readFileSync(p)).digest('hex');
  }
  return out;
}

let root: string;
const customers = () => path.join(root, '01_Registers', 'Consent', 'Customers');

/** An old-format vault: A (all purposes), B (marketing declined), C (consent-only, erased by the old Gateway),
 *  an old task result, the previous build's register workbook and a user export in 05_exports. */
async function legacyVault(): Promise<void> {
  await writeLegacyVaultSubmission(root, hotelRecord('CR-7K3M9QXA'));
  await writeLegacyVaultSubmission(
    root,
    hotelRecord('CR-7K3M9QXB', {
      marketing: false,
      name: 'Ravi Kumar',
      contact: 'ravi@example.com',
      subjectKey: 'b'.repeat(64),
      localReference: 'FOLIO-2001',
    }),
  );
  const c = hotelRecord('CR-7K3M9QXC', { name: 'Meera Shah', subjectKey: 'c'.repeat(64) });
  c.purposes = [
    {
      ...c.purposes[1]!,
      fields: [
        { fieldId: 'n', label: 'Full name', textValue: 'Meera Shah' },
        ...c.purposes[1]!.fields,
      ],
    },
  ];
  await writeLegacyVaultSubmission(root, c);
  const erase: VaultTask = {
    id: TASK_ID,
    kind: 'ERASURE',
    subjectKey: 'c'.repeat(64),
    purposeId: null,
    consentEventId: null,
    requestReference: 'DPR-1',
    requestedAt: '2026-12-02T00:00:00.000Z',
  };
  await applyLegacyErasure(root, erase, '2026-12-02T00:00:01.000Z');
  mkdirSync(path.join(root, '04_requests_and_breaches', 'tasks'), { recursive: true });
  writeFileSync(
    path.join(root, '04_requests_and_breaches', 'tasks', `${TASK_ID}.json`),
    JSON.stringify({
      taskId: TASK_ID,
      outcome: {
        status: 'COMPLETED',
        holdReason: null,
        retainUntil: null,
        recordsMatched: 1,
        purposesErased: 1,
        purposesHeld: 0,
        filesRemoved: 2,
      },
    }),
  );
  writeFileSync(path.join(root, '05_exports', 'Consent_Register.xlsx'), 'previous build copy');
  writeFileSync(path.join(root, '05_exports', 'Data_Breach_Tracker.xlsx'), 'previous build copy');
  writeFileSync(
    path.join(root, '05_exports', 'consent_register_20261201-100000.csv'),
    'a user export',
  );
}

beforeEach(async () => {
  root = path.join(mkdtempSync(path.join(tmpdir(), 'vault-migrate-')), 'DPDP_Vault');
  await legacyVault();
});
afterEach(() => rmSync(path.dirname(root), { recursive: true, force: true }));

describe('migration from the old layout', () => {
  it('copies every record into the workbook + customer folders, verifies it, and leaves the old layout untouched', async () => {
    const before = tree(root);
    const r = await migrateLegacyVault(root, { now: new Date('2026-12-10T12:00:00Z') });
    expect(r).toMatchObject({
      legacyFound: true,
      receipts: 3,
      unreadableReceipts: 0,
      migrated: 3,
      alreadyMigrated: 0,
      filesCopied: 3, // A: ID + card, B: ID; C's were erased
      filesVerified: 3,
      tasksCopied: 1,
      problems: [],
      retired: false,
    });
    expect(r.valuesVerified).toBe(r.answersCopied);
    // Non-destructive: every old file is byte-for-byte as it was.
    const after = tree(root);
    for (const [f, h] of Object.entries(before)) expect(`${f} ${after[f]}`).toBe(`${f} ${h}`);

    expect(readdirSync(customers()).sort()).toEqual([
      'Asha_Verma__CR-7K3M9QXA',
      'CR-7K3M9QXC',
      'Ravi_Kumar__CR-7K3M9QXB',
    ]);
    const a = path.join(customers(), 'Asha_Verma__CR-7K3M9QXA');
    expect(readdirSync(a).sort()).toEqual([
      'Consent_Receipt.pdf',
      'marketing_optin__Membership_card.pdf',
      'stay_billing__ID_proof.png',
    ]);
    expect(readFileSync(path.join(a, 'stay_billing__ID_proof.png')).equals(PNG)).toBe(true);
    expect(readFileSync(path.join(a, 'marketing_optin__Membership_card.pdf')).equals(PDF)).toBe(
      true,
    );

    const subs = await readSheet(workbookPath(root), 'Submissions');
    expect(
      subs.map((s) => [s['Consent ID'], s['Data Principal Name'], s['Record Status']]),
    ).toEqual([
      ['CR-7K3M9QXA', 'Asha Verma', 'ACTIVE'],
      ['CR-7K3M9QXB', 'Ravi Kumar', 'ACTIVE'],
      ['CR-7K3M9QXC', '', 'ERASED'], // erased before the migration: no name carried over
    ]);
    const answers = await readSheet(workbookPath(root), 'Submitted Form Data');
    expect(
      answers.find((x) => x['Consent ID'] === 'CR-7K3M9QXA' && x['Field Name'] === 'Address'),
    ).toMatchObject({ 'Submitted Value': '12 Beach Road, Goa', 'Field ID': 'f-addr' });
    expect(
      answers
        .filter((x) => x['Consent ID'] === 'CR-7K3M9QXC')
        .every((x) => x.Status === 'ERASED' && x['Submitted Value'] === ''),
    ).toBe(true);
    const decisions = await readSheet(workbookPath(root), 'Purpose Decisions');
    expect(
      decisions.find((d) => d['Consent ID'] === 'CR-7K3M9QXB' && d['Purpose ID'] === P_MKT),
    ).toMatchObject({ Outcome: 'NOT_GRANTED' });
    expect(
      (await readSheet(workbookPath(root), 'Status History')).some(
        (h) => h['Consent ID'] === 'CR-7K3M9QXC' && h.Status === 'ERASED',
      ),
    ).toBe(true);

    expect(readdirSync(path.join(root, '04_System', 'notices'))).toHaveLength(2);
    expect((await readEventLines(root)).filter((e) => e.status === 'GRANTED')).toHaveLength(2);
  });

  it('View Details reads the migrated record from the workbook (values + byte-identical document)', async () => {
    await migrateLegacyVault(root);
    const view = await readVaultRecordView(root, 'CR-7K3M9QXA');
    expect(view).toMatchObject({
      customerName: 'Asha Verma',
      localReference: 'FOLIO-1042',
      form: { name: 'Guest Check-In & Offers' },
    });
    const stay = view!.purposes.find((p) => p.purposeKey === 'stay_billing')!;
    expect(stay.values).toEqual([
      { label: 'Full name', value: 'Asha Verma' },
      { label: 'Address', value: '12 Beach Road, Goa' },
    ]);
    expect(Buffer.from(stay.files[0]!.contentBase64!, 'base64').equals(PNG)).toBe(true);
    expect(stay.files[0]!.originalFilename).toBe('aadhaar front.png');
  });

  it('is safe to rerun: no duplicate rows, folders, documents or events', async () => {
    await migrateLegacyVault(root);
    const wbBefore = readFileSync(workbookPath(root));
    const customersBefore = tree(customers());
    const again = await migrateLegacyVault(root);
    expect(again).toMatchObject({
      migrated: 0,
      alreadyMigrated: 3,
      filesCopied: 0,
      filesVerified: 3,
      eventLinesCopied: 0,
      problems: [],
    });
    expect(readFileSync(workbookPath(root)).equals(wbBefore)).toBe(true);
    expect(tree(customers())).toEqual(customersBefore);
  });

  it('new submissions after the migration sit next to the migrated ones; an old task result is honoured', async () => {
    await migrateLegacyVault(root);
    await writeVaultSubmission(
      root,
      hotelRecord('CR-7K3M9QXD', { name: 'Kiran Rao', subjectKey: 'd'.repeat(64) }),
    );
    expect(
      (await readSheet(workbookPath(root), 'Submissions')).map((s) => s['Consent ID']),
    ).toEqual(['CR-7K3M9QXA', 'CR-7K3M9QXB', 'CR-7K3M9QXC', 'CR-7K3M9QXD']);
    const retried = await applyVaultTask(root, {
      id: TASK_ID,
      kind: 'ERASURE',
      subjectKey: 'c'.repeat(64),
      purposeId: null,
      consentEventId: null,
      requestReference: 'DPR-1',
      requestedAt: '2026-12-02T00:00:00.000Z',
    });
    expect(retried).toMatchObject({ alreadyDone: true, filesRemoved: 2 });
  });

  it('retire moves the old folders into a rollback archive only after a clean verification', async () => {
    const r = await migrateLegacyVault(root, {
      retire: true,
      now: new Date(2026, 11, 10, 12, 0, 0),
    });
    expect(r).toMatchObject({
      retired: true,
      archive: 'Pre_Migration_20261210-120000',
      problems: [],
    });
    expect(readdirSync(root).sort()).toEqual([
      '01_Registers',
      '02_Exports',
      '03_Backups',
      '04_System',
      '05_exports',
    ]);
    // Only the user's own export stays in 05_exports; the old register copies are archived.
    expect(readdirSync(path.join(root, '05_exports'))).toEqual([
      'consent_register_20261201-100000.csv',
    ]);
    const archive = path.join(root, '03_Backups', r.archive!);
    expect(readdirSync(archive).sort()).toEqual([
      '01_consent_records',
      '02_notices',
      '03_purpose_records',
      '04_requests_and_breaches',
      '05_exports',
    ]);
    expect((await readVaultRecordView(root, 'CR-7K3M9QXB'))?.customerName).toBe('Ravi Kumar');
    // Retiring twice is harmless.
    expect(await migrateLegacyVault(root, { retire: true })).toMatchObject({ legacyFound: false });
  });

  it('a damaged old document is reported and blocks retirement (nothing is moved)', async () => {
    const folder = path.join(root, '03_purpose_records', 'stay_billing', 'Asha_Verma__CR-7K3M9QXA');
    const png = readdirSync(folder).find((f) => f.endsWith('.png'))!;
    writeFileSync(path.join(folder, png), Buffer.from('tampered'));
    const r = await migrateLegacyVault(root, { retire: true });
    expect(r.problems).toEqual(
      expect.arrayContaining([
        'FILE_HASH_MISMATCH CR-7K3M9QXA stay_billing',
        'NOT_RETIRED_BECAUSE_OF_PROBLEMS',
      ]),
    );
    expect(r.retired).toBe(false);
    expect(existsSync(path.join(root, '01_consent_records'))).toBe(true);
    expect(statSync(path.join(root, '03_purpose_records')).isDirectory()).toBe(true);
  });

  it('rollback puts the archived folders back (the new workbook stays)', async () => {
    const r = await migrateLegacyVault(root, { retire: true });
    const back = await rollbackMigration(root);
    expect(back.archive).toBe(r.archive);
    expect(back.restored).toEqual(
      expect.arrayContaining([
        '01_consent_records',
        '03_purpose_records',
        '05_exports/Consent_Register.xlsx',
      ]),
    );
    expect(existsSync(path.join(root, '01_consent_records', 'receipts', 'CR-7K3M9QXA.json'))).toBe(
      true,
    );
    expect(existsSync(workbookPath(root))).toBe(true);
  });

  it('the migration log holds counts and references only — no value', async () => {
    await migrateLegacyVault(root);
    const log = readFileSync(path.join(root, '04_System', 'migration-log.jsonl'), 'utf8');
    for (const secret of ['Asha', 'Ravi', 'Beach Road', '9876543210', 'WhatsApp'])
      expect(log.includes(secret)).toBe(false);
  });

  it('a vault already in the new layout is left alone', async () => {
    rmSync(root, { recursive: true });
    await writeVaultSubmission(root, hotelRecord('CR-7K3M9QXA'));
    expect(await migrateLegacyVault(root)).toMatchObject({ legacyFound: false, migrated: 0 });
  });
});
