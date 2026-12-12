/**
 * The seven register workbooks as the business's own store of record for
 * register ENTRIES (records added or imported in DPDP), merged with the
 * PLATFORM rows DPDP's modules produce (see shared/src/registers.ts).
 *
 *   <vault>\01_Registers\<folder>\<file>.xlsx      the register (one sheet in
 *                                                  the reference layout)
 *   <vault>\03_Backups\<folder>\<file>_<time>.xlsx.enc   encrypted generations
 *   <vault>\04_System\registers\<register>.json    technical index: per row
 *        only SHA-256 hashes (identity, content), its origin and timestamps —
 *        never a cell value.
 *
 * Who is authoritative for what:
 *   - a PLATFORM row is regenerated from DPDP at every sync (its module and
 *     its register fields are the source of truth; personal columns come
 *     from this vault);
 *   - an ENTRY (or a predefined checklist control) is authoritative HERE: the
 *     sync keeps it exactly as it is in the workbook, so a sync can never
 *     overwrite an entered or imported value with blank or stale data;
 *   - a row typed straight into Excel is kept and shown as "not confirmed"
 *     until someone saves it through DPDP (then it is validated and becomes
 *     an entry). An entry edited in Excel is kept, and flagged until saved
 *     through DPDP. A platform row edited in Excel is replaced by DPDP's
 *     version at the next sync (the previous file stays in 03_Backups).
 *
 * Every change is one atomic workbook write (temp file + rename) under the
 * single vault writer lock, followed by an encrypted backup. A workbook open
 * in Excel cannot be replaced: the change is refused with REGISTER_WORKBOOK_LOCKED
 * and nothing is changed.
 */
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, readdir, rm, stat } from 'node:fs/promises';
import * as XLSX from 'xlsx';
import {
  CHECKLIST_CONTROLS,
  REGISTERS,
  REGISTER_KEYS,
  normaliseRegisterRow,
  registerKeptInVault,
  registerRowIdentity,
  type RegisterFieldValues,
  type RegisterImportPreview,
  type RegisterImportResult,
  type RegisterImportSheetPreview,
  type RegisterKey,
  type RegisterValueProblem,
  type RegisterViewPage,
  type RegisterViewRow,
  type RegisterImportMode,
} from '@dpdp/shared';
import {
  backupKeyAvailable,
  decryptBackup,
  encryptBackup,
  ENCRYPTED_SUFFIX,
} from './backup-crypto';
import {
  loadConsentStoreForWrite,
  loadConsentStoreReadOnly,
  saveConsentStore,
  stampOf,
  workbookPath as consentWorkbookPath,
} from './consent-workbook';
import {
  MAX_IMPORT_ROWS,
  addAboutSheet,
  addRegisterSheet,
  canonicalRow,
  findRegisterSheet,
  newWorkbook,
  noteTime,
  openWorkbook,
  readRegisterSheet,
  workbookBytes,
  type SheetRow,
} from './register-book';
import {
  BACKUPS_DIR,
  SYSTEM_DIR,
  exists,
  isLockedError,
  vaultPath,
  withVaultLock,
  writeFileAtomically,
} from './vault-store';

export const REGISTER_BACKUP_GENERATIONS = 10;
const IMPORT_TTL_MS = 15 * 60_000;
const MAX_STAGED_IMPORTS = 5;

/** A failure the browser can be told about, with an HTTP status. */
export class RegisterError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly problems: RegisterValueProblem[] = [],
  ) {
    super(message);
    this.name = 'RegisterError';
  }
}

// --- the technical index --------------------------------------------------------------

interface IndexRow {
  /** Stable id: the DPDP record id (platform) or a random id (entry). */
  id: string;
  kind: 'platform' | 'entry' | 'template';
  identity: string;
  hash: string;
  addedBy?: 'manual' | 'import';
  createdAt: string;
  updatedAt: string;
}

interface RegisterIndex {
  format: 'dpdp-register-index';
  version: 1;
  register: RegisterKey;
  rows: IndexRow[];
}

function indexPath(root: string, key: RegisterKey): string {
  return vaultPath(root, SYSTEM_DIR, 'registers', `${key}.json`);
}

async function readIndex(root: string, key: RegisterKey): Promise<RegisterIndex | null> {
  try {
    const parsed = JSON.parse(await readFile(indexPath(root, key), 'utf8')) as RegisterIndex;
    if (parsed.format !== 'dpdp-register-index' || !Array.isArray(parsed.rows)) return null;
    return parsed;
  } catch {
    return null;
  }
}

async function writeIndex(root: string, index: RegisterIndex): Promise<void> {
  await mkdir(vaultPath(root, SYSTEM_DIR, 'registers'), { recursive: true });
  await writeFileAtomically(indexPath(root, index.register), JSON.stringify(index, null, 1));
}

function sha(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** Hash of a row's content (canonical values, in column order). */
export function rowHash(key: RegisterKey, values: RegisterFieldValues): string {
  return sha(JSON.stringify(REGISTERS[key].columns.map((c) => values[c.name] ?? '')));
}

/**
 * Whether the key columns name ONE record (a register with an ID column:
 * same Consent ID + purpose, same Incident ID … is the same record). Data
 * Inventory has no ID: two legitimate records may share Department, Business
 * Process, Application/System and Dataset Name, so there only an exact
 * repeat is a duplicate.
 */
function keyIsUnique(key: RegisterKey): boolean {
  return !!REGISTERS[key].idColumn;
}

/** Hash of a row's identity (its key columns), '' when they are all blank. */
export function identityHash(key: RegisterKey, values: RegisterFieldValues): string {
  const identity = registerRowIdentity(key, values);
  return identity ? sha(`${key}␟${identity}`) : '';
}

// --- loading ---------------------------------------------------------------------------

export interface LoadedRegister {
  key: RegisterKey;
  exists: boolean;
  updatedAt: string | null;
  organisation: string;
  rows: RegisterViewRow[];
  index: RegisterIndex | null;
  /** The file was in an earlier layout (or unreadable) and only held DPDP rows. */
  legacy: boolean;
}

function registerFile(root: string, key: RegisterKey): string {
  if (key === 'consent') return consentWorkbookPath(root);
  const def = REGISTERS[key];
  return vaultPath(root, '01_Registers', def.folder, def.fileName);
}

function backupFolder(root: string, key: RegisterKey): string {
  return vaultPath(root, BACKUPS_DIR, REGISTERS[key].folder);
}

function backupBase(key: RegisterKey): string {
  return REGISTERS[key].fileName.replace(/\.xlsx$/, '');
}

async function listRegisterBackups(root: string, key: RegisterKey): Promise<string[]> {
  const re = new RegExp(`^${backupBase(key)}_\\d{8}-\\d{9}(_\\d+)?\\.xlsx\\.enc$`);
  try {
    return (await readdir(backupFolder(root, key)))
      .filter((n) => re.test(n))
      .sort()
      .reverse();
  } catch {
    return [];
  }
}

function parseRegisterFile(
  key: RegisterKey,
  bytes: Buffer,
): { rows: SheetRow[]; organisation: string; legacy: boolean } | null {
  let wb: XLSX.WorkBook;
  try {
    wb = XLSX.read(bytes, { type: 'buffer', cellFormula: false, cellHTML: false });
  } catch {
    return null;
  }
  const found = findRegisterSheet(wb, key, false);
  // Before the reference layout, each file had one sheet named "Register".
  if (!found) return wb.Sheets['Register'] ? { rows: [], organisation: '', legacy: true } : null;
  const read = readRegisterSheet(found.sheet, key);
  const organisation =
    REGISTERS[key].headerRow > 2 ? String(found.sheet['A2']?.v ?? '').trim() : '';
  return read.problem
    ? { rows: [], organisation, legacy: true }
    : { rows: read.rows, organisation, legacy: false };
}

async function newestBackupRows(
  root: string,
  key: RegisterKey,
): Promise<{
  name: string;
  bytes: Buffer;
  parsed: NonNullable<ReturnType<typeof parseRegisterFile>>;
} | null> {
  if (!backupKeyAvailable()) return null;
  for (const name of await listRegisterBackups(root, key)) {
    try {
      const bytes = decryptBackup(await readFile(vaultPath(backupFolder(root, key), name)));
      const parsed = parseRegisterFile(key, bytes);
      if (parsed && !parsed.legacy) return { name, bytes, parsed };
    } catch {
      // try the next older one
    }
  }
  return null;
}

/** Matches workbook rows to the index: origin, stable key, edited-outside flag. */
function resolveRows(
  key: RegisterKey,
  sheetRows: SheetRow[],
  index: RegisterIndex | null,
): RegisterViewRow[] {
  const used = new Set<string>();
  const byHash = new Map<string, IndexRow[]>();
  const byIdentity = new Map<string, IndexRow[]>();
  for (const row of index?.rows ?? []) {
    byHash.set(row.hash, [...(byHash.get(row.hash) ?? []), row]);
    if (row.identity) byIdentity.set(row.identity, [...(byIdentity.get(row.identity) ?? []), row]);
  }
  // Pass 1: rows exactly as DPDP last wrote them. Pass 2: rows changed in
  // Excel, matched by their key columns — only against what pass 1 left, so
  // a new row sharing a key never takes over another record's identity.
  const hashes = sheetRows.map((s) => rowHash(key, s.values));
  const exact = sheetRows.map((_, i) => {
    const m = (byHash.get(hashes[i]!) ?? []).find((r) => !used.has(r.id));
    if (m) used.add(m.id);
    return m;
  });
  return sheetRows.map((s, i) => {
    const hash = hashes[i]!;
    const identity = identityHash(key, s.values);
    let match = exact[i];
    let changed = false;
    if (!match && identity) {
      match = (byIdentity.get(identity) ?? []).find((r) => !used.has(r.id));
      changed = !!match;
      if (match) used.add(match.id);
    }
    const origin: RegisterViewRow['origin'] = match ? match.kind : index ? 'external' : 'platform'; // a workbook from before this version held only DPDP rows
    return {
      rowKey: match
        ? `${match.kind === 'platform' ? 'p' : 'e'}:${match.id}`
        : `x:${(identity || hash).slice(0, 24)}:${s.sheetRow}`,
      origin,
      platformId: match?.kind === 'platform' ? match.id : null,
      addedBy: match?.addedBy ?? null,
      changedOutsideDpdp: changed,
      sheetRow: s.sheetRow,
      contentHash: hash,
      values: s.values,
    };
  });
}

const cache = new Map<string, { stamp: string; loaded: LoadedRegister }>();

async function fileStamp(file: string): Promise<string> {
  return stat(file).then(
    (s) => `${s.mtimeMs}:${s.size}`,
    () => 'missing',
  );
}

/**
 * The workbook's bytes. A workbook opened by a program that shares nothing
 * (not even reading) is "locked" — never "failed", never "empty".
 */
function readWorkbook(file: string, key: RegisterKey): Promise<Buffer> {
  return lockedAsRegisterError(key, () => readFile(file));
}

async function lockedAsRegisterError<T>(key: RegisterKey, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (!(err instanceof RegisterError) && isLockedError(err)) {
      throw new RegisterError(
        423,
        'REGISTER_WORKBOOK_LOCKED',
        `${REGISTERS[key].fileName} is open in another program that blocks reading it. Close it there and try again — nothing was changed.`,
      );
    }
    throw err;
  }
}

/** Reads a register for VIEWING (never writes; a damaged file is read from its newest backup). */
export async function loadRegister(root: string, key: RegisterKey): Promise<LoadedRegister> {
  const file = registerFile(root, key);
  const stamp = `${await fileStamp(file)}|${await fileStamp(indexPath(root, key))}`;
  const cacheKey = `${root.toLowerCase()}|${key}`;
  const hit = cache.get(cacheKey);
  if (hit && hit.stamp === stamp) return hit.loaded;

  const index = await readIndex(root, key);
  const present = await exists(file);
  const updatedAt = present ? (await stat(file)).mtime.toISOString() : null;
  let sheetRows: SheetRow[] = [];
  let organisation = '';
  let legacy = false;
  if (key === 'consent') {
    const store = await lockedAsRegisterError(key, () => loadConsentStoreReadOnly(root));
    sheetRows = (store?.register ?? []).map((values, i) => ({
      sheetRow: REGISTERS.consent.headerRow + 1 + i,
      values: canonicalRow('consent', values).values,
      problems: [],
    }));
    organisation = store?.organisation ?? '';
  } else if (present) {
    const parsed = parseRegisterFile(key, await readWorkbook(file, key));
    const usable = parsed ?? (await newestBackupRows(root, key))?.parsed ?? null;
    if (!usable && index?.rows.some((r) => r.kind !== 'platform')) {
      throw new RegisterError(
        503,
        'REGISTER_WORKBOOK_DAMAGED',
        `${REGISTERS[key].fileName} could not be read and no backup could be opened.`,
      );
    }
    sheetRows = usable?.rows ?? [];
    organisation = usable?.organisation ?? '';
    legacy = usable?.legacy ?? true;
  } else if (index?.rows.some((r) => r.kind !== 'platform')) {
    sheetRows = (await newestBackupRows(root, key))?.parsed.rows ?? [];
  }
  const loaded: LoadedRegister = {
    key,
    exists: present,
    updatedAt,
    organisation,
    rows: resolveRows(key, sheetRows, legacy ? null : index),
    index,
    legacy,
  };
  cache.set(cacheKey, { stamp, loaded });
  return loaded;
}

/**
 * Loads for WRITING (call under withVaultLock): a missing or damaged
 * workbook that held entries is restored from its newest backup first; with
 * no usable backup, writing stops rather than starting an empty register.
 */
async function loadRegisterForWrite(
  root: string,
  key: RegisterKey,
  log: (line: string) => void,
  now: Date,
): Promise<LoadedRegister> {
  if (key === 'consent') {
    // restores a damaged consent workbook
    await lockedAsRegisterError(key, () => loadConsentStoreForWrite(root, log, now));
    return loadRegister(root, key);
  }
  const file = registerFile(root, key);
  const index = await readIndex(root, key);
  const hasEntries = !!index?.rows.some((r) => r.kind !== 'platform');
  const parsed = (await exists(file))
    ? parseRegisterFile(key, await readWorkbook(file, key))
    : null;
  if (!parsed && hasEntries) {
    const backup = await newestBackupRows(root, key);
    if (!backup) {
      throw new RegisterError(
        503,
        'REGISTER_WORKBOOK_UNRECOVERABLE',
        `${REGISTERS[key].fileName} is missing or damaged and no backup could be opened; nothing was changed.`,
      );
    }
    if (await exists(file)) {
      await writeFileAtomically(
        vaultPath(
          backupFolder(root, key),
          `${backupBase(key)}_damaged_${stampOf(now)}.xlsx${ENCRYPTED_SUFFIX}`,
        ),
        encryptBackup(await readFile(file)),
      );
    }
    await mkdir(vaultPath(root, '01_Registers', REGISTERS[key].folder), { recursive: true });
    await writeFileAtomically(file, backup.bytes);
    log(
      `[Registers] ${REGISTERS[key].fileName} was missing or damaged — restored from ${backup.name}.`,
    );
  }
  return loadRegister(root, key);
}

// --- saving ----------------------------------------------------------------------------

function sortRows(key: RegisterKey, rows: RegisterFieldValues[]): RegisterFieldValues[] {
  const keys = REGISTERS[key].keyColumns;
  return [...rows].sort((a, b) => {
    for (const k of keys) {
      const c = (a[k] ?? '').localeCompare(b[k] ?? '', 'en', {
        numeric: true,
        sensitivity: 'base',
      });
      if (c !== 0) return c;
    }
    return 0;
  });
}

export async function buildRegisterFile(
  key: RegisterKey,
  organisation: string,
  rows: RegisterFieldValues[],
  now: Date,
): Promise<Buffer> {
  const wb = newWorkbook();
  addRegisterSheet(wb, key, {
    organisation,
    rows,
    note: `Maintained by the DPDP Gateway. Last updated ${noteTime(now)}.`,
  });
  addAboutSheet(
    wb,
    [
      `${REGISTERS[key].title}: one record per row, in the columns of the DPDP reference register.`,
      'Records created by DPDP workflows are kept up to date automatically; records added or imported in DPDP are kept exactly as entered.',
      'Make changes in DPDP. A change typed directly into this file is kept, but is shown in DPDP as "changed outside DPDP" until it is saved there; DPDP never treats it as a recorded consent, withdrawal or erasure.',
    ],
    now.toISOString(),
  );
  return workbookBytes(wb);
}

/** Writes rows + index (call under withVaultLock). Throws REGISTER_WORKBOOK_LOCKED. */
async function saveRegister(
  root: string,
  key: RegisterKey,
  organisation: string,
  rows: RegisterFieldValues[],
  index: RegisterIndex,
  now: Date,
  options: { requireBackup: boolean },
): Promise<void> {
  const sorted = sortRows(key, rows);
  try {
    if (key === 'consent') {
      const { store } = await loadConsentStoreForWrite(root, () => undefined, now);
      store.register = sorted;
      if (organisation) store.organisation = organisation;
      await saveConsentStore(root, store, { now }); // atomic + encrypted backup
    } else {
      const bytes = await buildRegisterFile(key, organisation, sorted, now);
      const canBackup = backupKeyAvailable();
      if (options.requireBackup && !canBackup) {
        throw new RegisterError(
          503,
          'VAULT_BACKUP_KEY_UNAVAILABLE',
          'The Gateway cannot make its encrypted backup right now, so the register was not changed.',
        );
      }
      const sealed = canBackup ? encryptBackup(bytes) : null;
      await mkdir(vaultPath(root, '01_Registers', REGISTERS[key].folder), { recursive: true });
      await writeFileAtomically(registerFile(root, key), bytes);
      if (sealed) {
        const dir = backupFolder(root, key);
        await mkdir(dir, { recursive: true });
        let name = `${backupBase(key)}_${stampOf(now)}.xlsx${ENCRYPTED_SUFFIX}`;
        for (let n = 2; await exists(vaultPath(dir, name)); n += 1) {
          name = `${backupBase(key)}_${stampOf(now)}_${n}.xlsx${ENCRYPTED_SUFFIX}`;
        }
        await writeFileAtomically(vaultPath(dir, name), sealed);
        for (const old of (await listRegisterBackups(root, key)).slice(
          REGISTER_BACKUP_GENERATIONS,
        )) {
          await rm(vaultPath(dir, old), { force: true });
        }
      }
    }
  } catch (err) {
    if (err instanceof RegisterError) throw err;
    if (isLockedError(err)) {
      throw new RegisterError(
        423,
        'REGISTER_WORKBOOK_LOCKED',
        `${REGISTERS[key].fileName} is open in another program (usually Excel). Close it and try again — nothing was changed.`,
      );
    }
    throw err;
  }
  await writeIndex(root, index);
  cache.delete(`${root.toLowerCase()}|${key}`);
}

function emptyIndex(key: RegisterKey): RegisterIndex {
  return { format: 'dpdp-register-index', version: 1, register: key, rows: [] };
}

/**
 * The index to extend when changing a register. A workbook written before
 * this version has no index (or an older layout): its rows are DPDP's own,
 * so they are recorded as DPDP rows — the next sync replaces them with the
 * current DPDP records — rather than shown as unconfirmed rows.
 */
function baseIndex(key: RegisterKey, loaded: LoadedRegister): RegisterIndex {
  if (loaded.index && !loaded.legacy) return loaded.index;
  const stamp = new Date().toISOString();
  return {
    ...emptyIndex(key),
    rows: loaded.rows.map((r) => ({
      id: `legacy-${randomBytes(6).toString('hex')}`,
      kind: 'platform' as const,
      identity: identityHash(key, r.values),
      hash: rowHash(key, r.values),
      createdAt: stamp,
      updatedAt: stamp,
    })),
  };
}

// --- the sync: platform rows from DPDP + entries kept as they are ------------------------

export interface SyncOutcome {
  key: RegisterKey;
  fileName: string;
  rows: number;
  status: 'written' | 'unchanged' | 'locked' | 'failed';
  error?: string;
  /** Platform rows edited in Excel and replaced by DPDP's version. */
  replacedExternalEdits?: number;
}

/**
 * Regenerates one register's DPDP rows and keeps every entry (call under
 * withVaultLock). Writes only when something changed.
 */
export async function syncRegister(
  root: string,
  key: RegisterKey,
  platform: Array<{ id: string; cells: Record<string, string> }>,
  organisation: string,
  now: Date,
  log: (line: string) => void,
): Promise<SyncOutcome> {
  const def = REGISTERS[key];
  const outcome: SyncOutcome = { key, fileName: def.fileName, rows: 0, status: 'unchanged' };
  try {
    const existedBefore = await exists(registerFile(root, key));
    const loaded = await loadRegisterForWrite(root, key, log, now);
    const oldIndex = loaded.legacy ? null : loaded.index;
    const fresh = platform.map((p) => ({ id: p.id, values: canonicalRow(key, p.cells).values }));
    const freshIdentities = new Set(fresh.map((f) => identityHash(key, f.values)).filter(Boolean));
    const freshHashes = new Set(fresh.map((f) => rowHash(key, f.values)));

    // A row typed in Excel is dropped only when it IS a DPDP record: same ID
    // (registers with an ID column) or, for Data Inventory, identical values.
    const kept = loaded.rows.filter((r) => r.origin !== 'platform');
    const replaced = kept.filter(
      (r) =>
        r.origin === 'external' &&
        (keyIsUnique(key)
          ? freshIdentities.has(identityHash(key, r.values))
          : freshHashes.has(rowHash(key, r.values))),
    );
    const keptRows = kept.filter((r) => !replaced.includes(r));

    const rows: IndexRow[] = [];
    const stamp = now.toISOString();
    const previousPlatform = new Map(
      (oldIndex?.rows ?? []).filter((r) => r.kind === 'platform').map((r) => [r.id, r]),
    );
    for (const f of fresh) {
      const hash = rowHash(key, f.values);
      const before = previousPlatform.get(f.id);
      rows.push({
        id: f.id,
        kind: 'platform',
        identity: identityHash(key, f.values),
        hash,
        createdAt: before?.createdAt ?? stamp,
        updatedAt: before && before.hash === hash ? before.updatedAt : stamp,
      });
    }
    const entryIndex = new Map(
      (oldIndex?.rows ?? []).filter((r) => r.kind !== 'platform').map((r) => [r.id, r]),
    );
    for (const r of keptRows) {
      const id = r.rowKey.slice(2);
      const known = r.rowKey.startsWith('e:') ? entryIndex.get(id) : undefined;
      if (known) rows.push(known);
    }
    let values = [...fresh.map((f) => f.values), ...keptRows.map((r) => r.values)];

    // The checklist starts with its predefined controls (definitions only).
    if (key === 'checklist' && !oldIndex && !loaded.exists) {
      for (const control of CHECKLIST_CONTROLS) {
        const v: RegisterFieldValues = { ...control };
        values.push(v);
        rows.push({
          id: randomBytes(8).toString('hex'),
          kind: 'template',
          identity: identityHash(key, v),
          hash: rowHash(key, v),
          createdAt: stamp,
          updatedAt: stamp,
        });
      }
    }
    values = sortRows(key, values);
    outcome.rows = values.length;

    const current = sortRows(
      key,
      loaded.rows.map((r) => r.values),
    );
    const sameRows = JSON.stringify(current) === JSON.stringify(values);
    const sameIndex =
      !!oldIndex &&
      JSON.stringify(oldIndex.rows.map((r) => [r.id, r.hash]).sort()) ===
        JSON.stringify(rows.map((r) => [r.id, r.hash]).sort());
    const sameOrg = !organisation || organisation === loaded.organisation;
    if (existedBefore && loaded.exists && !loaded.legacy && sameRows && sameIndex && sameOrg) {
      return outcome;
    }

    await saveRegister(
      root,
      key,
      organisation || loaded.organisation,
      values,
      { ...emptyIndex(key), rows },
      now,
      { requireBackup: false },
    );
    outcome.status = 'written';
    if (replaced.length > 0) {
      outcome.replacedExternalEdits = replaced.length;
      log(
        `[Registers] ${def.fileName}: ${replaced.length} row(s) of DPDP records had been edited in Excel and were replaced by DPDP's version (the previous file is in 03_Backups).`,
      );
    }
  } catch (err) {
    outcome.status =
      err instanceof RegisterError && err.code === 'REGISTER_WORKBOOK_LOCKED'
        ? 'locked'
        : isLockedError(err)
          ? 'locked'
          : 'failed';
    outcome.error = err instanceof RegisterError ? err.code : codeOf(err);
  }
  return outcome;
}

function codeOf(err: unknown): string {
  const code = (err as NodeJS.ErrnoException).code;
  if (typeof code === 'string') return code;
  if (err instanceof Error && /^[A-Z_]{3,60}$/.test(err.message)) return err.message;
  return 'WRITE_FAILED';
}

// --- viewing ---------------------------------------------------------------------------

export interface RegisterQuery {
  search?: string;
  column?: string;
  value?: string;
  page?: number;
  pageSize?: number;
  rowKey?: string;
}

export async function readRegisterPage(
  root: string,
  key: RegisterKey,
  query: RegisterQuery,
): Promise<RegisterViewPage> {
  const loaded = await loadRegister(root, key);
  const def = REGISTERS[key];
  let rows = loaded.rows;
  if (query.rowKey) rows = rows.filter((r) => r.rowKey === query.rowKey);
  const search = (query.search ?? '').trim().toLowerCase();
  if (search) {
    rows = rows.filter((r) =>
      def.columns.some((c) => (r.values[c.name] ?? '').toLowerCase().includes(search)),
    );
  }
  if (query.column && query.value !== undefined && query.value !== '') {
    const wanted = query.value.trim().toLowerCase();
    rows = rows.filter((r) => (r.values[query.column!] ?? '').trim().toLowerCase() === wanted);
  }
  const pageSize = Math.min(200, Math.max(5, Math.floor(query.pageSize ?? 25)));
  const pages = Math.max(1, Math.ceil(rows.length / pageSize));
  const page = Math.min(pages, Math.max(1, Math.floor(query.page ?? 1)));
  return {
    register: key,
    total: loaded.rows.length,
    matched: rows.length,
    page,
    pageSize,
    rows: rows.slice((page - 1) * pageSize, page * pageSize),
    workbook: { fileName: def.fileName, exists: loaded.exists, updatedAt: loaded.updatedAt },
  };
}

// --- adding and editing entries ------------------------------------------------------------

/** The next generated identifier: INC-2026-0001, …; checklist C-016, … */
export function nextRegisterId(key: RegisterKey, existing: string[], now: Date): string {
  const def = REGISTERS[key];
  const prefix = def.idPrefix!;
  if (key === 'checklist') {
    const max = existing.reduce((n, id) => {
      const m = /^C-(\d+)$/i.exec(id.trim());
      return m ? Math.max(n, Number(m[1])) : n;
    }, 0);
    return `C-${String(max + 1).padStart(3, '0')}`;
  }
  const year = now.getFullYear();
  const re = new RegExp(`^${prefix}-${year}-(\\d+)$`, 'i');
  const max = existing.reduce((n, id) => {
    const m = re.exec(id.trim());
    return m ? Math.max(n, Number(m[1])) : n;
  }, 0);
  return `${prefix}-${year}-${String(max + 1).padStart(4, '0')}`;
}

function requireVaultRegister(key: RegisterKey): void {
  if (!registerKeptInVault(key)) {
    throw new RegisterError(
      409,
      'REGISTER_KEPT_IN_DPDP',
      'Processors are recorded in DPDP itself; use the processor form.',
    );
  }
}

export interface SaveEntryInput {
  op: 'create' | 'update';
  rowKey?: string;
  /** The row's content hash when the editor opened it (detects a concurrent change). */
  expectedHash?: string;
  values: Record<string, unknown>;
}

export interface SaveEntryResult {
  row: RegisterViewRow;
  generatedId: string | null;
}

export function saveRegisterEntry(
  root: string,
  key: RegisterKey,
  input: SaveEntryInput,
  now = new Date(),
  log: (line: string) => void = () => undefined,
): Promise<SaveEntryResult> {
  const def = REGISTERS[key];
  return withVaultLock(root, async () => {
    requireVaultRegister(key);
    const loaded = await loadRegisterForWrite(root, key, log, now);
    const { values, problems } = normaliseRegisterRow(key, input.values);
    if (problems.length > 0) {
      throw new RegisterError(400, 'INVALID_VALUES', 'Some values need correcting.', problems);
    }
    const index = baseIndex(key, loaded);
    let generatedId: string | null = null;
    let target: RegisterViewRow | undefined;
    if (input.op === 'update') {
      target = loaded.rows.find((r) => r.rowKey === input.rowKey);
      if (!target) {
        throw new RegisterError(
          404,
          'ROW_NOT_FOUND',
          'This record is no longer in the workbook. Refresh and try again.',
        );
      }
      if (target.origin === 'platform') {
        throw new RegisterError(
          409,
          'MANAGED_BY_DPDP',
          'This record comes from a DPDP workflow; edit its register fields on the record itself.',
        );
      }
      if (input.expectedHash && rowHash(key, target.values) !== input.expectedHash) {
        throw new RegisterError(
          409,
          'ROW_CHANGED',
          'This record was changed since you opened it. Refresh to see the current values.',
        );
      }
      if (
        def.idColumn &&
        (target.values[def.idColumn] ?? '') &&
        values[def.idColumn] !== target.values[def.idColumn]
      ) {
        throw new RegisterError(400, 'ID_IMMUTABLE', `"${def.idColumn}" cannot be changed.`, [
          { column: def.idColumn, problem: 'cannot be changed.' },
        ]);
      }
    } else if (def.idColumn && !values[def.idColumn] && def.idPrefix) {
      generatedId = nextRegisterId(
        key,
        loaded.rows.map((r) => r.values[def.idColumn!] ?? ''),
        now,
      );
      values[def.idColumn] = generatedId;
    }
    const identity = identityHash(key, values);
    if (!identity) {
      throw new RegisterError(
        400,
        'IDENTITY_REQUIRED',
        `Fill in at least one of: ${def.keyColumns.join(', ')}.`,
        def.keyColumns.map((c) => ({ column: c, problem: 'identifies the record.' })),
      );
    }
    const hash = rowHash(key, values);
    const clash = loaded.rows.find((r) =>
      r === target
        ? false
        : keyIsUnique(key)
          ? identityHash(key, r.values) === identity
          : rowHash(key, r.values) === hash,
    );
    if (clash) {
      throw new RegisterError(
        409,
        'DUPLICATE_RECORD',
        keyIsUnique(key)
          ? `A record with the same ${def.keyColumns.join(' + ')} already exists (row ${clash.sheetRow}).`
          : `An identical record already exists (row ${clash.sheetRow}).`,
      );
    }

    const stamp = now.toISOString();
    const indexRows = index.rows.filter(
      (r) => target === undefined || `e:${r.id}` !== target.rowKey,
    );
    let entry: IndexRow;
    if (target && target.rowKey.startsWith('e:')) {
      const before = index.rows.find((r) => `e:${r.id}` === target!.rowKey)!;
      entry = { ...before, identity, hash: rowHash(key, values), updatedAt: stamp };
    } else {
      entry = {
        id: randomBytes(8).toString('hex'),
        kind: 'entry',
        identity,
        hash: rowHash(key, values),
        addedBy: 'manual',
        createdAt: stamp,
        updatedAt: stamp,
      };
    }
    indexRows.push(entry);
    // A pre-upgrade index-less workbook: keep the DPDP rows as platform rows
    // until the next sync rewrites them with their ids.
    const all = loaded.rows.filter((r) => r !== target).map((r) => r.values);
    all.push(values);
    await saveRegister(root, key, loaded.organisation, all, { ...index, rows: indexRows }, now, {
      requireBackup: true,
    });
    const after = await loadRegister(root, key);
    const row = after.rows.find((r) => r.rowKey === `e:${entry.id}`);
    if (!row)
      throw new RegisterError(500, 'NOT_SAVED', 'The record could not be read back after saving.');
    return { row, generatedId };
  });
}

// --- import: preview (nothing written) and commit ---------------------------------------------

interface StagedRow {
  sheetRow: number;
  values: RegisterFieldValues;
  identity: string;
  /** file: repeated in this file · identical: already in the register as is ·
   *  conflict: same key as an existing record, different values. */
  duplicate: 'file' | 'identical' | 'conflict' | null;
}

interface StagedImport {
  id: string;
  root: string;
  fileName: string;
  expiresAt: number;
  sheets: Array<{ key: RegisterKey; rows: StagedRow[] }>;
}

const staged = new Map<string, StagedImport>();

function sweepStaged(now: number): void {
  for (const [id, s] of staged) if (s.expiresAt <= now) staged.delete(id);
  while (staged.size >= MAX_STAGED_IMPORTS) staged.delete(staged.keys().next().value!);
}

/**
 * Reads an uploaded workbook (one register, or the complete seven-sheet
 * workbook) and checks every row. Nothing is written: the checked rows are
 * held in this process's memory only, for IMPORT_TTL_MS, until committed.
 */
export async function previewRegisterImport(
  root: string,
  target: RegisterKey | 'all',
  fileName: string,
  bytes: Buffer,
  now = new Date(),
): Promise<RegisterImportPreview> {
  let wb: XLSX.WorkBook;
  try {
    wb = openWorkbook(bytes);
  } catch (err) {
    const code = err instanceof Error ? err.message : 'REGISTER_FILE_UNREADABLE';
    const message: Record<string, string> = {
      REGISTER_FILE_TOO_LARGE: 'The file is larger than 10 MB.',
      REGISTER_FILE_NOT_XLSX:
        'This is not an Excel workbook (.xlsx). Save it as "Excel Workbook" and try again.',
      REGISTER_FILE_HAS_MACROS:
        'The file contains macros. Save it as a plain .xlsx workbook (no macros) and try again.',
    };
    throw new RegisterError(
      400,
      code,
      message[code] ?? 'The file could not be read as an Excel workbook.',
    );
  }

  const keys = target === 'all' ? [...REGISTER_KEYS] : [target];
  const previews: RegisterImportSheetPreview[] = [];
  const stagedSheets: StagedImport['sheets'] = [];
  const processorRows: NonNullable<RegisterImportPreview['processorRows']> = [];
  for (const key of keys) {
    const def = REGISTERS[key];
    const found = findRegisterSheet(wb, key, target !== 'all');
    if (!found) {
      if (target !== 'all') {
        previews.push(
          sheetPreview(key, '', `No sheet named "${def.sheetName}" was found in this file.`),
        );
      }
      continue;
    }
    const read = readRegisterSheet(found.sheet, key);
    if (read.problem) {
      previews.push(sheetPreview(key, found.name, read.problem));
      continue;
    }
    if (read.rows.length > MAX_IMPORT_ROWS) {
      previews.push(
        sheetPreview(
          key,
          found.name,
          `The sheet has ${read.rows.length} records; at most ${MAX_IMPORT_ROWS} can be imported at once.`,
        ),
      );
      continue;
    }
    const existing = await loadRegister(root, key);
    const existingByHash = new Map<string, RegisterViewRow>();
    const existingBy = new Map<string, RegisterViewRow[]>();
    for (const r of existing.rows) {
      existingByHash.set(rowHash(key, r.values), r);
      const id = identityHash(key, r.values);
      if (id) existingBy.set(id, [...(existingBy.get(id) ?? []), r]);
    }
    const preview = sheetPreview(key, found.name, null);
    preview.total = read.rows.length;
    const seen = new Map<string, number>();
    const seenHash = new Map<string, number>();
    const rows: StagedRow[] = [];
    for (const r of read.rows) {
      const problems = [...r.problems];
      if (def.idColumn && !r.values[def.idColumn]) {
        problems.push({
          column: def.idColumn,
          problem:
            'is required, so that importing the same file again never adds the record twice.',
        });
      }
      const identity = identityHash(key, r.values);
      if (!def.idColumn && !identity) {
        problems.push({
          column: def.keyColumns.join(' / '),
          problem: 'at least one of these must be filled in to identify the record.',
        });
      }
      if (problems.length > 0) {
        preview.invalid += 1;
        for (const p of problems)
          preview.errors.push({ row: r.sheetRow, column: p.column, problem: p.problem });
        continue;
      }
      const hash = rowHash(key, r.values);
      let duplicate: StagedRow['duplicate'] = null;
      const sameKeyMatches = existingBy.get(identity) ?? [];
      if (seenHash.has(hash)) {
        duplicate = 'file';
        preview.errors.push({
          row: r.sheetRow,
          column: def.keyColumns.join(' + '),
          problem: `identical to row ${seenHash.get(hash)} of this sheet; it is imported once.`,
        });
      } else if (keyIsUnique(key) && seen.has(identity)) {
        duplicate = 'file';
        preview.errors.push({
          row: r.sheetRow,
          column: def.keyColumns.join(' + '),
          problem: `the same ${def.keyColumns.join(' + ')} as row ${seen.get(identity)} of this sheet but different values; only row ${seen.get(identity)} is imported.`,
        });
      } else if (existingByHash.has(hash)) {
        duplicate = 'identical';
        preview.identical += 1;
        if (existingByHash.get(hash)!.origin === 'platform') preview.platformDuplicates += 1;
      } else if (sameKeyMatches.length > 0) {
        duplicate = 'conflict';
        preview.conflicts += 1;
        if (sameKeyMatches.some((m) => m.origin === 'platform')) preview.platformDuplicates += 1;
        const first = sameKeyMatches[0]!;
        preview.conflictRows.push({
          row: r.sheetRow,
          existingRow: first.sheetRow,
          existingCount: sameKeyMatches.length,
          columns: def.columns
            .filter((c) => (first.values[c.name] ?? '') !== (r.values[c.name] ?? ''))
            .map((c) => c.name),
        });
      }
      seen.set(identity, seen.get(identity) ?? r.sheetRow);
      seenHash.set(hash, seenHash.get(hash) ?? r.sheetRow);
      if (duplicate) preview.duplicates += 1;
      else preview.valid += 1;
      rows.push({ sheetRow: r.sheetRow, values: r.values, identity, duplicate });
      if (key === 'processors' && duplicate !== 'file') {
        processorRows.push({
          row: r.sheetRow,
          values: r.values,
          duplicate: duplicate !== null,
        });
      }
    }
    preview.errors = preview.errors.slice(0, 500);
    preview.conflictRows = preview.conflictRows.slice(0, 500);
    previews.push(preview);
    if (registerKeptInVault(key)) stagedSheets.push({ key, rows });
  }
  if (previews.length === 0) {
    throw new RegisterError(
      400,
      'NO_REGISTER_SHEETS',
      'No register sheets were found in this file. Use the DPDP template (sheet names and headings unchanged).',
    );
  }
  sweepStaged(now.getTime());
  const id = randomBytes(16).toString('hex');
  staged.set(id, {
    id,
    root,
    fileName,
    expiresAt: now.getTime() + IMPORT_TTL_MS,
    sheets: stagedSheets,
  });
  return {
    importId: id,
    fileName,
    sheets: previews,
    expiresAt: new Date(now.getTime() + IMPORT_TTL_MS).toISOString(),
    ...(processorRows.length > 0 || keys.includes('processors') ? { processorRows } : {}),
  };
}

function sheetPreview(
  key: RegisterKey,
  sheetName: string,
  problem: string | null,
): RegisterImportSheetPreview {
  return {
    register: key,
    sheetName,
    total: 0,
    valid: 0,
    invalid: 0,
    duplicates: 0,
    identical: 0,
    conflicts: 0,
    conflictRows: [],
    canAddAsNew: !keyIsUnique(key),
    platformDuplicates: 0,
    errors: [],
    sheetProblem: problem,
  };
}

/**
 * Saves a previewed import. New records are added. A row identical to one
 * already in the register is always skipped. A row with the same key as an
 * existing record but different values (a conflict) is skipped — or, with
 * mode 'update', replaces that ENTRY (only when exactly one matches), or,
 * with mode 'add' and only for a register without an ID column (Data
 * Inventory), is added as a separate record. A DPDP record is never
 * overwritten by an import. One atomic write per register; a retry after any
 * failure never duplicates (identical rows are skipped).
 */
export function commitRegisterImport(
  root: string,
  importId: string,
  mode: RegisterImportMode,
  allowed: RegisterKey | 'all',
  now = new Date(),
  log: (line: string) => void = () => undefined,
): Promise<RegisterImportResult> {
  const job = staged.get(importId);
  if (!job || job.expiresAt <= now.getTime() || job.root.toLowerCase() !== root.toLowerCase()) {
    return Promise.reject(
      new RegisterError(
        410,
        'IMPORT_EXPIRED',
        'This import preview has expired. Upload the file again.',
      ),
    );
  }
  if (allowed !== 'all' && job.sheets.some((s) => s.key !== allowed)) {
    return Promise.reject(
      new RegisterError(403, 'SCOPE_MISMATCH', 'Not allowed for this register.'),
    );
  }
  return withVaultLock(root, async () => {
    const result: RegisterImportResult = { sheets: [] };
    for (const sheet of job.sheets) {
      const key = sheet.key;
      const loaded = await loadRegisterForWrite(root, key, log, now);
      const index = baseIndex(key, loaded);
      // Matched against what the register held BEFORE this import (rows of
      // the same file never conflict with each other in Data Inventory).
      const byIdentity = new Map<string, RegisterViewRow[]>();
      for (const r of loaded.rows) {
        const id = identityHash(key, r.values);
        if (id) byIdentity.set(id, [...(byIdentity.get(id) ?? []), r]);
      }
      const hashes = new Set(loaded.rows.map((r) => rowHash(key, r.values)));
      const values = loaded.rows.map((r) => ({ rowKey: r.rowKey, values: r.values }));
      const indexRows = [...index.rows];
      const stamp = now.toISOString();
      const counts = { register: key, added: 0, updated: 0, skipped: 0, invalid: 0 };
      for (const row of sheet.rows) {
        if (row.duplicate === 'file') {
          counts.skipped += 1;
          continue;
        }
        const hash = rowHash(key, row.values);
        if (hashes.has(hash)) {
          counts.skipped += 1; // identical record already there (also: a retried import)
          continue;
        }
        const matches = byIdentity.get(row.identity) ?? [];
        if (matches.length > 0 && (keyIsUnique(key) || mode !== 'add')) {
          const current = matches.length === 1 ? matches[0]! : null;
          const editable =
            !!current && current.origin !== 'platform' && current.rowKey.startsWith('e:');
          if (mode === 'update' && current && editable) {
            const slot = values.find((v) => v.rowKey === current.rowKey);
            if (slot) slot.values = row.values;
            const at = indexRows.findIndex((r) => `e:${r.id}` === current.rowKey);
            if (at >= 0) indexRows[at] = { ...indexRows[at]!, hash, updatedAt: stamp };
            hashes.add(hash);
            counts.updated += 1;
          } else {
            counts.skipped += 1;
          }
          continue;
        }
        const id = randomBytes(8).toString('hex');
        values.push({ rowKey: `e:${id}`, values: row.values });
        hashes.add(hash);
        indexRows.push({
          id,
          kind: 'entry',
          identity: row.identity,
          hash,
          addedBy: 'import',
          createdAt: stamp,
          updatedAt: stamp,
        });
        counts.added += 1;
      }
      if (counts.added > 0 || counts.updated > 0) {
        await saveRegister(
          root,
          key,
          loaded.organisation,
          values.map((v) => v.values),
          { ...index, rows: indexRows },
          now,
          {
            requireBackup: true,
          },
        );
      }
      result.sheets.push(counts);
    }
    staged.delete(importId);
    return result;
  });
}

// --- export and templates --------------------------------------------------------------------

/** The register(s) as they are now, in the reference layout (no About sheet). */
export async function exportRegisters(
  root: string,
  target: RegisterKey | 'all',
  now = new Date(),
): Promise<{ fileName: string; bytes: Buffer }> {
  const wb = newWorkbook();
  const keys = target === 'all' ? [...REGISTER_KEYS] : [target];
  for (const key of keys) {
    const loaded = await loadRegister(root, key);
    addRegisterSheet(wb, key, {
      organisation: loaded.organisation,
      rows: sortRows(
        key,
        loaded.rows.map((r) => r.values),
      ),
      note: `Exported from DPDP on ${noteTime(now)}.`,
    });
  }
  const day = now.toISOString().slice(0, 10);
  return {
    fileName:
      target === 'all'
        ? `DPDP_Registers_${day}.xlsx`
        : REGISTERS[target].fileName.replace(/\.xlsx$/, `_${day}.xlsx`),
    bytes: await workbookBytes(wb),
  };
}

/** An empty template (the checklist keeps its predefined controls). */
export async function registerTemplate(
  target: RegisterKey | 'all',
): Promise<{ fileName: string; bytes: Buffer }> {
  const wb = newWorkbook();
  const keys = target === 'all' ? [...REGISTER_KEYS] : [target];
  for (const key of keys) {
    const def = REGISTERS[key];
    const required = def.idColumn ? ` "${def.idColumn}" is required.` : '';
    addRegisterSheet(wb, key, {
      organisation: '',
      rows: key === 'checklist' ? CHECKLIST_CONTROLS.map((c) => ({ ...c })) : [],
      note: `One record per row from row ${def.headerRow + 1}. Do not rename, move or add columns.${required}`,
    });
  }
  return {
    fileName:
      target === 'all'
        ? 'DPDP_Artifacts_Template.xlsx'
        : REGISTERS[target].fileName.replace(/\.xlsx$/, '_Template.xlsx'),
    bytes: await workbookBytes(wb),
  };
}

/** For tests: forget cached reads and staged imports. */
export function resetRegisterStoreForTests(): void {
  cache.clear();
  staged.clear();
}
