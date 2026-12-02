/**
 * On-demand exports into <vault>/05_exports/ — never live storage. Reads the
 * vault's own receipts and purpose records and produces:
 *   - the consent register as .xlsx, .csv or .pdf
 *   - one person's package: summary.pdf + summary.xlsx + copies of their files
 * Run by the Gateway (vault-cli.ts), as the signed-in Windows user, from
 * Gateway Setup. Nothing here contacts DPDP.
 */
import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import PDFDocument from 'pdfkit';
import * as XLSX from 'xlsx';
import {
  listReceipts,
  personFolderName,
  readPurposeRecord,
  recordFolderSegments,
  safeName,
  vaultPath,
  type VaultReceipt,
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

export async function registerRows(root: string): Promise<RegisterRow[]> {
  const receipts = await listReceipts(root);
  const rows: RegisterRow[] = [];
  for (const r of receipts) {
    for (const p of r.purposes) {
      // Current status comes from the purpose record when one exists (it is
      // updated on withdrawal / erasure); otherwise from the receipt outcome.
      const rec = p.recordFolder ? await readPurposeRecord(root, p, r.consentRefId) : null;
      rows.push({
        consentRefId: r.consentRefId,
        customerName: r.customerName ?? '',
        submittedAt: r.submittedAt,
        captureChannel: r.captureChannel,
        localReference: r.localReference ?? '',
        contact: r.contact ?? '',
        form: r.form?.name ?? '',
        purpose: p.label,
        purposeKey: p.purposeKey,
        legalBasis: p.legalBasis,
        status:
          rec && rec.status !== 'ACTIVE' ? rec.status : (STATUS_LABEL[p.outcome] ?? p.outcome),
        retentionUntil: (rec?.retentionUntil ?? p.retentionUntil ?? '') || '',
        files: rec
          ? (rec.files ?? []).filter((f) => !(f as { erasedAt?: string }).erasedAt).length
          : (p.fileCount ?? 0),
      });
    }
  }
  return rows;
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
  const target = vaultPath(root, '05_exports', name);
  await mkdir(vaultPath(root, '05_exports'), { recursive: true });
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

export function matchReceipt(r: VaultReceipt, q: SubjectQuery): boolean {
  if (q.consentRefId) return r.consentRefId === q.consentRefId.trim().toUpperCase();
  if (q.subjectKey) return r.subjectKey === q.subjectKey.trim();
  if (q.contact) return (r.contact ?? '') === q.contact.trim().toLowerCase();
  if (q.localReference)
    return (r.localReference ?? '').toLowerCase() === q.localReference.trim().toLowerCase();
  return false;
}

/**
 * One person's package in 05_exports/<label>_<stamp>/: summary.pdf,
 * summary.xlsx and copies of their files (per purpose). Matches by
 * consent_ref_id, subject_key, contact or local reference; a contact or
 * subject key finds every submission of that person.
 */
export async function exportSubject(
  root: string,
  q: SubjectQuery,
  now = new Date(),
): Promise<{ folder: string; receipts: number; files: number }> {
  const receipts = (await listReceipts(root)).filter((r) => matchReceipt(r, q));
  if (receipts.length === 0) throw new Error('NO_MATCHING_RECORDS');
  // `<Customer_Name>__<consentRefId>_<time>`, like the record folders.
  const first = receipts[0]!;
  const label = safeName(
    personFolderName(first.customerName ?? null, first.consentRefId),
    'person',
  );
  const rel = ['05_exports', `${label}_${stamp(now)}`];
  const folder = vaultPath(root, ...rel);
  await mkdir(folder, { recursive: true });

  const allRows = await registerRows(root);
  const refs = new Set(receipts.map((r) => r.consentRefId));
  const rows = allRows.filter((r) => refs.has(r.consentRefId));
  let fileCount = 0;
  const details: string[] = [];
  for (const r of receipts) {
    for (const p of r.purposes) {
      if (!p.recordFolder) continue;
      const rec = await readPurposeRecord(root, p, r.consentRefId);
      const folder = recordFolderSegments(p, r.consentRefId);
      if (!rec) continue;
      for (const v of rec.values ?? [])
        details.push(`${r.consentRefId} · ${rec.purposeLabel} · ${v.label}: ${v.value}`);
      const filesDir = vaultPath(root, ...rel, 'files', p.purposeKey);
      for (const f of rec.files ?? []) {
        // An erased record keeps its file list as a tombstone; there is nothing to copy.
        if ((f as { erasedAt?: string }).erasedAt) {
          details.push(
            `${r.consentRefId} · ${rec.purposeLabel} · file ${f.originalFilename} — erased`,
          );
          continue;
        }
        await mkdir(filesDir, { recursive: true });
        await copyFile(
          vaultPath(root, ...folder!, f.storedFilename),
          vaultPath(root, ...rel, 'files', p.purposeKey, f.storedFilename),
        );
        details.push(
          `${r.consentRefId} · ${rec.purposeLabel} · file ${f.originalFilename} (sha256 ${f.sha256.slice(0, 16)}…)`,
        );
        fileCount += 1;
      }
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
  return { folder, receipts: receipts.length, files: fileCount };
}
