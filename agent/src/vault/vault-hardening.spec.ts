/**
 * Storage hardening (2026-12-11): backup encryption + key storage, restore
 * never bringing erased data back, no silent loss of acknowledged
 * submissions, pending erasure while a file is open, form-edit time vs notice
 * version, identical field names, path containment, retired paths unused.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { VaultSubmissionRecord, VaultTask } from '@dpdp/shared';
import {
  backupKeyFrom,
  BACKUP_KEY_FILE,
  decryptBackup,
  encryptBackup,
  loadOrCreateBackupKey,
  setBackupKey,
} from './backup-crypto';
import * as XLSX from 'xlsx';
import { loadConsentStoreReadOnly, workbookPath } from './consent-workbook';

import { exportRegister, exportSubject } from './vault-export';
import { migrateLegacyVault, rollbackMigration } from './vault-migrate';
import { writeVaultSubmission } from './vault-submission';
import { applyVaultTask } from './vault-tasks';
import { readVaultRecordView } from './vault-view';
import {
  hotelRecord,
  P_MKT,
  PDF,
  PNG,
  readSheet,
  writeLegacyVaultSubmission,
} from './vault-test-support';

/** Every cell of every sheet as text (the .xlsx itself is compressed). */
function workbookText(bytes: Buffer): string {
  const wb = XLSX.read(bytes, { type: 'buffer' });
  return wb.SheetNames.map((n) => XLSX.utils.sheet_to_csv(wb.Sheets[n]!)).join('\n');
}

const SUBJECT = 'a'.repeat(64);
const T1 = '77777777-7777-4777-8777-777777777777';
const T2 = '66666666-6666-4666-8666-666666666666';

function erasure(id = T1, subjectKey = SUBJECT): VaultTask {
  return {
    id,
    kind: 'ERASURE',
    subjectKey,
    purposeId: null,
    consentEventId: null,
    requestReference: 'DPR-1',
    requestedAt: '2026-12-05T08:00:00.000Z',
  };
}

/** Only CONSENT purposes: an erasure removes everything (identity too). */
function consentOnly(
  ref: string,
  opts: Parameters<typeof hotelRecord>[1] = {},
): VaultSubmissionRecord {
  const r = hotelRecord(ref, opts);
  return {
    ...r,
    purposes: [
      {
        ...r.purposes[1]!,
        fields: [
          { fieldId: 'f-n', label: 'Full name', textValue: opts.name ?? 'Asha Verma' },
          ...r.purposes[1]!.fields,
        ],
      },
    ],
  };
}

let root: string;
const customers = () => path.join(root, '01_Registers', 'Consent', 'Customers');
const backupDir = () => path.join(root, '03_Backups', 'Consent');
const backups = () =>
  readdirSync(backupDir())
    .filter((n) => n.startsWith('Consent_Register_2'))
    .sort();
const allText = (dir: string): string =>
  !existsSync(dir)
    ? ''
    : readdirSync(dir, { withFileTypes: true })
        .map((e) =>
          e.isDirectory()
            ? allText(path.join(dir, e.name))
            : readFileSync(path.join(dir, e.name)).toString('latin1'),
        )
        .join('\n');
function walk(dir: string, base = dir): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory()
      ? walk(path.join(dir, e.name), base)
      : [path.relative(base, path.join(dir, e.name))],
  );
}

beforeEach(() => {
  root = path.join(mkdtempSync(path.join(tmpdir(), 'vault-hard-')), 'DPDP_Vault');
});
afterEach(() => rmSync(path.dirname(root), { recursive: true, force: true }));

describe('backup encryption', () => {
  it('every backup is AES-GCM encrypted; wrong key and tampering are refused', async () => {
    await writeVaultSubmission(root, hotelRecord('CR-7K3M9QXA'));
    const [name] = backups();
    expect(name).toMatch(/\.xlsx\.enc$/);
    const sealed = readFileSync(path.join(backupDir(), name!));
    for (const secret of ['Asha', 'Beach Road', '9876543210', 'Submitted Form Data']) {
      expect(sealed.includes(Buffer.from(secret))).toBe(false);
    }
    expect(decryptBackup(sealed).equals(readFileSync(workbookPath(root)))).toBe(true);

    const tampered = Buffer.from(sealed);
    tampered[tampered.length - 1] = tampered[tampered.length - 1]! ^ 1;
    expect(() => decryptBackup(tampered)).toThrow('VAULT_BACKUP_CORRUPT');
    const saved = backupKeyFrom(randomBytes(32));
    setBackupKey(saved);
    expect(() => decryptBackup(sealed)).toThrow('VAULT_BACKUP_KEY_MISMATCH');
  });

  it('no key: nothing is written at all (the delivery stays unacknowledged in the queue)', async () => {
    setBackupKey(null);
    try {
      await expect(writeVaultSubmission(root, hotelRecord('CR-7K3M9QXA'))).rejects.toThrow(
        'VAULT_BACKUP_KEY_UNAVAILABLE',
      );
      expect(existsSync(workbookPath(root))).toBe(false);
    } finally {
      setBackupKey(backupKeyFrom(randomBytes(32)));
    }
  });

  it('the key lives in the state folder, not the vault; it is reloaded, never silently replaced', () => {
    const state = path.join(path.dirname(root), 'state');
    const k1 = loadOrCreateBackupKey(state, { platform: 'linux' });
    const k2 = loadOrCreateBackupKey(state, { platform: 'linux' });
    expect(k2.key.equals(k1.key)).toBe(true);
    expect(existsSync(path.join(state, BACKUP_KEY_FILE))).toBe(true);
    expect(() => loadOrCreateBackupKey(path.join(state, 'empty'), { create: false })).toThrow(
      'VAULT_BACKUP_KEY_UNAVAILABLE',
    );
    writeFileSync(path.join(state, BACKUP_KEY_FILE), '{"broken":');
    expect(() => loadOrCreateBackupKey(state, { platform: 'linux' })).toThrow(
      'VAULT_BACKUP_KEY_UNAVAILABLE',
    );
  });

  (process.platform === 'win32' ? it : it.skip)(
    'on Windows the stored key is wrapped with DPAPI (LocalMachine)',
    () => {
      const state = path.join(path.dirname(root), 'state-win');
      const k1 = loadOrCreateBackupKey(state);
      const file = JSON.parse(readFileSync(path.join(state, BACKUP_KEY_FILE), 'utf8')) as {
        protection: string;
        data: string;
      };
      expect(file.protection).toBe('dpapi-local-machine');
      expect(Buffer.from(file.data, 'base64').includes(k1.key)).toBe(false);
      expect(loadOrCreateBackupKey(state).key.equals(k1.key)).toBe(true);
    },
    60_000,
  );
});

describe('restoring a backup never brings erased data back', () => {
  it('submit -> backup -> erase -> workbook deleted -> restore: erased data stays erased', async () => {
    await writeVaultSubmission(root, consentOnly('CR-7K3M9QXA'));
    await writeVaultSubmission(
      root,
      consentOnly('CR-7K3M9QXB', {
        subjectKey: 'b'.repeat(64),
        name: 'Ravi Kumar',
        contact: 'ravi@example.com',
      }),
    );
    await applyVaultTask(root, erasure());
    expect(backups()).toHaveLength(1); // older copies purged
    rmSync(workbookPath(root));
    const logs: string[] = [];
    await writeVaultSubmission(
      root,
      hotelRecord('CR-7K3M9QXC', { subjectKey: 'c'.repeat(64), name: 'Kiran Rao' }),
      new Date(),
      (l) => logs.push(l),
    );
    expect(logs.join('\n')).toMatch(/missing — restored from backup/);
    const subs = await readSheet(workbookPath(root), 'Submissions');
    expect(subs.map((s) => s['Consent ID'])).toEqual(['CR-7K3M9QXA', 'CR-7K3M9QXB', 'CR-7K3M9QXC']);
    const asha = subs.find((s) => s['Consent ID'] === 'CR-7K3M9QXA')!;
    expect(asha).toMatchObject({
      'Data Principal Name': '',
      Contact: '',
      'Record Status': 'ERASED',
    });
    const text = (await readSheet(workbookPath(root), 'Submitted Form Data'))
      .map((a) => JSON.stringify(a))
      .join();
    expect(text).not.toContain('Asha');
    expect(text).toContain('Ravi Kumar'); // others kept
  });

  it('even a PRE-erasure backup (purge prevented) restores without the erased data', async () => {
    await writeVaultSubmission(root, consentOnly('CR-7K3M9QXA'));
    const old = path.join(path.dirname(root), 'old-backup');
    copyFileSync(path.join(backupDir(), backups()[0]!), old);
    await applyVaultTask(root, erasure());
    // Simulate a copy that escaped the purge: put the pre-erasure backup back as the newest.
    rmSync(backupDir(), { recursive: true });
    mkdirSync(backupDir(), { recursive: true });
    copyFileSync(old, path.join(backupDir(), 'Consent_Register_20991231-235959999.xlsx.enc'));
    expect(workbookText(decryptBackup(readFileSync(old))).includes('Asha')).toBe(true);
    // Corrupt the main workbook.
    writeFileSync(workbookPath(root), 'not a workbook');

    // Read-only callers (exports, View Details) see the erased state ...
    const ro = await loadConsentStoreReadOnly(root);
    expect(JSON.stringify(ro)).not.toContain('Asha');
    // ... and the restore writes it erased, and purges the older copy.
    await writeVaultSubmission(
      root,
      hotelRecord('CR-7K3M9QXC', { subjectKey: 'c'.repeat(64), name: 'Kiran Rao' }),
    );
    expect(workbookText(readFileSync(workbookPath(root))).includes('Asha')).toBe(false);
    const sub = (await readSheet(workbookPath(root), 'Submissions')).find(
      (s) => s['Consent ID'] === 'CR-7K3M9QXA',
    );
    expect(sub).toMatchObject({
      'Data Principal Name': '',
      'Record Status': 'ERASED',
      'Customer Folder': 'CR-7K3M9QXA',
    });
    for (const n of readdirSync(backupDir())) {
      expect(
        workbookText(decryptBackup(readFileSync(path.join(backupDir(), n)))).includes('Asha'),
      ).toBe(false);
    }
  });

  it('statutory (held) data is kept through the same restore', async () => {
    await writeVaultSubmission(root, hotelRecord('CR-7K3M9QXA'));
    await applyVaultTask(root, erasure());
    rmSync(workbookPath(root));
    await writeVaultSubmission(
      root,
      hotelRecord('CR-7K3M9QXC', { subjectKey: 'c'.repeat(64), name: 'Kiran Rao' }),
    );
    const decisions = (await readSheet(workbookPath(root), 'Purpose Decisions')).filter(
      (d) => d['Consent ID'] === 'CR-7K3M9QXA',
    );
    expect(decisions.map((d) => `${d['Purpose Key']}=${d.Status}`).sort()).toEqual([
      'marketing_optin=ERASED',
      'stay_billing=HELD',
    ]);
    const answers = await readSheet(workbookPath(root), 'Submitted Form Data');
    expect(answers.some((a) => a['Submitted Value'] === '12 Beach Road, Goa')).toBe(true); // held, legally retained
    expect(
      answers.some((a) => a['Consent ID'] === 'CR-7K3M9QXA' && a['Submitted Value'] === 'WhatsApp'),
    ).toBe(false); // erased
  });

  it('rollback after an erasure restores old folders that are already erased; exports with the person are gone', async () => {
    await writeLegacyVaultSubmission(root, consentOnly('CR-7K3M9QXA'));
    expect((await migrateLegacyVault(root, { retire: true })).retired).toBe(true);
    await exportRegister(root, 'csv');
    await exportSubject(root, { consentRefId: 'CR-7K3M9QXA' });
    await applyVaultTask(root, erasure());
    expect(allText(path.join(root, '02_Exports'))).not.toContain('Asha');
    await rollbackMigration(root);
    expect(allText(path.join(root, '01_consent_records'))).not.toContain('Asha');
    expect(allText(path.join(root, '03_purpose_records'))).not.toContain('WhatsApp');
    // The next start's migration copy cannot re-add the person either.
    await migrateLegacyVault(root);
    expect(workbookText(readFileSync(workbookPath(root))).includes('Asha')).toBe(false);
  });
});

describe('acknowledged submissions survive a lost workbook', () => {
  it('the newest backup always holds the last acknowledged submission', async () => {
    for (const [i, ref] of ['CR-7K3M9QXA', 'CR-7K3M9QXB', 'CR-7K3M9QXC'].entries()) {
      await writeVaultSubmission(
        root,
        hotelRecord(ref, { subjectKey: String(i).repeat(64), name: `Guest ${i}` }),
      );
      const newest = backups().at(-1)!;
      const store = decryptBackup(readFileSync(path.join(backupDir(), newest)));
      expect(workbookText(store).includes(ref)).toBe(true);
    }
  });

  it('a retry after a failed backup step re-writes the backup before the acknowledgement', async () => {
    await writeVaultSubmission(root, hotelRecord('CR-7K3M9QXA'));
    rmSync(backupDir(), { recursive: true }); // as if the backup write had failed
    const again = await writeVaultSubmission(root, hotelRecord('CR-7K3M9QXA'));
    expect(again.alreadyWritten).toBe(true);
    expect(backups()).toHaveLength(1);
    expect(
      workbookText(decryptBackup(readFileSync(path.join(backupDir(), backups()[0]!)))).includes(
        'CR-7K3M9QXA',
      ),
    ).toBe(true);
  });

  it('if the newest backups are lost too, a missing stored submission is flagged, never dropped silently', async () => {
    await writeVaultSubmission(root, hotelRecord('CR-7K3M9QXA'));
    const keep = backups()[0]!;
    await writeVaultSubmission(
      root,
      hotelRecord('CR-7K3M9QXB', { subjectKey: 'b'.repeat(64), name: 'Ravi Kumar' }),
    );
    for (const n of backups()) if (n !== keep) rmSync(path.join(backupDir(), n));
    rmSync(workbookPath(root));
    const logs: string[] = [];
    await writeVaultSubmission(
      root,
      hotelRecord('CR-7K3M9QXC', { subjectKey: 'c'.repeat(64), name: 'Kiran Rao' }),
      new Date(),
      (l) => logs.push(l),
    );
    expect(logs.join('\n')).toMatch(
      /WARNING: 1 stored submission\(s\) were not in the restored backup \(CR-7K3M9QXB\)/,
    );
    const b = (await readSheet(workbookPath(root), 'Submissions')).find(
      (s) => s['Consent ID'] === 'CR-7K3M9QXB',
    );
    expect(b).toMatchObject({
      'Record Status': 'RESTORED_INCOMPLETE',
      'Subject Key': 'b'.repeat(64),
      'Customer Folder': 'Ravi_Kumar__CR-7K3M9QXB',
    });
    const rec = readFileSync(path.join(root, '04_System', 'recovery-log.jsonl'), 'utf8');
    expect(rec).toContain('"missingSubmissions":["CR-7K3M9QXB"]');
    expect(rec).not.toContain('Ravi');
    // Its documents are still reachable through View Details.
    const view = await readVaultRecordView(root, 'CR-7K3M9QXB');
    expect(view).not.toBeNull();
  });
});

describe('erasure while a file is open in another program', () => {
  const holdOpen = (file: string, seconds = 30): Promise<ChildProcess> =>
    new Promise((resolve, reject) => {
      const ps = spawn(
        'powershell.exe',
        [
          '-NoProfile',
          '-Command',
          `$f=[System.IO.File]::Open('${file.replace(/'/g, "''")}','Open','ReadWrite','None'); Write-Output locked; Start-Sleep -Seconds ${seconds}; $f.Close()`,
        ],
        { stdio: ['ignore', 'pipe', 'inherit'] },
      );
      ps.stdout!.on('data', (b: Buffer) => b.toString().includes('locked') && resolve(ps));
      ps.on('error', reject);
    });
  const release = (ps: ChildProcess) =>
    new Promise((r) => {
      ps.once('exit', r);
      ps.kill();
    });
  const tasksDir = () => path.join(root, '04_System', 'tasks');

  (process.platform === 'win32' ? it : it.skip)(
    'an open export keeps the erasure PENDING (survives a restart) and it completes once the file is closed',
    async () => {
      await writeVaultSubmission(root, consentOnly('CR-7K3M9QXA'));
      const pkg = await exportSubject(root, { consentRefId: 'CR-7K3M9QXA' });
      const open = path.join(
        pkg.folder,
        readdirSync(pkg.folder).find((n) => n.endsWith('.xlsx') || n.endsWith('.pdf'))!,
      );
      const ps = await holdOpen(open);
      try {
        await expect(applyVaultTask(root, erasure())).rejects.toThrow('VAULT_FILES_LOCKED');
        expect(existsSync(path.join(tasksDir(), `${T1}.json`))).toBe(false); // not "done"
        const pending = JSON.parse(
          readFileSync(path.join(tasksDir(), `${T1}.pending.json`), 'utf8'),
        );
        expect(pending).toMatchObject({ taskId: T1, attempts: 1, filesRemoved: 1 });
        expect(JSON.stringify(pending)).not.toContain('Asha');
        // "Restart": a fresh attempt while still open — still pending.
        await expect(applyVaultTask(root, erasure())).rejects.toThrow('VAULT_FILES_LOCKED');
        expect(
          JSON.parse(readFileSync(path.join(tasksDir(), `${T1}.pending.json`), 'utf8')).attempts,
        ).toBe(2);
      } finally {
        await release(ps);
      }
      const done = await applyVaultTask(root, erasure());
      expect(done).toMatchObject({ alreadyDone: false, status: 'COMPLETED', filesRemoved: 1 });
      expect(existsSync(pkg.folder)).toBe(false);
      expect(existsSync(path.join(tasksDir(), `${T1}.pending.json`))).toBe(false);
      expect(existsSync(path.join(tasksDir(), `${T1}.json`))).toBe(true);
    },
    60_000,
  );

  (process.platform === 'win32' ? it : it.skip)(
    'an open customer document keeps the erasure PENDING; nothing is half-recorded',
    async () => {
      await writeVaultSubmission(root, consentOnly('CR-7K3M9QXA'));
      const folder = path.join(customers(), 'Asha_Verma__CR-7K3M9QXA');
      const doc = path.join(
        folder,
        readdirSync(folder).find((n) => n.endsWith('.pdf') && n !== 'Consent_Receipt.pdf')!,
      );
      const ps = await holdOpen(doc);
      try {
        await expect(applyVaultTask(root, erasure())).rejects.toThrow('VAULT_FILES_LOCKED');
        const d = (await readSheet(workbookPath(root), 'Purpose Decisions'))[0]!;
        expect(d.Status).toBe('ACTIVE'); // workbook untouched until it can finish
      } finally {
        await release(ps);
      }
      expect(await applyVaultTask(root, erasure())).toMatchObject({ status: 'COMPLETED' });
      expect(existsSync(path.join(customers(), 'CR-7K3M9QXA'))).toBe(true);
      expect(existsSync(doc)).toBe(false);
    },
    60_000,
  );
});

describe('form edit time, identical field names, path containment', () => {
  it('"Form Last Edited At" is recorded separately from the privacy-notice version; labels stay as submitted', async () => {
    const r1 = hotelRecord('CR-7K3M9QXA');
    r1.form = { ...r1.form, lastEditedAt: '2026-11-01T09:00:00.000Z' };
    // The same field later renamed on the form: the second submission carries the new label.
    const r2 = hotelRecord('CR-7K3M9QXB', { subjectKey: 'b'.repeat(64), name: 'Ravi Kumar' });
    r2.form = { ...r2.form, lastEditedAt: '2026-12-01T09:00:00.000Z' };
    r2.purposes[0]!.fields[1] = { ...r2.purposes[0]!.fields[1]!, label: 'Home address' };
    await writeVaultSubmission(root, r1);
    await writeVaultSubmission(root, r2);
    const answers = await readSheet(workbookPath(root), 'Submitted Form Data');
    const a1 = answers.find(
      (a) => a['Consent ID'] === 'CR-7K3M9QXA' && a['Field ID'] === 'f-addr',
    )!;
    const a2 = answers.find(
      (a) => a['Consent ID'] === 'CR-7K3M9QXB' && a['Field ID'] === 'f-addr',
    )!;
    expect(a1).toMatchObject({
      'Field Name': 'Address',
      'Form Last Edited At': '2026-11-01T09:00:00.000Z',
    });
    expect(a2).toMatchObject({
      'Field Name': 'Home address',
      'Form Last Edited At': '2026-12-01T09:00:00.000Z',
    });
    expect(a1['Privacy Notice Version']).not.toBe(a1['Form Last Edited At']);
    const subs = await readSheet(workbookPath(root), 'Submissions');
    expect(subs[0]!['Form Last Edited At']).toBe('2026-11-01T09:00:00.000Z');
    expect(Object.keys(subs[0]!)).not.toContain('Form Version');
  });

  it('documents with identical field names never overwrite each other', async () => {
    const r = hotelRecord('CR-7K3M9QXA');
    const card = (n: string, bytes: Buffer, filename: string) => ({
      fieldId: n,
      label: 'Document',
      file: { filename, contentBase64: bytes.toString('base64'), contentType: null },
    });
    const other = Buffer.from('second document');
    r.purposes[0]!.fields.push(card('d1', PNG, 'a.png'), card('d2', other, 'b.png'));
    r.purposes[1]!.fields.push(card('d3', PDF, 'c.pdf'));
    await writeVaultSubmission(root, r);
    const folder = path.join(customers(), 'Asha_Verma__CR-7K3M9QXA');
    const answers = (await readSheet(workbookPath(root), 'Submitted Form Data')).filter(
      (a) => a['Field Name'] === 'Document',
    );
    expect(answers.map((a) => a['Document File']).sort()).toEqual([
      'marketing_optin__Document.pdf',
      'stay_billing__Document.png',
      'stay_billing__Document_2.png',
    ]);
    expect(readFileSync(path.join(folder, 'stay_billing__Document.png')).equals(PNG)).toBe(true);
    expect(readFileSync(path.join(folder, 'stay_billing__Document_2.png')).equals(other)).toBe(
      true,
    );
  });

  it('names, labels and file names from customers cannot escape the customer folder', async () => {
    const r = hotelRecord('CR-7K3M9QXA', { name: '..\\..\\..\\Windows\\evil' });
    r.purposes[0]!.fields.push({
      fieldId: 'x',
      label: '../../../04_System/tasks/x',
      file: {
        filename: '..\\..\\..\\..\\evil.png',
        contentBase64: PNG.toString('base64'),
        contentType: 'image/png',
      },
    });
    await writeVaultSubmission(root, r);
    const outside = walk(path.dirname(root)).filter((f) => !f.startsWith('DPDP_Vault'));
    expect(outside).toEqual([]);
    const [folder] = readdirSync(customers());
    expect(folder).toMatch(/__CR-7K3M9QXA$/);
    expect(folder).not.toMatch(/[\\/]|^\./);
    for (const f of readdirSync(path.join(customers(), folder!)))
      expect(f).not.toMatch(/[\\/]|\.\./);
    expect(walk(path.join(root, '04_System', 'tasks'))).toEqual([]);
  });

  it('after retirement nothing is written to the old paths again', async () => {
    await writeLegacyVaultSubmission(root, hotelRecord('CR-7K3M9QXA'));
    await migrateLegacyVault(root, { retire: true });
    const before = readdirSync(root).sort();
    await writeVaultSubmission(
      root,
      hotelRecord('CR-7K3M9QXB', { subjectKey: 'b'.repeat(64), name: 'Ravi Kumar' }),
    );
    await applyVaultTask(root, { ...erasure(T2), kind: 'WITHDRAWAL', purposeId: P_MKT });
    await exportRegister(root, 'xlsx');
    expect(readdirSync(root).sort()).toEqual(before);
    for (const old of [
      '01_consent_records',
      '02_notices',
      '03_purpose_records',
      '04_requests_and_breaches',
    ]) {
      expect(existsSync(path.join(root, old))).toBe(false);
    }
    expect(readdirSync(path.join(root, '05_exports'))).toEqual([]);
  });
});

it('encryptBackup is used for every file in 03_Backups (no plaintext copy left)', async () => {
  await writeVaultSubmission(root, hotelRecord('CR-7K3M9QXA'));
  writeFileSync(
    path.join(backupDir(), 'Consent_Register_20200101-000000000.xlsx'),
    'plain copy from an older build',
  );
  await writeVaultSubmission(root, hotelRecord('CR-7K3M9QXB', { subjectKey: 'b'.repeat(64) }));
  expect(readdirSync(backupDir()).every((n) => n.endsWith('.enc'))).toBe(true);
  expect(encryptBackup(Buffer.from('x')).length).toBeGreaterThan(36);
});
