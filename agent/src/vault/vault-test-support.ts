/**
 * TEST SUPPORT ONLY (imported by *.spec.ts, never by the Gateway):
 *   - a hotel submission fixture, and
 *   - writeLegacyVaultSubmission: the vault writer exactly as it was before the
 *     register layout (receipts + record.json), to build old-format vaults that
 *     the migration tests then migrate.
 */
import { createHash, randomUUID } from 'node:crypto';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { inflateSync } from 'node:zlib';
import path from 'node:path';
import * as XLSX from 'xlsx';
import type { VaultSubmissionRecord } from '@dpdp/shared';
import { customerNameOf, personFolderName, purposeIsKept, safeName } from './vault-store';

export const PNG = Buffer.from('89504E470D0A1A0A0000000D4948445200000001000000010806000000', 'hex');
export const PDF = Buffer.from('%PDF-1.4\n% test document\n%%EOF\n', 'latin1');
export const N1 = '11111111-1111-4111-8111-111111111111';
export const N2 = '22222222-2222-4222-8222-222222222222';
export const P_STAY = '33333333-3333-4333-8333-333333333333';
export const P_MKT = '44444444-4444-4444-8444-444444444444';

export function hotelRecord(
  ref: string,
  opts: {
    marketing?: boolean;
    contact?: string;
    name?: string;
    subjectKey?: string;
    localReference?: string;
    address?: string;
  } = {},
): VaultSubmissionRecord {
  const marketing = opts.marketing ?? true;
  return {
    format: 'dpdp-vault-submission',
    version: 1,
    consentRefId: ref,
    subjectKey: opts.subjectKey ?? 'a'.repeat(64),
    contact: opts.contact ?? '9876543210',
    localReference: opts.localReference ?? 'FOLIO-1042',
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
        purposeId: P_STAY,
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
          { fieldId: 'f-name', label: 'Full name', textValue: opts.name ?? 'Asha Verma' },
          { fieldId: 'f-addr', label: 'Address', textValue: opts.address ?? '12 Beach Road, Goa' },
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
        purposeId: P_MKT,
        purposeKey: 'marketing_optin',
        label: 'Offers & updates',
        legalBasis: 'CONSENT',
        granted: marketing,
        consentEventId: marketing ? '55555555-5555-4555-8555-555555555555' : null,
        noticeVersionId: N2,
        noticeText: 'Send offers.',
        retentionMonths: null,
        statutoryHoldReason: null,
        fields: [
          { fieldId: 'f-pref', label: 'Preferred channel', textValue: 'WhatsApp' },
          {
            fieldId: 'f-doc',
            label: 'Membership card',
            file: {
              filename: 'card.pdf',
              contentBase64: PDF.toString('base64'),
              contentType: 'application/pdf',
            },
          },
        ],
      },
    ],
  };
}

/** Reads a sheet of a workbook as objects keyed by its header row. */
export async function readSheet(
  file: string,
  sheet: string,
  headerRow = 0,
): Promise<Array<Record<string, string>>> {
  const wb = XLSX.read(await readFile(file));
  const rows = XLSX.utils.sheet_to_json(wb.Sheets[sheet]!, {
    header: 1,
    raw: true,
    defval: '',
  }) as string[][];
  const header = rows[headerRow] ?? [];
  return rows
    .slice(headerRow + 1)
    .filter((r) => r.some((c) => c !== ''))
    .map((r) => Object.fromEntries(header.map((h, i) => [h, String(r[i] ?? '')])));
}

// --- the pre-2026-12 writer (verbatim behaviour) ----------------------------------

const join = (root: string, ...s: string[]) => path.join(root, ...s);

export async function writeLegacyVaultSubmission(
  root: string,
  record: VaultSubmissionRecord,
  now = new Date('2026-12-01T10:00:05Z'),
): Promise<void> {
  for (const f of [
    '01_consent_records',
    '02_notices',
    '03_purpose_records',
    '04_requests_and_breaches',
    '05_exports',
  ]) {
    await mkdir(join(root, f), { recursive: true });
  }
  await mkdir(join(root, '01_consent_records', 'receipts'), { recursive: true });
  const writtenAt = now.toISOString();
  const customerName = customerNameOf(record);
  for (const p of record.purposes) {
    await writeFile(
      join(root, '02_notices', `${p.noticeVersionId}.json`),
      JSON.stringify(
        { noticeVersionId: p.noticeVersionId, purposeKey: p.purposeKey, text: p.noticeText },
        null,
        2,
      ),
    );
  }
  const outcomes: Array<Record<string, unknown>> = [];
  for (const p of record.purposes) {
    if (!purposeIsKept(p)) {
      outcomes.push({
        purposeId: p.purposeId,
        purposeKey: p.purposeKey,
        label: p.label,
        legalBasis: p.legalBasis,
        outcome: 'NOT_GRANTED',
        noticeVersionId: p.noticeVersionId,
        recordFolder: null,
      });
      continue;
    }
    const statutory = p.legalBasis === 'STATUTORY_OR_SERVICE';
    const retentionUntil =
      statutory && p.retentionMonths
        ? new Date(Date.parse(record.submittedAt) + p.retentionMonths * 30 * 864e5).toISOString()
        : null;
    const rel = [
      '03_purpose_records',
      p.purposeKey,
      personFolderName(customerName, record.consentRefId),
    ];
    await mkdir(join(root, ...rel), { recursive: true });
    const values: Array<{ fieldId: string; label: string; value: string }> = [];
    const files: Array<Record<string, unknown>> = [];
    for (const f of p.fields) {
      if (f.file) {
        const bytes = Buffer.from(f.file.contentBase64, 'base64');
        const fileId = randomUUID();
        const storedFilename = `${fileId.slice(0, 8)}_${safeName(f.file.filename)}`;
        await writeFile(join(root, ...rel, storedFilename), bytes);
        files.push({
          fileId,
          consentRefId: record.consentRefId,
          purposeId: p.purposeId,
          purposeKey: p.purposeKey,
          legalBasis: p.legalBasis,
          fieldLabel: f.label,
          originalFilename: f.file.filename,
          storedFilename,
          contentType: f.file.contentType,
          bytes: bytes.length,
          sha256: createHash('sha256').update(bytes).digest('hex'),
          createdAt: writtenAt,
          retentionUntil,
          statutoryHold: statutory,
        });
      } else if (typeof f.textValue === 'string') {
        values.push({ fieldId: f.fieldId, label: f.label, value: f.textValue });
      }
    }
    await writeFile(
      join(root, ...rel, 'record.json'),
      JSON.stringify(
        {
          consentRefId: record.consentRefId,
          subjectKey: record.subjectKey,
          localReference: record.localReference,
          purposeId: p.purposeId,
          purposeKey: p.purposeKey,
          purposeLabel: p.label,
          legalBasis: p.legalBasis,
          status: 'ACTIVE',
          statutoryHold: statutory,
          statutoryHoldReason: p.statutoryHoldReason,
          retentionUntil,
          noticeVersionId: p.noticeVersionId,
          createdAt: writtenAt,
          values,
          files,
          history: [
            {
              at: writtenAt,
              status: 'ACTIVE',
              note: statutory
                ? 'Recorded (required for service / by law).'
                : 'Recorded with consent.',
            },
          ],
        },
        null,
        2,
      ),
    );
    outcomes.push({
      purposeId: p.purposeId,
      purposeKey: p.purposeKey,
      label: p.label,
      legalBasis: p.legalBasis,
      outcome: statutory ? 'STATUTORY' : 'GRANTED',
      noticeVersionId: p.noticeVersionId,
      recordFolder: rel.join('/'),
      fileCount: files.length,
      retentionUntil,
    });
  }
  const lines = record.purposes
    .filter((p) => p.legalBasis === 'CONSENT' && p.granted === true)
    .map((p) => ({
      type: 'CONSENT_EVENT',
      eventId: p.consentEventId,
      status: 'GRANTED',
      consentRefId: record.consentRefId,
      subjectKey: record.subjectKey,
      purposeId: p.purposeId,
      purposeKey: p.purposeKey,
      noticeVersionId: p.noticeVersionId,
      language: record.language,
      captureChannel: record.captureChannel,
      occurredAt: record.submittedAt,
      writtenAt,
    }));
  if (lines.length > 0) {
    await appendFile(
      join(root, '01_consent_records', 'consent_events.jsonl'),
      lines.map((l) => JSON.stringify(l)).join('\n') + '\n',
    );
  }
  await writeFile(
    join(root, '01_consent_records', 'receipts', `${record.consentRefId}.json`),
    JSON.stringify(
      {
        consentRefId: record.consentRefId,
        subjectKey: record.subjectKey,
        customerName,
        contact: record.contact,
        localReference: record.localReference,
        captureChannel: record.captureChannel,
        language: record.language,
        submittedAt: record.submittedAt,
        writtenAt,
        form: record.form,
        businessName: record.businessName,
        publishedContacts: record.contacts,
        purposes: outcomes,
        discardedFields: record.purposes
          .filter((p) => !purposeIsKept(p))
          .reduce((n, p) => n + p.fields.length, 0),
      },
      null,
      2,
    ),
  );
}

/** All text drawn in a pdfkit PDF (streams inflated; pdfkit writes text as hex). */
export function pdfText(pdf: Buffer): string {
  const raw = pdf.toString('latin1');
  let out = '';
  const re = /stream\r?\n/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw))) {
    const start = m.index + m[0].length;
    const end = raw.indexOf('endstream', start);
    if (end < 0) break;
    let body = Buffer.from(raw.slice(start, end), 'latin1');
    try {
      body = inflateSync(body);
    } catch {
      // not compressed
    }
    out += body.toString('latin1');
  }
  // Each [<hex> kern <hex> ...] TJ / <hex> Tj operation -> one line of text.
  const lines: string[] = [];
  for (const op of out.matchAll(/\[([^\]]*)\]\s*TJ|<([0-9a-fA-F]+)>\s*Tj/g)) {
    const chunks =
      op[1] !== undefined ? [...op[1].matchAll(/<([0-9a-fA-F]+)>/g)].map((c) => c[1]!) : [op[2]!];
    lines.push(chunks.map((h) => Buffer.from(h, 'hex').toString('latin1')).join(''));
  }
  return lines.join('\n');
}
