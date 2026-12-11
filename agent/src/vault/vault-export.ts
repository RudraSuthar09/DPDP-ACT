/**
 * On-demand exports into <vault>/02_Exports/ — never live storage (the
 * permanent registers are in 01_Registers). Reads Consent_Register.xlsx and
 * the customer folders and produces:
 *   - the consent register as .xlsx, .csv or .pdf
 *   - one person's package: summary.pdf + summary.xlsx + copies of their files
 * Run by the Gateway (vault-cli.ts), as the signed-in Windows user, from
 * Gateway Setup. Nothing here contacts DPDP.
 *
 * The installed Gateway's installer lets Windows users write only to the old
 * 05_exports folder; until an updated installer grants 02_Exports, exports
 * fall back to 05_exports (exportsFolder()).
 */
import { access, constants, copyFile, mkdir, rm, writeFile } from 'node:fs/promises';
import PDFDocument from 'pdfkit';
import * as XLSX from 'xlsx';
import { LEGACY_EXPORTS_FOLDER } from '@dpdp/shared';
import {
  loadConsentStoreReadOnly,
  type ConsentStore,
  type SubmissionRow,
} from './consent-workbook';
import {
  customerFolderSegments,
  EXPORTS_DIR,
  personFolderName,
  safeName,
  vaultPath,
} from './vault-store';

export type RegisterFormat = 'xlsx' | 'csv' | 'pdf';

export interface RegisterRow {
  consentRefId: string;
  customerName: string;
  submittedAt: string;
  captureChannel: string;
  localReference: string;
  contact: string;
  form: string;
  purpose: string;
  purposeKey: string;
  legalBasis: string;
  status: string;
  retentionUntil: string;
  files: number;
}

const COLUMNS: Array<[keyof RegisterRow, string]> = [
  ['consentRefId', 'Consent ref'],
  ['customerName', 'Customer'],
  ['submittedAt', 'Submitted at'],
  ['captureChannel', 'Channel'],
  ['localReference', 'Local reference'],
  ['contact', 'Contact'],
  ['form', 'Form'],
  ['purpose', 'Purpose'],
  ['purposeKey', 'Vault folder'],
  ['legalBasis', 'Legal basis'],
  ['status', 'Status'],
  ['retentionUntil', 'Keep until'],
  ['files', 'Files'],
];

const STATUS_LABEL: Record<string, string> = {
  GRANTED: 'Consent given',
  NOT_GRANTED: 'Consent not given',
  STATUTORY: 'Required for service / by law',
};

export function stamp(now: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
}

const DECISION_STATUS: Record<string, string> = {
  ERASED: 'Erased',
  HELD: 'Held (required by law)',
};

export function registerRowsFrom(store: ConsentStore | null): RegisterRow[] {
  const rows: RegisterRow[] = [];
  const subs = [...(store?.submissions ?? [])].sort((a, b) =>
    a['Submitted At'].localeCompare(b['Submitted At']),
  );
  for (const s of subs) {
    for (const d of store!.decisions.filter((x) => x['Consent ID'] === s['Consent ID'])) {
      rows.push({
        consentRefId: s['Consent ID'],
        customerName: s['Data Principal Name'],
        submittedAt: s['Submitted At'],
        captureChannel: s['Capture Channel'],
        localReference: s['Local Reference'],
        contact: s.Contact,
        form: s['Form Name'],
        purpose: d.Purpose,
        purposeKey: d['Purpose Key'],
        legalBasis: d['Legal Basis'],
        status: DECISION_STATUS[d.Status] ?? STATUS_LABEL[d.Outcome] ?? d.Outcome,
        retentionUntil: d['Retention Until'],
        files: store!.answers.filter(
          (a) =>
            a['Consent ID'] === s['Consent ID'] &&
            a['Purpose ID'] === d['Purpose ID'] &&
            a['Document File'] &&
            a.Status !== 'ERASED',
        ).length,
      });
    }
  }
  return rows;
}

export async function registerRows(root: string): Promise<RegisterRow[]> {
  return registerRowsFrom(await loadConsentStoreReadOnly(root));
}

/** 02_Exports when this process may write there, else the legacy 05_exports. */
export async function exportsFolder(root: string): Promise<string> {
  for (const dir of [EXPORTS_DIR, LEGACY_EXPORTS_FOLDER]) {
    const target = vaultPath(root, dir);
    try {
      await mkdir(target, { recursive: true });
      await access(target, constants.W_OK);
      const probe = vaultPath(root, dir, `.write-test-${process.pid}`);
      await writeFile(probe, '');
      await rm(probe, { force: true });
      return dir;
    } catch {
      // not writable for this user — try the next folder
    }
  }
  throw new Error('EXPORTS_FOLDER_NOT_WRITABLE');
}

function toSheet(rows: RegisterRow[]): XLSX.WorkSheet {
  return XLSX.utils.aoa_to_sheet([
    COLUMNS.map(([, h]) => h),
    ...rows.map((r) => COLUMNS.map(([k]) => r[k])),
  ]);
}

function csvCell(v: unknown): string {
  const s = String(v ?? '');
  // Neutralise spreadsheet formula injection, then quote.
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return `"${safe.replace(/"/g, '""')}"`;
}

export function rowsToCsv(rows: RegisterRow[]): string {
  return (
    [
      COLUMNS.map(([, h]) => csvCell(h)).join(','),
      ...rows.map((r) => COLUMNS.map(([k]) => csvCell(r[k])).join(',')),
    ].join('\r\n') + '\r\n'
  );
}

function pdfBuffer(build: (doc: PDFKit.PDFDocument) => void): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 40 });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    build(doc);
    doc.end();
  });
}

function registerPdf(rows: RegisterRow[], title: string, now: Date): Promise<Buffer> {
  return pdfBuffer((doc) => {
    doc.fontSize(16).text(title);
    doc
      .fontSize(9)
      .fillColor('#555')
      .text(
        `Generated ${now.toISOString()} from the local DPDP vault. ${rows.length} purpose entr${rows.length === 1 ? 'y' : 'ies'}.`,
      );
    doc.moveDown();
    doc.fillColor('#000');
    for (const r of rows) {
      doc
        .fontSize(10)
        .text(`${r.consentRefId}  ·  ${r.purpose}  ·  ${r.status}`, { continued: false });
      doc
        .fontSize(8)
        .fillColor('#444')
        .text(
          `Submitted ${r.submittedAt} via ${r.captureChannel}` +
            (r.localReference ? ` · ref ${r.localReference}` : '') +
            (r.contact ? ` · ${r.contact}` : '') +
            ` · ${r.legalBasis}` +
            (r.retentionUntil ? ` · keep until ${r.retentionUntil.slice(0, 10)}` : '') +
            ` · ${r.files} file(s)`,
        );
      doc.fillColor('#000').moveDown(0.4);
    }
  });
}

/** Consent register export. Returns the absolute path written. */
export async function exportRegister(
  root: string,
  format: RegisterFormat,
  now = new Date(),
): Promise<string> {
  const rows = await registerRows(root);
  const name = `consent_register_${stamp(now)}.${format}`;
  const target = vaultPath(root, await exportsFolder(root), name);
  if (format === 'csv') {
    await writeFile(target, '﻿' + rowsToCsv(rows), 'utf8');
  } else if (format === 'xlsx') {
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, toSheet(rows), 'Consent register');
    await writeFile(target, XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer);
  } else {
    await writeFile(target, await registerPdf(rows, 'Consent register', now));
  }
  return target;
}

export interface SubjectQuery {
  consentRefId?: string;
  subjectKey?: string;
  contact?: string;
  localReference?: string;
}

export function matchSubmission(s: SubmissionRow, q: SubjectQuery): boolean {
  if (q.consentRefId) return s['Consent ID'] === q.consentRefId.trim().toUpperCase();
  if (q.subjectKey) return s['Subject Key'] === q.subjectKey.trim();
  if (q.contact) return s.Contact !== '' && s.Contact === q.contact.trim().toLowerCase();
  if (q.localReference)
    return (
      s['Local Reference'] !== '' &&
      s['Local Reference'].toLowerCase() === q.localReference.trim().toLowerCase()
    );
  return false;
}

/**
 * One person's package in 02_Exports/<label>_<stamp>/: summary.pdf,
 * summary.xlsx and copies of their documents (per purpose). Matches by
 * consent_ref_id, subject_key, contact or local reference; a contact or
 * subject key finds every submission of that person.
 */
export async function exportSubject(
  root: string,
  q: SubjectQuery,
  now = new Date(),
): Promise<{ folder: string; receipts: number; files: number }> {
  const store = await loadConsentStoreReadOnly(root);
  const subs = (store?.submissions ?? []).filter((s) => matchSubmission(s, q));
  if (!store || subs.length === 0) throw new Error('NO_MATCHING_RECORDS');
  // `<Customer_Name>__<consentRefId>_<time>`, like the customer folders.
  const first = subs[0]!;
  const label = safeName(
    personFolderName(first['Data Principal Name'] || null, first['Consent ID']),
    'person',
  );
  const rel = [await exportsFolder(root), `${label}_${stamp(now)}`];
  const folder = vaultPath(root, ...rel);
  await mkdir(folder, { recursive: true });

  const refs = new Set(subs.map((s) => s['Consent ID']));
  const rows = registerRowsFrom(store).filter((r) => refs.has(r.consentRefId));
  let fileCount = 0;
  const details: string[] = [];
  for (const s of subs) {
    const source = customerFolderSegments(s['Customer Folder'], s['Consent ID']);
    for (const a of store.answers.filter((x) => x['Consent ID'] === s['Consent ID'])) {
      if (a['Field Type'] === 'text') {
        if (a.Status !== 'ERASED')
          details.push(
            `${a['Consent ID']} · ${a.Purpose} · ${a['Field Name']}: ${a['Submitted Value']}`,
          );
        continue;
      }
      if (a.Status === 'ERASED' || !a['Document File'] || !source) {
        details.push(`${a['Consent ID']} · ${a.Purpose} · document ${a['Field Name']} — erased`);
        continue;
      }
      const filesDir = vaultPath(root, ...rel, 'files', a['Purpose Key']);
      await mkdir(filesDir, { recursive: true });
      await copyFile(
        vaultPath(root, ...source, a['Document File']),
        vaultPath(root, ...rel, 'files', a['Purpose Key'], a['Document File']),
      );
      details.push(
        `${a['Consent ID']} · ${a.Purpose} · document ${a['Original File Name'] || a['Document File']} (sha256 ${a['SHA-256'].slice(0, 16)}…)`,
      );
      fileCount += 1;
    }
  }

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, toSheet(rows), 'Purposes');
  XLSX.utils.book_append_sheet(
    wb,
    XLSX.utils.aoa_to_sheet([['Detail'], ...details.map((d) => [d])]),
    'Details',
  );
  await writeFile(
    vaultPath(root, ...rel, 'summary.xlsx'),
    XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer,
  );
  await writeFile(
    vaultPath(root, ...rel, 'summary.pdf'),
    await pdfBuffer((doc) => {
      doc.fontSize(16).text('Personal data summary (local vault)');
      doc
        .fontSize(9)
        .fillColor('#555')
        .text(`Generated ${now.toISOString()}. Submissions: ${[...refs].join(', ')}`);
      doc.moveDown().fillColor('#000');
      for (const row of rows)
        doc
          .fontSize(10)
          .text(
            `${row.consentRefId} · ${row.purpose} · ${row.status}${row.retentionUntil ? ` · keep until ${row.retentionUntil.slice(0, 10)}` : ''}`,
          );
      doc.moveDown();
      for (const d of details) doc.fontSize(9).text(d);
    }),
  );
  return { folder, receipts: subs.length, files: fileCount };
}
