import ExcelJS from 'exceljs';
import { NotFoundException } from '@nestjs/common';
import { ConsentFormExportService, exportFilename } from './consent-form-export.service';
import { VALUE_HELD_ON_GATEWAY, renderSubmissionsXlsx } from './consent-form-export-xlsx';

/**
 * The submissions spreadsheet.
 *
 * Two things these tests exist to hold in place. First, what the sheet may
 * contain: this platform has never held a submitted field value, so the
 * export says so in the cell rather than leaving it blank, and it carries no
 * internal id of any kind. The spreadsheet is a download only; the
 * business's own copies are made by the Gateway into the vault's 05_exports.
 */

const FORM = '11111111-1111-4111-8111-111111111111';

async function readSheet(buffer: Buffer): Promise<string[][]> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer as unknown as ArrayBuffer);
  const sheet = wb.worksheets[0]!;
  const rows: string[][] = [];
  sheet.eachRow((row) => {
    const values = row.values as unknown[];
    rows.push(values.slice(1).map((v) => (v instanceof Date ? v.toISOString() : String(v ?? ''))));
  });
  return rows;
}

describe('rendering the spreadsheet', () => {
  const base = {
    organisationName: 'Hotel Sunrise',
    formName: 'Guest check-in',
    generatedAt: new Date('2026-11-01T10:00:00.000Z'),
    purposeNames: ['Marketing emails'],
    fields: [
      { label: 'Full name', isFile: false },
      { label: 'Passport photo', isFile: true },
    ],
    submissions: [
      {
        submittedAt: new Date('2026-10-30T09:15:00.000Z'),
        channel: 'link',
        customerName: 'Asha Rao',
        answers: [{ purposeName: 'Marketing emails', granted: true }],
        files: [
          {
            fieldLabel: 'Passport photo',
            filename: 'Passport photo - sub-1 - fld-1.jpg',
            byteSize: 204800,
            contentType: 'image/jpeg',
            destination: 'Guest records',
          },
        ],
        deliveryState: 'delivered',
      },
    ],
  };

  it("has one row per submission, with headers from the form's own labels", async () => {
    const rows = await readSheet(await renderSubmissionsXlsx(base));
    const header = rows[3]!;
    expect(header[0]).toBe('Submitted at');
    expect(header).toContain('Consent ref');
    expect(header).toContain('Consent: Marketing emails');
    expect(header).toContain('Full name');
    expect(header).toContain('Passport photo — file');
    // Four rows of preamble/header, then exactly one data row.
    expect(rows).toHaveLength(5);
  });

  it('says where a text value actually lives instead of leaving a blank cell', async () => {
    const rows = await readSheet(await renderSubmissionsXlsx(base));
    expect(rows[4]).toContain(VALUE_HELD_ON_GATEWAY);
    // ...and the preamble explains it, so a reader is not left guessing.
    expect(rows[2]!.join(' ')).toContain(VALUE_HELD_ON_GATEWAY);
  });

  it('lists a file by name, size, type and destination — never its bytes', async () => {
    const buffer = await renderSubmissionsXlsx(base);
    const rows = await readSheet(buffer);
    const row = rows[4]!;
    expect(row).toContain('Passport photo - sub-1 - fld-1.jpg');
    expect(row).toContain('200 KB');
    expect(row).toContain('image/jpeg');
    expect(row).toContain('Guest records');
    // A base64 image would show up as a long opaque run; nothing of the kind
    // is in the sheet.
    expect(row.join(' ')).not.toMatch(/[A-Za-z0-9+/]{120,}/);
  });

  it('carries no internal id: not a form id, a root id, a submission id or a subject ref', async () => {
    const rows = await readSheet(await renderSubmissionsXlsx(base));
    const all = rows.flat().join(' ');
    expect(all).not.toContain(FORM);
    // The generated FILENAME legitimately contains the submission id (that is
    // what makes a file unique on disk) — but no id appears as a column.
    expect(all).not.toMatch(/subject_ref|subjectRef/);
    expect(all).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/);
  });

  it('disambiguates duplicate field labels instead of producing two identical headers', async () => {
    const rows = await readSheet(
      await renderSubmissionsXlsx({
        ...base,
        fields: [
          { label: 'Photo', isFile: true },
          { label: 'Photo', isFile: true },
        ],
      }),
    );
    const header = rows[3]!;
    expect(header).toContain('Photo — file');
    expect(header).toContain('Photo (2) — file');
  });

  it('handles a submission with nothing in it: no name, no files, an answer it predates', async () => {
    const rows = await readSheet(
      await renderSubmissionsXlsx({
        ...base,
        purposeNames: ['Marketing emails', 'Added later'],
        submissions: [
          {
            submittedAt: new Date('2026-10-01T00:00:00.000Z'),
            channel: 'widget',
            customerName: null,
            answers: [{ purposeName: 'Marketing emails', granted: false }],
            files: [],
            deliveryState: 'pending',
          },
        ],
      }),
    );
    const row = rows[4]!;
    expect(row).toContain('Website');
    expect(row).toContain('No'); // declined
    // The consent item this submission predates is blank, NOT reported as a
    // decline — a missing answer and a refusal are different facts.
    expect(row.filter((c) => c === 'No')).toHaveLength(1);
    expect(row).toContain('Waiting');
  });

  it('survives special characters in labels and names without breaking the workbook', async () => {
    const buffer = await renderSubmissionsXlsx({
      ...base,
      formName: 'Guest "check-in" <2026> & co',
      fields: [{ label: 'Name =SUM(A1:A9) ü 😀', isFile: false }],
      submissions: [{ ...base.submissions[0]!, customerName: "O'Brien <script>" }],
    });
    const rows = await readSheet(buffer);
    expect(rows[3]!.join(' ')).toContain('=SUM(A1:A9)');
    expect(rows[4]!.join(' ')).toContain("O'Brien <script>");
  });

  it('a form with many fields still gets correct merged-title columns (past Z)', async () => {
    const many = Array.from({ length: 12 }, (_v, i) => ({ label: `Doc ${i}`, isFile: true }));
    await expect(renderSubmissionsXlsx({ ...base, fields: many })).resolves.toBeInstanceOf(Buffer);
  });

  it('renders an empty form without a sheet full of nothing', async () => {
    const rows = await readSheet(await renderSubmissionsXlsx({ ...base, submissions: [] }));
    expect(rows).toHaveLength(4); // preamble + header only
    expect(rows[2]!.join(' ')).toContain('0 submission(s)');
  });
});

describe('the download filename', () => {
  it('is built from the form name, with anything that is not plain text stripped', () => {
    expect(exportFilename('Guest check-in', new Date('2026-11-01T00:00:00Z'))).toBe(
      'Guest check-in submissions 2026-11-01.xlsx',
    );
  });

  it('cannot carry a path, a quote or a traversal into a Content-Disposition header', () => {
    const name = exportFilename('../../etc/"passwd"', new Date('2026-11-01T00:00:00Z'));
    expect(name).not.toMatch(/[\\/"]/);
    expect(name).not.toContain('..');
  });

  it('falls back to a usable name when the form name has nothing usable in it', () => {
    expect(exportFilename('«»', new Date('2026-11-01T00:00:00Z'))).toBe(
      'consent-form submissions 2026-11-01.xlsx',
    );
  });
});

describe('ConsentFormExportService.renderXlsx', () => {
  function service(form: Record<string, unknown> | null = { id: FORM, name: 'Guest check-in' }) {
    const repo = {
      getForm: async () => form,
      listRows: async () => [],
      listCustomerFields: async () => [],
      listSubmissions: async () => [],
      listSubmissionFiles: async () => [],
    };
    return new ConsentFormExportService(
      repo as never,
      { latestStatuses: async () => new Map() } as never,
      { annotate: () => undefined } as never,
    );
  }

  it('a form that does not exist is a 404, never a silent success', async () => {
    await expect(service(null).renderXlsx(FORM)).rejects.toThrow(NotFoundException);
  });

  it('generating an export writes nothing to the submissions it reads', async () => {
    // The repository stub exposes no write method at all; a render that tried
    // to mutate anything would throw.
    await expect(service().renderXlsx(FORM)).resolves.toMatchObject({
      filename: expect.stringContaining('.xlsx'),
    });
  });
});
