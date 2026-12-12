/**
 * One register sheet in the reference workbook's layout ("DPDP Artifacts
 * (4).xlsx"): title rows, the column headers on the register's fixed header
 * row, then one record per row. Used for the vault's register workbooks, the
 * downloadable templates, exports, and reading uploaded files — one reader
 * and one writer for all seven registers.
 *
 * Reading is deliberately simple: the sheet is found by its reference name
 * (or a known alias), the headers must be exactly the register's columns in
 * the register's order (case and extra spaces aside), and each cell is mapped
 * by its column position. Formulas are never evaluated (the stored result is
 * read as plain text), and macros or links in an uploaded file are ignored.
 *
 * Writing uses real Excel dates and numbers where the column holds them,
 * text for everything else (so a value such as "=SUM(...)" or "00123" stays
 * text, never a formula or a number), a bold shaded header row, frozen
 * headers, filters, wrapped text and sensible column widths.
 */
import ExcelJS from 'exceljs';
import * as XLSX from 'xlsx';
import {
  REGISTERS,
  columnLetter,
  excelSerialToIsoDate,
  formatRegisterDate,
  normaliseRegisterRow,
  normaliseSheetText,
  parseRegisterDate,
  sheetIsRegister,
  type RegisterColumn,
  type RegisterFieldValues,
  type RegisterKey,
  type RegisterValueProblem,
} from '@dpdp/shared';

export const MAX_IMPORT_BYTES = 10 * 1024 * 1024;
export const MAX_IMPORT_ROWS = 5000;

export interface SheetRow {
  /** 1-based worksheet row. */
  sheetRow: number;
  /** Normalised values (dates 'YYYY-MM-DD'); a value that could not be
   *  normalised is kept exactly as found. */
  values: RegisterFieldValues;
  problems: RegisterValueProblem[];
}

export interface SheetRead {
  /** Null when the headers are the register's columns in order. */
  problem: string | null;
  rows: SheetRow[];
}

// --- reading ---------------------------------------------------------------------------

/** Opens an .xlsx safely: no formulas evaluated, no macros, no external links. */
export function openWorkbook(bytes: Buffer): XLSX.WorkBook {
  if (bytes.length > MAX_IMPORT_BYTES) throw new Error('REGISTER_FILE_TOO_LARGE');
  // An .xlsx is a ZIP; refuse anything else (old .xls, CSV, HTML pretending).
  if (bytes.length < 4 || bytes.readUInt32LE(0) !== 0x04034b50)
    throw new Error('REGISTER_FILE_NOT_XLSX');
  try {
    const wb = XLSX.read(bytes, {
      type: 'buffer',
      cellFormula: false,
      cellHTML: false,
      cellDates: false,
      bookVBA: true,
    });
    if ((wb as { vbaraw?: unknown }).vbaraw) throw new Error('REGISTER_FILE_HAS_MACROS');
    return wb;
  } catch (err) {
    if (err instanceof Error && err.message === 'REGISTER_FILE_HAS_MACROS') throw err;
    throw new Error('REGISTER_FILE_UNREADABLE');
  }
}

/** The worksheet holding this register, by name (or the only sheet, if its headers fit). */
export function findRegisterSheet(
  wb: XLSX.WorkBook,
  key: RegisterKey,
  allowSingleSheet: boolean,
): { name: string; sheet: XLSX.WorkSheet } | null {
  const name = wb.SheetNames.find((n) => sheetIsRegister(n, key));
  if (name) return { name, sheet: wb.Sheets[name]! };
  if (allowSingleSheet) {
    const data = wb.SheetNames.filter((n) => normaliseSheetText(n) !== 'about');
    if (data.length === 1) return { name: data[0]!, sheet: wb.Sheets[data[0]!]! };
  }
  return null;
}

function cellText(cell: XLSX.CellObject | undefined, column: RegisterColumn | null): string {
  if (!cell || cell.v === undefined || cell.v === null) return '';
  if (cell.t === 'n' && typeof cell.v === 'number') {
    if (column?.input === 'date') return excelSerialToIsoDate(cell.v) ?? String(cell.v);
    // An identifier kept with a "00000" format keeps its leading zeros.
    if (typeof cell.z === 'string' && /^0+$/.test(cell.z) && cell.w) return cell.w;
    return Number.isInteger(cell.v) ? cell.v.toFixed(0) : String(cell.v);
  }
  if (cell.t === 'b') return cell.v ? 'Yes' : 'No';
  if (cell.t === 'd' && cell.v instanceof Date) return cell.v.toISOString().slice(0, 10);
  if (cell.t === 'e') return '';
  return String(cell.v);
}

/**
 * Reads a register sheet: checks the header row, then maps every non-empty
 * row below it by column position. Rows above the header (titles, notes) are
 * never data.
 */
export function readRegisterSheet(ws: XLSX.WorkSheet, key: RegisterKey): SheetRead {
  const def = REGISTERS[key];
  const headerIndex = def.headerRow - 1;
  const range = ws['!ref'] ? XLSX.utils.decode_range(ws['!ref']) : null;
  if (!range) return { problem: 'The sheet is empty.', rows: [] };

  const mismatches: string[] = [];
  def.columns.forEach((c, i) => {
    const found = cellText(ws[XLSX.utils.encode_cell({ r: headerIndex, c: i })], null);
    if (normaliseSheetText(found) !== normaliseSheetText(c.name)) {
      mismatches.push(
        `column ${columnLetter(i)} (row ${def.headerRow}) should be "${c.name}" but is ${found ? `"${found.trim()}"` : 'empty'}`,
      );
    }
  });
  for (let c = def.columns.length; c <= range.e.c; c += 1) {
    const extra = cellText(ws[XLSX.utils.encode_cell({ r: headerIndex, c })], null).trim();
    if (extra) mismatches.push(`column ${columnLetter(c)} "${extra}" is not part of this register`);
  }
  if (mismatches.length > 0) {
    return {
      problem: `The column headings do not match the ${def.title} template: ${mismatches.slice(0, 4).join('; ')}${mismatches.length > 4 ? ` (and ${mismatches.length - 4} more)` : ''}.`,
      rows: [],
    };
  }

  const rows: SheetRow[] = [];
  const lastRow = Math.min(range.e.r, headerIndex + MAX_IMPORT_ROWS + 1000);
  for (let r = headerIndex + 1; r <= lastRow; r += 1) {
    const raw: Record<string, string> = {};
    let any = false;
    def.columns.forEach((c, i) => {
      const text = cellText(ws[XLSX.utils.encode_cell({ r, c: i })], c);
      if (text.trim()) any = true;
      raw[c.name] = text;
    });
    const stray: RegisterValueProblem[] = [];
    for (let c = def.columns.length; c <= range.e.c; c += 1) {
      if (cellText(ws[XLSX.utils.encode_cell({ r, c })], null).trim()) {
        any = true;
        stray.push({
          column: columnLetter(c),
          problem: 'has a value but is not a column of this register.',
        });
      }
    }
    if (!any) continue;
    const { values, problems } = canonicalRow(key, raw);
    rows.push({ sheetRow: r + 1, values, problems: [...problems, ...stray] });
  }
  return { problem: null, rows };
}

/**
 * The one canonical form of a row's values (what is written, and what reading
 * the written cell gives back): normalised where possible; a value that could
 * not be normalised is kept as found, with its problem reported.
 */
export function canonicalRow(
  key: RegisterKey,
  raw: Record<string, string>,
): { values: RegisterFieldValues; problems: RegisterValueProblem[] } {
  const known = new Set(REGISTERS[key].columns.map((c) => c.name));
  const input = Object.fromEntries(Object.entries(raw).filter(([k]) => known.has(k)));
  const { values, problems } = normaliseRegisterRow(key, input);
  for (const p of problems) {
    const original = input[p.column];
    if (original !== undefined && original.trim()) values[p.column] = original.trim();
  }
  return { values, problems };
}

// --- writing --------------------------------------------------------------------------

const HEADER_FILL = 'FFDDE7F3';
const HEADER_BORDER = 'FFAFC1D6';
const CELL_BORDER = 'FFD9DEE5';
const TITLE_COLOR = 'FF1F3A5F';
const NOTE_COLOR = 'FF5B6675';

export interface RegisterSheetContent {
  organisation: string;
  /** Rows of values (dates 'YYYY-MM-DD'). */
  rows: RegisterFieldValues[];
  /** Third title line: when the file was updated, or how to fill a template. */
  note: string;
}

function cellValue(column: RegisterColumn, value: string): ExcelJS.CellValue {
  if (!value) return null;
  if (column.input === 'date') {
    const iso = /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : parseRegisterDate(value);
    if (iso) {
      const [y, m, d] = iso.split('-').map(Number) as [number, number, number];
      return new Date(Date.UTC(y, m - 1, d));
    }
  }
  if (column.input === 'number' && /^-?\d{1,15}(\.\d+)?$/.test(value)) return Number(value);
  return value;
}

/** Adds one register sheet, laid out exactly like the reference workbook. */
export function addRegisterSheet(
  wb: ExcelJS.Workbook,
  key: RegisterKey,
  content: RegisterSheetContent,
): ExcelJS.Worksheet {
  const def = REGISTERS[key];
  const columns = def.columns;
  const ws = wb.addWorksheet(def.sheetName, {
    views: [{ state: 'frozen', xSplit: 1, ySplit: def.headerRow }],
  });

  // Title rows above the headers (as many as the reference has).
  const titles = [def.title, content.organisation, content.note];
  for (let i = 0; i < def.headerRow - 1; i += 1) {
    const text = titles[i] ?? '';
    const row = ws.getRow(i + 1);
    if (text) row.getCell(1).value = text;
    if (i === 0) row.font = { bold: true, size: 14, color: { argb: TITLE_COLOR } };
    else if (i === 1) row.font = { bold: true, size: 11, color: { argb: NOTE_COLOR } };
    else row.font = { italic: true, size: 9, color: { argb: NOTE_COLOR } };
  }

  const header = ws.getRow(def.headerRow);
  columns.forEach((c, i) => {
    const cell = header.getCell(i + 1);
    cell.value = c.name;
    cell.font = { bold: true, size: 10, color: { argb: 'FF1F2937' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: HEADER_FILL } };
    cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
    cell.border = thin(HEADER_BORDER);
  });
  header.height = 32;

  content.rows.forEach((values, n) => {
    const row = ws.getRow(def.headerRow + 1 + n);
    columns.forEach((c, i) => {
      const cell = row.getCell(i + 1);
      cell.value = cellValue(c, values[c.name] ?? '');
      cell.alignment = { vertical: 'top', wrapText: true };
      cell.border = thin(CELL_BORDER);
      cell.font = { size: 10 };
      if (c.input === 'date') cell.numFmt = 'dd-mmm-yyyy';
      else if (c.input === 'number') cell.numFmt = '#,##0';
      else cell.numFmt = '@';
    });
  });

  columns.forEach((c, i) => {
    const longest = Math.max(
      c.name.length,
      ...content.rows.map((r) => {
        const v = r[c.name] ?? '';
        return c.input === 'date' ? formatRegisterDate(v).length : Math.min(v.length, 60);
      }),
    );
    const wide = c.input === 'textarea' ? 40 : 14;
    ws.getColumn(i + 1).width = Math.max(
      wide,
      Math.min(longest + 3, c.input === 'textarea' ? 60 : 42),
    );
  });

  const lastRow = def.headerRow + Math.max(1, content.rows.length);
  ws.autoFilter = `A${def.headerRow}:${columnLetter(columns.length - 1)}${lastRow}`;
  return ws;
}

function thin(argb: string): Partial<ExcelJS.Borders> {
  const side = { style: 'thin' as const, color: { argb } };
  return { top: side, left: side, bottom: side, right: side };
}

export function newWorkbook(): ExcelJS.Workbook {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'DPDP Gateway';
  wb.created = new Date();
  return wb;
}

export async function workbookBytes(wb: ExcelJS.Workbook): Promise<Buffer> {
  return Buffer.from(await wb.xlsx.writeBuffer());
}

/** A short explanatory sheet for a vault workbook. */
export function addAboutSheet(wb: ExcelJS.Workbook, lines: string[], updatedAt: string): void {
  const ws = wb.addWorksheet('About');
  ws.getColumn(1).width = 110;
  ws.getRow(1).getCell(1).value = 'About this file';
  ws.getRow(1).font = { bold: true, size: 12, color: { argb: TITLE_COLOR } };
  lines.forEach((l, i) => {
    ws.getRow(i + 3).getCell(1).value = l;
    ws.getRow(i + 3).getCell(1).alignment = { wrapText: true };
  });
  ws.getRow(lines.length + 4).getCell(1).value = `Last updated: ${updatedAt}`;
}

/** "16-Jul-2026 14:05" (India time) for title notes. */
export function noteTime(date: Date): string {
  const ist = new Date(date.getTime() + 330 * 60_000);
  const iso = ist.toISOString();
  return `${formatRegisterDate(iso.slice(0, 10))} ${iso.slice(11, 16)} IST`;
}
