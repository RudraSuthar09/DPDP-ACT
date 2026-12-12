import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { RegisterSnapshot, VaultSubmissionRecord, VaultTask } from '@dpdp/shared';
import { workbookPath } from './consent-workbook';
import { exportRegister, exportSubject, registerRows } from './vault-export';
import { migrateLegacyVault } from './vault-migrate';
import { writeRegisterWorkbooks } from './vault-registers';
import { customerNameOf, personFolderName, readEventLines } from './vault-store';
import { writeVaultSubmission } from './vault-submission';
import { applyVaultTask } from './vault-tasks';
import { archiveIo } from './vault-legacy';
import { readVaultRecordView } from './vault-view';
import {
  hotelRecord,
  P_MKT,
  P_STAY,
  readSheet,
  writeLegacyVaultSubmission,
} from './vault-test-support';

const SUBJECT = 'a'.repeat(64);
const T1 = '0f1e2d3c-4b5a-4968-8776-655443322110';
const T2 = '1f1e2d3c-4b5a-4968-8776-655443322111';

function task(kind: VaultTask['kind'], overrides: Partial<VaultTask> = {}): VaultTask {
  return {
    id: T1,
    kind,
    subjectKey: SUBJECT,
    purposeId: kind === 'WITHDRAWAL' ? P_MKT : null,
    consentEventId: kind === 'WITHDRAWAL' ? '88888888-8888-4888-8888-888888888888' : null,
    requestReference: kind === 'ERASURE' ? 'DPR-2026-0001' : null,
    requestedAt: '2026-12-05T08:00:00.000Z',
    ...overrides,
  };
}

/** A submission that holds only a CONSENT purpose (nothing is legally held). */
function consentOnly(ref: string): VaultSubmissionRecord {
  const r = hotelRecord(ref);
  return {
    ...r,
    purposes: [
      {
        ...r.purposes[1]!,
        fields: [
          { fieldId: 'f-n', label: 'Full name', textValue: 'Asha Verma' },
          ...r.purposes[1]!.fields,
        ],
      },
    ],
  };
}

let root: string;
const customers = () => path.join(root, '01_Registers', 'Consent', 'Customers');
const answers = () => readSheet(workbookPath(root), 'Submitted Form Data');
const backups = () => readdirSync(path.join(root, '03_Backups', 'Consent'));

beforeEach(async () => {
  root = path.join(mkdtempSync(path.join(tmpdir(), 'vault-tasks-')), 'DPDP_Vault');
});
afterEach(() => rmSync(path.dirname(root), { recursive: true, force: true }));

describe('vault withdrawal & erasure tasks (Consent_Register.xlsx)', () => {
  it('WITHDRAWAL erases only that CONSENT purpose (answers + document) and logs WITHDRAWN; the statutory record is untouched', async () => {
    await writeVaultSubmission(root, hotelRecord('CR-7K3M9QXA'));
    const r = await applyVaultTask(root, task('WITHDRAWAL'), new Date('2026-12-05T08:00:01Z'));
    expect(r).toMatchObject({
      status: 'COMPLETED',
      recordsMatched: 1,
      purposesErased: 1,
      purposesHeld: 0,
      filesRemoved: 1,
      alreadyDone: false,
    });

    const a = await answers();
    const mkt = a.filter((x) => x['Purpose Key'] === 'marketing_optin');
    expect(
      mkt.every(
        (x) =>
          x.Status === 'ERASED' && x['Submitted Value'] === '' && x['Original File Name'] === '',
      ),
    ).toBe(true);
    expect(mkt.find((x) => x['Field Type'] === 'document')).toMatchObject({
      'SHA-256': expect.stringMatching(/^[0-9a-f]{64}$/),
      'Erased At': '2026-12-05T08:00:01.000Z',
    });
    expect(
      a.filter((x) => x['Purpose Key'] === 'stay_billing').every((x) => x.Status === 'ACTIVE'),
    ).toBe(true);
    expect(readdirSync(path.join(customers(), 'Asha_Verma__CR-7K3M9QXA')).sort()).toEqual([
      'Consent_Receipt.pdf',
      'stay_billing__ID_proof.png',
    ]);

    const decisions = await readSheet(workbookPath(root), 'Purpose Decisions');
    expect(decisions.map((d) => [d['Purpose Key'], d.Status])).toEqual([
      ['stay_billing', 'ACTIVE'],
      ['marketing_optin', 'ERASED'],
    ]);
    expect((await readSheet(workbookPath(root), 'Status History')).pop()).toMatchObject({
      Status: 'ERASED',
      'Task ID': T1,
    });
    expect((await readEventLines(root)).map((e) => e.status)).toEqual(['GRANTED', 'WITHDRAWN']);
    // The name stays: the guest register (statutory) is still kept.
    expect((await readSheet(workbookPath(root), 'Submissions'))[0]!['Data Principal Name']).toBe(
      'Asha Verma',
    );
  });

  it('erased values do not survive in a backup: older backups are purged and a fresh one written', async () => {
    await writeVaultSubmission(root, hotelRecord('CR-7K3M9QXA'), new Date('2026-12-01T10:00:00Z'));
    await writeVaultSubmission(
      root,
      hotelRecord('CR-7K3M9QXB', { name: 'Ravi Kumar', subjectKey: 'b'.repeat(64) }),
      new Date('2026-12-01T10:00:01Z'),
    );
    expect(backups()).toHaveLength(2);
    await applyVaultTask(root, task('WITHDRAWAL'), new Date('2026-12-05T08:00:01Z'));
    expect(backups()).toHaveLength(1);
    const backupAnswers = await readSheet(
      path.join(root, '03_Backups', 'Consent', backups()[0]!),
      'Submitted Form Data',
    );
    expect(
      backupAnswers
        .filter((x) => x['Consent ID'] === 'CR-7K3M9QXA' && x['Purpose Key'] === 'marketing_optin')
        .every((x) => x['Submitted Value'] === ''),
    ).toBe(true);
  });

  it('ERASURE erases CONSENT data, HOLDS statutory records with reason and date, and logs ERASURE_REQUESTED', async () => {
    await writeVaultSubmission(root, hotelRecord('CR-7K3M9QXA'));
    const r = await applyVaultTask(root, task('ERASURE'));
    expect(r).toMatchObject({
      status: 'HELD_BY_STATUTORY_LAW',
      holdReason: 'Guest register required by law.',
      retainUntil: expect.stringMatching(/^2032-12-01$/),
      recordsMatched: 2,
      purposesErased: 1,
      purposesHeld: 1,
    });
    const decisions = await readSheet(workbookPath(root), 'Purpose Decisions');
    expect(decisions.map((d) => [d['Purpose Key'], d.Status])).toEqual([
      ['stay_billing', 'HELD'],
      ['marketing_optin', 'ERASED'],
    ]);
    expect(
      existsSync(path.join(customers(), 'Asha_Verma__CR-7K3M9QXA', 'stay_billing__ID_proof.png')),
    ).toBe(true);
    const log = readFileSync(path.join(root, '04_System', 'consent_events.jsonl'), 'utf8');
    expect(log).toContain('"type":"ERASURE_REQUESTED"');
    expect(existsSync(path.join(root, '04_System', 'tasks', `${T1}.json`))).toBe(true);
  });

  it('when nothing is kept any more the identity goes too: name/contact/reference blanked, folder renamed to the Consent ID', async () => {
    await writeVaultSubmission(root, consentOnly('CR-7K3M9QXA'));
    expect(readdirSync(customers())).toEqual(['Asha_Verma__CR-7K3M9QXA']);
    await applyVaultTask(root, task('ERASURE'));
    expect(readdirSync(customers())).toEqual(['CR-7K3M9QXA']);
    expect(readdirSync(path.join(customers(), 'CR-7K3M9QXA'))).toEqual(['Consent_Receipt.pdf']);
    expect((await readSheet(workbookPath(root), 'Submissions'))[0]).toMatchObject({
      'Data Principal Name': '',
      Contact: '',
      'Local Reference': '',
      'Customer Folder': 'CR-7K3M9QXA',
      'Record Status': 'ERASED',
    });
    // Nothing anywhere in the workbook still says the name.
    expect(readFileSync(workbookPath(root)).includes(Buffer.from('Asha'))).toBe(false);
    // The detail view shows the tombstone, without values.
    const view = await readVaultRecordView(root, 'CR-7K3M9QXA');
    expect(view).toMatchObject({ customerName: null, contact: null });
    expect(view!.purposes[0]!.values).toEqual([]);
  });

  it('the register sync can never write an erased name back', async () => {
    await writeVaultSubmission(root, consentOnly('CR-7K3M9QXA'));
    await applyVaultTask(root, task('ERASURE'));
    const snapshot: RegisterSnapshot = {
      format: 'dpdp-register-snapshot',
      version: 1,
      generatedAt: '2026-12-05T09:00:00.000Z',
      organisationName: 'Sea View Hotel',
      registers: [
        {
          key: 'consent',
          rows: [
            {
              id: 'CR-7K3M9QXA:x',
              vaultMatch: { consentRefId: 'CR-7K3M9QXA' },
              cells: { 'Consent ID': 'CR-7K3M9QXA' },
            },
          ],
        },
        {
          key: 'grievance',
          rows: [
            { id: 'g1', vaultMatch: { subjectKey: SUBJECT }, cells: { 'Grievance ID': 'GRV-1' } },
          ],
        },
      ],
    };
    await writeRegisterWorkbooks(root, snapshot, new Map());
    const reg = await readSheet(workbookPath(root), 'Consent Register', 4);
    expect(reg[0]).toMatchObject({ 'Consent ID': 'CR-7K3M9QXA', 'Data Principal Name': '' });
    const g = await readSheet(
      path.join(root, '01_Registers', 'Grievances', 'Grievance_Register.xlsx'),
      'Grievanced register',
      3,
    );
    expect(g[0]!['Data Principal Name']).toBe('');
  });

  it('on-demand exports that contain the erased person are removed (they can be regenerated)', async () => {
    await writeVaultSubmission(root, hotelRecord('CR-7K3M9QXA'));
    await writeVaultSubmission(
      root,
      hotelRecord('CR-7K3M9QXB', { name: 'Ravi Kumar', subjectKey: 'b'.repeat(64) }),
    );
    await exportRegister(root, 'csv', new Date('2026-12-02T09:00:00'));
    const pkg = await exportSubject(
      root,
      { consentRefId: 'CR-7K3M9QXA' },
      new Date('2026-12-02T09:00:00'),
    );
    const other = await exportSubject(
      root,
      { consentRefId: 'CR-7K3M9QXB' },
      new Date('2026-12-02T09:00:00'),
    );
    await applyVaultTask(root, task('WITHDRAWAL'));
    const left = readdirSync(path.join(root, '02_Exports'));
    expect(left).toEqual([path.basename(other.folder)]);
    expect(existsSync(pkg.folder)).toBe(false);
  });

  it('is idempotent: a retried task reports the same outcome and writes nothing new', async () => {
    await writeVaultSubmission(root, hotelRecord('CR-7K3M9QXA'));
    const first = await applyVaultTask(root, task('ERASURE'));
    const before = readFileSync(workbookPath(root));
    const again = await applyVaultTask(root, task('ERASURE'));
    expect(again).toEqual({ ...first, alreadyDone: true });
    expect(readFileSync(workbookPath(root)).equals(before)).toBe(true);
    expect(
      readFileSync(path.join(root, '04_System', 'consent_events.jsonl'), 'utf8').match(
        /ERASURE_REQUESTED/g,
      ),
    ).toHaveLength(1);
  });

  it('a person with nothing in the vault completes with zero matches', async () => {
    await writeVaultSubmission(root, hotelRecord('CR-7K3M9QXA'));
    const r = await applyVaultTask(root, task('ERASURE', { subjectKey: 'c'.repeat(64), id: T2 }));
    expect(r).toMatchObject({
      status: 'COMPLETED',
      recordsMatched: 0,
      purposesErased: 0,
      purposesHeld: 0,
    });
  });

  it('refuses a malformed task with a fixed code', async () => {
    await expect(applyVaultTask(root, { ...task('ERASURE'), id: '../../x' })).rejects.toThrow(
      'VAULT_TASK_INVALID',
    );
    await expect(applyVaultTask(root, task('WITHDRAWAL', { purposeId: null }))).rejects.toThrow(
      'VAULT_TASK_INVALID',
    );
  });

  it('exports still work after an erasure and never include an erased document', async () => {
    await writeVaultSubmission(root, hotelRecord('CR-7K3M9QXA'));
    await applyVaultTask(root, task('WITHDRAWAL'));
    expect(
      (await registerRows(root)).find((r) => r.purposeKey === 'marketing_optin'),
    ).toMatchObject({ status: 'Erased', files: 0 });
    const pkg = await exportSubject(root, { consentRefId: 'CR-7K3M9QXA' });
    expect(readdirSync(path.join(pkg.folder, 'files'))).toEqual(['stay_billing']);
  });

  it('a pre-migration archive (old-format copy) receives the same erasure', async () => {
    await writeLegacyVaultSubmission(root, consentOnly('CR-7K3M9QXA'));
    const m = await migrateLegacyVault(root, { retire: true });
    expect(m).toMatchObject({ retired: true, problems: [] });
    await applyVaultTask(root, task('ERASURE'));
    const archive = path.join(root, '03_Backups', m.archive!);
    // The archive is encrypted at rest (every file is <name>.enc) ...
    const receiptFile = path.join(archive, '01_consent_records', 'receipts', 'CR-7K3M9QXA.json');
    expect(existsSync(receiptFile)).toBe(false);
    expect(readFileSync(`${receiptFile}.enc`).includes(Buffer.from('Asha'))).toBe(false);
    // ... and the erasure reached it all the same.
    const receipt = JSON.parse((await archiveIo.read(receiptFile)).toString('utf8'));
    expect(receipt).toMatchObject({ customerName: null, contact: null, localReference: null });
    // No name in any folder name of the (encrypted) archive either.
    expect(readdirSync(path.join(archive, '03_purpose_records', 'marketing_optin'))).toEqual([
      'CR-7K3M9QXA',
    ]);
    const folder = path.join(archive, '03_purpose_records', 'marketing_optin', 'CR-7K3M9QXA');
    const record = JSON.parse(
      (await archiveIo.read(path.join(folder, 'record.json'))).toString('utf8'),
    );
    expect(record).toMatchObject({ status: 'ERASED', values: [] });
    expect(readdirSync(folder)).toEqual(['record.json.enc']);
  });
});

describe('readable customer folder names', () => {
  it('<Name>__<consentRefId>, Windows-unsafe characters replaced; <consentRefId> without a name', () => {
    expect(personFolderName('Asha Verma', 'CR-7K3M9QXA')).toBe('Asha_Verma__CR-7K3M9QXA');
    expect(personFolderName('A:sha/V*erma.', 'CR-7K3M9QXA')).toBe('A_sha_V_erma__CR-7K3M9QXA');
    expect(personFolderName(null, 'CR-7K3M9QXA')).toBe('CR-7K3M9QXA');
    expect(personFolderName('   ', 'CR-7K3M9QXA')).toBe('CR-7K3M9QXA');
  });

  it('the name comes from a "name" field, never from a company/father/file field', () => {
    const r = hotelRecord('CR-7K3M9QXA');
    r.purposes[0]!.fields = [
      { fieldId: '1', label: 'Company name', textValue: 'Acme' },
      { fieldId: '2', label: "Father's name", textValue: 'Ram' },
      { fieldId: '3', label: 'Guest name', textValue: 'Asha Verma' },
    ];
    expect(customerNameOf(r)).toBe('Asha Verma');
  });

  it('the stay purpose id used here is the statutory one (fixture sanity)', () => {
    expect(hotelRecord('CR-7K3M9QXA').purposes[0]!.purposeId).toBe(P_STAY);
  });

  it('a person export folder is <Name>__<consentRefId>_<time>', async () => {
    await writeVaultSubmission(root, hotelRecord('CR-7K3M9QXA'));
    const pkg = await exportSubject(
      root,
      { consentRefId: 'CR-7K3M9QXA' },
      new Date('2026-12-02T09:00:00'),
    );
    expect(path.basename(pkg.folder)).toBe('Asha_Verma__CR-7K3M9QXA_20261202-090000');
  });
});
