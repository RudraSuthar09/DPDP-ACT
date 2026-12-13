'use client';

import Link from 'next/link';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import {
  REGISTERS,
  REGISTER_KEYS,
  registerWorkbookPath,
  type ProcessorImportResult,
  type RegisterColumn,
  type RegisterFieldValues,
  type RegisterImportPreview,
  type RegisterImportMode,
  type RegisterImportResult,
  type RegisterKey,
  type RegisterViewPage,
  type RegisterViewRow,
} from '@dpdp/shared';
import { apiFetch, ApiError } from '../lib/api';
import { useAuth } from '../lib/auth';
import {
  canReadRegister,
  canWriteRegister,
  commitRegisterImport,
  downloadRegisterFile,
  importProcessorRows,
  previewRegisterImport,
  readRegister,
  RegisterVaultError,
  saveRegisterRow,
  type RegisterTarget,
  type VaultState,
} from '../lib/register-vault';
import { GatewayWarning } from './GatewayStatus';
import { FieldInput } from './RegisterFieldsPanel';
import { useToast } from './Toast';

const PAGE_SIZES = [25, 50, 100, 200];

const ORIGIN_LABEL: Record<RegisterViewRow['origin'], string> = {
  platform: 'DPDP record',
  entry: 'Added in register',
  template: 'Predefined',
  external: 'Typed in Excel',
};

/** Where a DPDP-kept record opens in its own module. */
function moduleHref(key: RegisterKey, platformId: string): string | null {
  switch (key) {
    case 'consent':
      return `/consent/register/${platformId.split(':')[0]}`;
    case 'inventory':
      return `/inventory/${platformId}`;
    case 'breach':
      return `/breach/${platformId}`;
    case 'dpr':
      return `/dprequest/${platformId}`;
    case 'grievance':
      return `/grievance/${platformId}`;
    case 'processors':
      return `/processors/${platformId}`;
    default:
      return null;
  }
}

/** The column as an editable input for a vault row (every column is free text there). */
function entryColumn(c: RegisterColumn): RegisterColumn {
  // Platform-derived columns become plain text (with any suggestions) for a
  // record that only lives in the workbook; manual columns keep their input.
  return c.source === 'manual' ? c : { ...c, source: 'manual', required: false };
}

interface LoadState {
  kind: 'loading' | 'syncing' | 'ready' | 'error';
  state?: VaultState;
  message?: string;
}

const STATE_TITLE: Record<VaultState, string> = {
  NO_GATEWAY: 'Gateway not connected',
  DISCONNECTED: 'Gateway disconnected',
  UNREACHABLE: 'Gateway not reachable from this browser',
  NOT_ALLOWED: 'Not allowed',
  VAULT_UNAVAILABLE: 'Vault unavailable',
  LOCKED: 'Workbook in use',
  TIMEOUT: 'Gateway did not answer',
  INVALID: 'Check the values',
  CHANGED: 'Record changed',
  FAILED: 'Something went wrong',
};

/** Readable widths for the register grid (every column is shown). */
function columnWidth(c: RegisterColumn): number {
  const n = c.name.toLowerCase();
  if (
    /description|details|purpose|remarks|comments|measures|notes|requirement|summary|action|elements|safeguards|objective/.test(
      n,
    )
  )
    return 260;
  if (/date|deadline|time/.test(n)) return 130;
  if (/\bid\b|^id |status|priority|severity|rating|yes|signed|count|volume/.test(n)) return 140;
  return Math.min(240, Math.max(150, c.name.length * 8 + 28));
}

export type RegisterSection = 'add' | 'data';

/**
 * One module's artifact register, read from and written to the business's
 * local vault through its Gateway. Two sections, chosen by the module page:
 *   - 'add': add a record, import Excel, download the template, export;
 *   - 'data': the complete register as a spreadsheet — every artifact column
 *     in its original order — with search, filters, paging, view and edit.
 * The Gateway connection itself is shared app-wide (GatewayStatus); this page
 * only reads the current records when View Data is open, each read with its
 * own single-use permission.
 */
export function RegisterPage({
  registerKey,
  section,
}: {
  registerKey: RegisterKey;
  section: RegisterSection;
}) {
  const def = REGISTERS[registerKey];
  const { user } = useAuth();
  const { showToast } = useToast();
  const canRead = canReadRegister(registerKey, user?.role);
  const canWrite = canWriteRegister(registerKey, user?.role);
  const isChecklist = registerKey === 'checklist';

  const [loadState, setLoadState] = useState<LoadState>({ kind: 'loading' });
  const [page, setPage] = useState<RegisterViewPage | null>(null);
  const [stale, setStale] = useState(false);
  const [search, setSearch] = useState('');
  const [appliedSearch, setAppliedSearch] = useState('');
  const [filterColumn, setFilterColumn] = useState('');
  const [filterValue, setFilterValue] = useState('');
  const [appliedFilter, setAppliedFilter] = useState<{ column: string; value: string }>({
    column: '',
    value: '',
  });
  const [pageNo, setPageNo] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [selected, setSelected] = useState<RegisterViewRow | null>(null);
  const [editing, setEditing] = useState<'create' | RegisterViewRow | null>(null);
  const [importTarget, setImportTarget] = useState<RegisterTarget | null>(null);
  const [busyFile, setBusyFile] = useState<string | null>(null);
  const [controls, setControls] = useState<RegisterViewRow[] | null>(null);
  const [controlKey, setControlKey] = useState('');
  const loadSeq = useRef(0);
  // A change made in Add Records: the next View Data read rebuilds the
  // workbook from DPDP first, so DPDP-kept records show their new values.
  const pendingRefresh = useRef(false);

  const load = useCallback(
    async (refresh = false) => {
      if (!canRead) return;
      const seq = ++loadSeq.current;
      setLoadState({ kind: refresh ? 'syncing' : 'loading' });
      try {
        const result = await readRegister(registerKey, {
          search: appliedSearch || undefined,
          column: appliedFilter.column || undefined,
          value: appliedFilter.value || undefined,
          page: pageNo,
          pageSize,
          refresh,
        });
        if (seq !== loadSeq.current) return;
        setPage(result);
        setStale(false);
        setLoadState({ kind: 'ready' });
      } catch (err) {
        if (seq !== loadSeq.current) return;
        // Keep whatever was shown before, marked as not current: never
        // replace it with an empty register because the Gateway went away.
        setStale(true);
        setLoadState({
          kind: 'error',
          state: err instanceof RegisterVaultError ? err.state : 'FAILED',
          message: err instanceof Error ? err.message : 'The register could not be read.',
        });
      }
    },
    [canRead, registerKey, appliedSearch, appliedFilter, pageNo, pageSize],
  );

  useEffect(() => {
    if (section !== 'data') return;
    const refresh = pendingRefresh.current;
    pendingRefresh.current = false;
    void load(refresh);
  }, [section, load]);

  // Compliance Checklist: Add Records manages the predefined controls.
  const loadControls = useCallback(async () => {
    try {
      const view = await readRegister('checklist', { page: 1, pageSize: 200 });
      setControls(view.rows);
    } catch {
      setControls(null);
    }
  }, []);
  useEffect(() => {
    if (isChecklist && section === 'add' && canRead) void loadControls();
  }, [isChecklist, section, canRead, loadControls]);

  const changed = (refresh: boolean) => {
    if (section === 'data') void load(refresh);
    else {
      pendingRefresh.current = pendingRefresh.current || refresh;
      if (isChecklist) void loadControls();
    }
  };

  const download = async (target: RegisterTarget, kind: 'template' | 'export') => {
    const label = `${kind}-${target}`;
    setBusyFile(label);
    try {
      // Records DPDP keeps (processors, register fields of DPDP records) reach
      // the workbook at the Gateway's next sync: after such a change, sync
      // first so the export contains it.
      if (kind === 'export' && pendingRefresh.current) {
        await readRegister(registerKey, { page: 1, pageSize: 1, refresh: true });
        pendingRefresh.current = false;
      }
      const name = await downloadRegisterFile(target, kind);
      showToast(`Downloaded ${name}.`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'The file could not be prepared.', 'error');
    } finally {
      setBusyFile(null);
    }
  };

  const totalPages = page ? Math.max(1, Math.ceil(page.matched / page.pageSize)) : 1;
  const firstRow = page ? (page.page - 1) * page.pageSize + 1 : 0;
  const busy = loadState.kind === 'loading' || loadState.kind === 'syncing';

  if (!canRead) {
    return <div className="notice">Your role cannot open this register.</div>;
  }

  const dialogs = (
    <>
      {selected && (
        <DetailsDrawer
          registerKey={registerKey}
          row={selected}
          canEdit={canWrite}
          onClose={() => setSelected(null)}
          onEdit={() => {
            setEditing(selected);
            setSelected(null);
          }}
        />
      )}
      {editing && (
        <RecordEditor
          registerKey={registerKey}
          row={editing === 'create' ? null : editing}
          onClose={() => setEditing(null)}
          onSaved={(message, refresh) => {
            setEditing(null);
            showToast(message);
            changed(refresh);
          }}
        />
      )}
      {importTarget && (
        <ImportDialog
          target={importTarget}
          onClose={(didChange) => {
            setImportTarget(null);
            if (didChange) changed(true);
          }}
        />
      )}
    </>
  );

  if (section === 'add') {
    const chosenControl = controls?.find((r) => r.rowKey === controlKey) ?? null;
    return (
      <div data-testid={`register-page-${registerKey}`} data-section="add">
        <GatewayWarning />
        <div className="action-tiles" data-testid="register-actions">
          {canWrite && isChecklist && (
            <div className="action-tile">
              <h3>Update a control</h3>
              <p>
                Record the status, owner, evidence and dates for one of your checklist controls.
              </p>
              <select
                value={controlKey}
                onChange={(e) => setControlKey(e.target.value)}
                aria-label="Control"
                data-testid="register-control-select"
              >
                <option value="">
                  {controls === null ? 'Loading controls…' : 'Choose a control…'}
                </option>
                {(controls ?? []).map((r) => (
                  <option key={r.rowKey} value={r.rowKey}>
                    {[r.values['Control ID'], r.values['Compliance Requirement']]
                      .filter(Boolean)
                      .join(' — ') || `Row ${r.sheetRow}`}
                  </option>
                ))}
              </select>
              <button
                className="primary"
                type="button"
                disabled={!chosenControl}
                onClick={() => chosenControl && setEditing(chosenControl)}
                data-testid="register-add"
              >
                Update control
              </button>
              <button
                type="button"
                className="link-button"
                onClick={() => setEditing('create')}
                data-testid="register-add-custom"
                style={{ width: 'auto', alignSelf: 'flex-start' }}
              >
                Add a custom control
              </button>
            </div>
          )}
          {canWrite && !isChecklist && (
            <div className="action-tile">
              <h3>Add Record</h3>
              <p>Fill in a new {def.title} record, field by field.</p>
              <button
                className="primary"
                type="button"
                onClick={() => setEditing('create')}
                data-testid="register-add"
              >
                Add Record
              </button>
            </div>
          )}
          {canWrite && (
            <div className="action-tile">
              <h3>Import Excel</h3>
              <p>Upload a filled-in template. You see a preview before anything is saved.</p>
              <button
                type="button"
                onClick={() => setImportTarget(registerKey)}
                data-testid="register-import"
              >
                Import Excel
              </button>
            </div>
          )}
          <div className="action-tile">
            <h3>Download Template</h3>
            <p>The blank {def.title} workbook, with the exact columns DPDP expects.</p>
            <button
              type="button"
              disabled={busyFile !== null}
              onClick={() => void download(registerKey, 'template')}
              data-testid="register-template"
            >
              {busyFile === `template-${registerKey}` ? 'Preparing…' : 'Download Template'}
            </button>
          </div>
          <div className="action-tile">
            <h3>Export Excel</h3>
            <p>Download every record in this register as an Excel workbook.</p>
            <button
              type="button"
              disabled={busyFile !== null}
              onClick={() => void download(registerKey, 'export')}
              data-testid="register-export"
            >
              {busyFile === `export-${registerKey}` ? 'Preparing…' : 'Export Excel'}
            </button>
          </div>
        </div>
        {canWrite && (
          <div className="action-steps">
            <span>
              <b>1.</b> Download the template
            </span>
            <span>
              <b>2.</b> Fill it in with Excel
            </span>
            <span>
              <b>3.</b> Import it and check the preview
            </span>
            <span>
              <b>4.</b> Open View Data to see the records
            </span>
          </div>
        )}
        {dialogs}
      </div>
    );
  }

  const applyFilters = (e: React.FormEvent) => {
    e.preventDefault();
    setPageNo(1);
    setAppliedSearch(search.trim());
    setAppliedFilter({ column: filterColumn, value: filterValue.trim() });
  };
  const filtered = !!(appliedSearch || appliedFilter.column);

  return (
    <div data-testid={`register-page-${registerKey}`} data-section="data">
      {loadState.kind === 'error' && (
        <div
          className="register-alert"
          data-testid="register-status"
          data-state={loadState.state}
          role="alert"
        >
          <div>
            <strong>{STATE_TITLE[loadState.state ?? 'FAILED']}.</strong> {loadState.message}
          </div>
          <button type="button" onClick={() => void load(false)} data-testid="register-retry">
            Retry
          </button>
        </div>
      )}
      {loadState.kind !== 'error' && (
        <span hidden data-testid="register-status" data-state={loadState.kind} />
      )}

      <form className="sheet-toolbar" onSubmit={applyFilters}>
        <input
          type="search"
          placeholder="Search all columns…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          style={{ width: 260 }}
          data-testid="register-search"
        />
        <select
          value={filterColumn}
          onChange={(e) => setFilterColumn(e.target.value)}
          aria-label="Filter column"
          data-testid="register-filter-column"
          style={{ maxWidth: 220 }}
        >
          <option value="">Filter by column…</option>
          {def.columns.map((c) => (
            <option key={c.name} value={c.name}>
              {c.name}
            </option>
          ))}
        </select>
        <input
          placeholder="equals…"
          value={filterValue}
          disabled={!filterColumn}
          onChange={(e) => setFilterValue(e.target.value)}
          style={{ width: 170 }}
          data-testid="register-filter-value"
        />
        <button type="submit" data-testid="register-apply">
          Apply
        </button>
        {filtered && (
          <button
            type="button"
            className="link-button"
            onClick={() => {
              setSearch('');
              setFilterColumn('');
              setFilterValue('');
              setAppliedSearch('');
              setAppliedFilter({ column: '', value: '' });
              setPageNo(1);
            }}
          >
            Clear
          </button>
        )}
        <span className="sheet-count" data-testid="register-count">
          {page
            ? filtered
              ? `${page.matched} of ${page.total} records`
              : `${page.total} record${page.total === 1 ? '' : 's'}`
            : busy
              ? 'Loading…'
              : ''}
        </span>
        <button
          type="button"
          onClick={() => void load(true)}
          disabled={busy}
          data-testid="register-refresh"
        >
          {loadState.kind === 'syncing' ? 'Refreshing…' : 'Refresh'}
        </button>
      </form>

      {stale && page && (
        <p className="muted" data-testid="register-stale" style={{ margin: '0 0 8px' }}>
          Showing the records last read from the vault — they may not be current.
        </p>
      )}

      {(page || busy) && (
        <div className="sheet-wrap" style={{ opacity: stale ? 0.55 : 1 }} aria-busy={busy}>
          <table className="sheet" data-testid="register-table">
            <colgroup>
              <col style={{ width: 52 }} />
              <col style={{ width: 104 }} />
              {def.columns.map((c) => (
                <col key={c.name} style={{ width: columnWidth(c) }} />
              ))}
            </colgroup>
            <thead>
              <tr>
                <th className="sheet-rownum" scope="col" aria-label="Row" />
                <th className="sheet-actions" scope="col" aria-label="Actions" />
                {def.columns.map((c) => (
                  <th key={c.name} scope="col" title={c.name} data-testid="register-column">
                    {c.name}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {page?.rows.map((r, i) => (
                <tr key={r.rowKey} data-testid="register-row">
                  <td className="sheet-rownum">{firstRow + i}</td>
                  <td className="sheet-actions">
                    <button
                      type="button"
                      className="link-button"
                      onClick={() => setSelected(r)}
                      data-testid="register-view"
                    >
                      View
                    </button>
                    {canWrite && (
                      <button
                        type="button"
                        className="link-button"
                        onClick={() => setEditing(r)}
                        data-testid="register-row-edit"
                      >
                        Edit
                      </button>
                    )}
                  </td>
                  {def.columns.map((c) => (
                    <td key={c.name} title={r.values[c.name] ?? ''}>
                      {r.values[c.name] ?? ''}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          {(!page || page.rows.length === 0) && (
            <div className="sheet-empty" data-testid={page ? 'register-empty' : 'register-loading'}>
              {!page
                ? 'Loading records from your vault…'
                : page.total === 0
                  ? 'No records yet. Use Add Records to add one or import an Excel file.'
                  : 'No record matches this search.'}
            </div>
          )}
        </div>
      )}

      {page && page.matched > 0 && (
        <div className="sheet-pager">
          <span>
            Rows {firstRow}–{firstRow + page.rows.length - 1} of {page.matched}
          </span>
          <button
            type="button"
            disabled={pageNo <= 1 || busy}
            onClick={() => setPageNo((p) => Math.max(1, p - 1))}
            data-testid="register-prev"
            style={{ marginLeft: 'auto' }}
          >
            Previous
          </button>
          <span>
            Page {page.page} of {totalPages}
          </span>
          <button
            type="button"
            disabled={pageNo >= totalPages || busy}
            onClick={() => setPageNo((p) => p + 1)}
            data-testid="register-next"
          >
            Next
          </button>
          <select
            aria-label="Rows per page"
            value={pageSize}
            onChange={(e) => {
              setPageSize(Number(e.target.value));
              setPageNo(1);
            }}
          >
            {PAGE_SIZES.map((n) => (
              <option key={n} value={n}>
                {n} per page
              </option>
            ))}
          </select>
        </div>
      )}
      {dialogs}
    </div>
  );
}

/**
 * The combined workbook (all seven registers in one file): template, export
 * and import. Kept for administrators on the Sources & Storage page rather
 * than in every module.
 */
export function CombinedWorkbookPanel() {
  const { user } = useAuth();
  const { showToast } = useToast();
  const [busyFile, setBusyFile] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  if (!canWriteRegister('all', user?.role)) return null;
  const download = async (kind: 'template' | 'export') => {
    setBusyFile(kind);
    try {
      showToast(`Downloaded ${await downloadRegisterFile('all', kind)}.`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'The file could not be prepared.', 'error');
    } finally {
      setBusyFile(null);
    }
  };
  return (
    <div className="panel" data-testid="register-all-registers">
      <h2 style={{ marginTop: 0 }}>Register workbooks</h2>
      <p className="muted">
        All seven registers in one Excel workbook — for a first-time bulk load or a complete copy.
        Each module also has its own template, import and export.
      </p>
      <div className="toolbar" style={{ gap: 8 }}>
        <button
          type="button"
          disabled={busyFile !== null}
          onClick={() => void download('template')}
          data-testid="register-template-all"
        >
          {busyFile === 'template' ? 'Preparing…' : 'Download complete template'}
        </button>
        <button
          type="button"
          disabled={busyFile !== null}
          onClick={() => void download('export')}
          data-testid="register-export-all"
        >
          {busyFile === 'export' ? 'Preparing…' : 'Export all registers'}
        </button>
        <button type="button" onClick={() => setImporting(true)} data-testid="register-import-all">
          Import complete workbook
        </button>
      </div>
      <details style={{ marginTop: 8 }}>
        <summary className="muted">Storage details</summary>
        <p className="muted" style={{ fontSize: '0.85rem', margin: '8px 0 0' }}>
          Kept in your local vault by the DPDP Gateway. Processors are business records kept in DPDP
          and written to their workbook.
        </p>
        <ul className="muted" style={{ fontSize: '0.85rem' }}>
          {REGISTER_KEYS.map((k) => (
            <li key={k}>
              {REGISTERS[k].title} (worksheet &ldquo;{REGISTERS[k].sheetName}&rdquo;):{' '}
              <span className="mono">{`<vault folder>\\${registerWorkbookPath(k)}`}</span>
            </li>
          ))}
        </ul>
      </details>
      {importing && <ImportDialog target="all" onClose={() => setImporting(false)} />}
    </div>
  );
}

/**
 * Rendered on document.body: the page content's entry animation leaves a
 * transform on its container, which would otherwise pin a "fixed" overlay to
 * that container instead of the window (dialog cut off at the top).
 */
function ModalOverlay({ children, onClick }: { children: ReactNode; onClick?: () => void }) {
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  if (!mounted) return null;
  return createPortal(
    <div className="modal-overlay" onClick={onClick}>
      {children}
    </div>,
    document.body,
  );
}

function DetailsDrawer({
  registerKey,
  row,
  canEdit,
  onClose,
  onEdit,
}: {
  registerKey: RegisterKey;
  row: RegisterViewRow;
  canEdit: boolean;
  onClose: () => void;
  onEdit: () => void;
}) {
  const def = REGISTERS[registerKey];
  const href = row.platformId ? moduleHref(registerKey, row.platformId) : null;
  return (
    <ModalOverlay onClick={onClose}>
      <div
        className="modal-card"
        style={{ maxWidth: 760, maxHeight: '88vh', overflowY: 'auto' }}
        onClick={(e) => e.stopPropagation()}
        data-testid="register-details"
        role="dialog"
        aria-label="Record details"
      >
        <h2 className="modal-title">
          {(def.idColumn && row.values[def.idColumn]) || 'Record'}{' '}
          <span className="badge neutral">{ORIGIN_LABEL[row.origin]}</span>
          {row.addedBy === 'import' && <span className="badge info"> Imported</span>}
          {row.changedOutsideDpdp && <span className="badge warning"> Changed in Excel</span>}
        </h2>
        <p className="muted" style={{ marginTop: 0 }}>
          Row {row.sheetRow} of the register.
          {row.origin === 'platform' &&
            registerKey === 'consent' &&
            ' Collected through one of your consent forms: open the submitted form to see the questions and answers exactly as submitted, the documents and the proof of consent.'}
          {row.origin === 'platform' &&
            registerKey !== 'consent' &&
            ' Kept by its DPDP module, which keeps its own fields up to date; the register fields can be edited here.'}
          {row.origin === 'external' &&
            ' This row was typed into the workbook directly; DPDP keeps it as written.'}
          {row.addedBy === 'import' &&
            registerKey === 'consent' &&
            ' Imported historical consent: no hosted-form receipt or submission evidence exists for it in DPDP.'}
        </p>
        <div className="table-wrap">
          <table>
            <tbody>
              {def.columns.map((c) => (
                <tr key={c.name}>
                  <td style={{ width: '36%', fontWeight: 500 }}>{c.name}</td>
                  <td style={{ whiteSpace: 'pre-wrap' }}>
                    {row.values[c.name] || <span className="muted">—</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="modal-actions">
          {href && (
            <Link href={href} data-testid="register-open-module">
              {registerKey === 'consent'
                ? 'View submitted form, documents and receipt'
                : 'Open in its module'}
            </Link>
          )}
          {canEdit && (
            <button type="button" onClick={onEdit} data-testid="register-edit">
              Edit
            </button>
          )}
          <button type="button" className="primary" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </ModalOverlay>
  );
}

function RecordEditor({
  registerKey,
  row,
  onClose,
  onSaved,
}: {
  registerKey: RegisterKey;
  row: RegisterViewRow | null;
  onClose: () => void;
  onSaved: (message: string, refresh: boolean) => void;
}) {
  const def = REGISTERS[registerKey];
  const isProcessors = registerKey === 'processors';
  const platformRow = row?.origin === 'platform';
  // DPDP-kept rows: only the register's own (manual) fields are editable;
  // workbook-only rows: every column, except an existing record's ID.
  const editable = (c: RegisterColumn): boolean => {
    if (platformRow || isProcessors) return c.source === 'manual';
    if (row && c.name === def.idColumn) return false;
    return true;
  };
  const [values, setValues] = useState<RegisterFieldValues>(() => ({ ...(row?.values ?? {}) }));
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [problems, setProblems] = useState<Array<{ column: string; problem: string }>>([]);

  const save = async () => {
    setBusy(true);
    setProblem(null);
    setProblems([]);
    const manualOnly = (): Record<string, string> =>
      Object.fromEntries(
        def.columns
          .filter((c) => c.source === 'manual')
          .map((c) => [c.name, values[c.name] ?? ''])
          .filter(([, v]) => v !== ''),
      );
    try {
      if (isProcessors) {
        if (row?.platformId) {
          await apiFetch(`/processors/${row.platformId}`, {
            method: 'PUT',
            body: { fields: manualOnly() },
          });
          onSaved('Processor updated.', true);
        } else {
          await apiFetch('/processors', { method: 'POST', body: { fields: manualOnly() } });
          onSaved('Processor added.', true);
        }
        return;
      }
      if (platformRow && row?.platformId) {
        const recordId = registerKey === 'consent' ? row.platformId.split(':')[0]! : row.platformId;
        await apiFetch(
          `/registers/${registerKey}/records/${encodeURIComponent(recordId)}/details`,
          { method: 'PUT', body: { fields: manualOnly() } },
        );
        onSaved('Register fields saved. The workbook is being updated.', true);
        return;
      }
      if (row) {
        await saveRegisterRow(registerKey, {
          op: 'update',
          rowKey: row.rowKey,
          expectedHash: row.contentHash,
          values,
        });
        onSaved('Record updated in the vault workbook.', false);
      } else {
        const saved = await saveRegisterRow(registerKey, { op: 'create', values });
        onSaved(
          saved.generatedId
            ? `Record ${saved.generatedId} added to the vault workbook.`
            : 'Record added to the vault workbook.',
          false,
        );
      }
    } catch (err) {
      if (err instanceof RegisterVaultError) {
        setProblem(err.message);
        setProblems(err.problems);
      } else {
        setProblem(err instanceof ApiError ? err.message : 'The record could not be saved.');
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <ModalOverlay>
      <form
        className="modal-card"
        style={{ maxWidth: 820, maxHeight: '90vh', overflowY: 'auto' }}
        data-testid="register-editor"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <h2 className="modal-title">
          {row ? 'Edit record' : 'Add record'} — {def.title}
        </h2>
        {!row && def.idColumn && def.idPrefix && (
          <p className="muted" style={{ marginTop: 0 }}>
            Leave {def.idColumn} empty to have one generated ({def.idPrefix}-…).
          </p>
        )}
        {(platformRow || isProcessors) && (
          <p className="muted" style={{ marginTop: 0 }}>
            Columns filled from DPDP are shown read-only; change them in the record’s module.
          </p>
        )}
        {problem && <div className="error">{problem}</div>}
        {problems.length > 0 && (
          <ul className="error" data-testid="register-editor-problems">
            {problems.map((p, i) => (
              <li key={i}>
                {p.column}: {p.problem}
              </li>
            ))}
          </ul>
        )}
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fill, minmax(240px, 1fr))',
            gap: '4px 16px',
          }}
        >
          {def.columns
            .filter((c) => !(isProcessors && c.name === 'Vendor ID' && !row))
            .map((c) => (
              <div
                key={c.name}
                style={
                  c.input === 'textarea' || c.input === 'multiselect'
                    ? { gridColumn: '1 / -1' }
                    : undefined
                }
              >
                <label>
                  {c.name}
                  {c.required && editable(c) && ' *'}
                </label>
                {editable(c) ? (
                  <FieldInput
                    column={entryColumn(c)}
                    value={values[c.name] ?? ''}
                    onChange={(v) => setValues((f) => ({ ...f, [c.name]: v }))}
                  />
                ) : (
                  <div className="muted" style={{ padding: '6px 0', whiteSpace: 'pre-wrap' }}>
                    {values[c.name] || '—'}
                  </div>
                )}
              </div>
            ))}
        </div>
        <div className="modal-actions">
          <button type="button" disabled={busy} onClick={onClose}>
            Cancel
          </button>
          <button className="primary" type="submit" disabled={busy} data-testid="register-save">
            {busy ? 'Saving…' : 'Save'}
          </button>
        </div>
      </form>
    </ModalOverlay>
  );
}

function ImportDialog({
  target,
  onClose,
}: {
  target: RegisterTarget;
  onClose: (changed: boolean) => void;
}) {
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<RegisterImportPreview | null>(null);
  const [mode, setMode] = useState<RegisterImportMode>('skip');
  const [busy, setBusy] = useState<'preview' | 'commit' | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [result, setResult] = useState<{
    vault: RegisterImportResult | null;
    processors: ProcessorImportResult | null;
  } | null>(null);
  const title =
    target === 'all' ? 'Import complete workbook' : `Import — ${REGISTERS[target].title}`;

  const totals = useMemo(() => {
    const s = preview?.sheets ?? [];
    return {
      valid: s.reduce((n, x) => n + x.valid, 0),
      invalid: s.reduce((n, x) => n + x.invalid, 0),
      duplicates: s.reduce((n, x) => n + x.duplicates, 0),
      identical: s.reduce((n, x) => n + x.identical, 0),
      conflicts: s.reduce((n, x) => n + x.conflicts, 0),
      canAdd: s.some((x) => x.canAddAsNew && x.conflicts > 0),
    };
  }, [preview]);

  const runPreview = async () => {
    if (!file) return;
    setBusy('preview');
    setProblem(null);
    setPreview(null);
    try {
      setPreview(await previewRegisterImport(target, file));
    } catch (err) {
      setProblem(err instanceof Error ? err.message : 'The file could not be checked.');
    } finally {
      setBusy(null);
    }
  };

  const commit = async () => {
    if (!preview) return;
    setBusy('commit');
    setProblem(null);
    try {
      const vaultSheets = preview.sheets.filter(
        (s) => s.register !== 'processors' && !s.sheetProblem,
      );
      const vault =
        vaultSheets.length > 0 ? await commitRegisterImport(target, preview.importId, mode) : null;
      const rows = preview.processorRows ?? [];
      const processors =
        rows.length > 0
          ? await importProcessorRows(rows, mode === 'update' ? 'update' : 'skip')
          : null;
      setResult({ vault, processors });
    } catch (err) {
      setProblem(
        err instanceof ApiError || err instanceof Error
          ? err.message
          : 'The import could not be completed.',
      );
    } finally {
      setBusy(null);
    }
  };

  const allErrors = (preview?.sheets ?? []).flatMap((s) =>
    s.errors.map((e) => ({ ...e, sheet: s.sheetName })),
  );
  const allConflicts = (preview?.sheets ?? []).flatMap((s) =>
    s.conflictRows.map((c) => ({ ...c, sheet: s.sheetName })),
  );
  const nothingToImport = preview
    ? totals.valid + (mode !== 'skip' ? totals.conflicts : 0) === 0
    : true;

  return (
    <ModalOverlay>
      <div
        className="modal-card"
        style={{ maxWidth: 860, maxHeight: '90vh', overflowY: 'auto' }}
        data-testid="register-import-dialog"
        role="dialog"
        aria-label={title}
      >
        <h2 className="modal-title">{title}</h2>
        {!result && (
          <>
            <p className="muted" style={{ marginTop: 0 }}>
              Use a DPDP template (or a workbook with the same sheet and headings). The file is
              checked by your Gateway first; nothing is saved until you confirm. Formulas, macros
              and links are never run — cell text is imported as written.
            </p>
            <input
              type="file"
              accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
              onChange={(e) => {
                setFile(e.target.files?.[0] ?? null);
                setPreview(null);
              }}
              data-testid="register-import-file"
            />
            <div style={{ marginTop: 8 }}>
              <button
                type="button"
                disabled={!file || busy !== null}
                onClick={() => void runPreview()}
                data-testid="register-import-preview"
              >
                {busy === 'preview' ? 'Checking…' : 'Check file'}
              </button>
            </div>
          </>
        )}
        {problem && <div className="error">{problem}</div>}

        {preview && !result && (
          <div data-testid="register-import-summary" style={{ marginTop: 12 }}>
            <p>
              <strong>{preview.fileName}</strong>: {totals.valid} new, {totals.identical} already in
              the register, {totals.conflicts} with different values from an existing record,{' '}
              {totals.invalid} invalid.
            </p>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Sheet</th>
                    <th>Register</th>
                    <th>Rows</th>
                    <th>New</th>
                    <th>Already there</th>
                    <th>Different values</th>
                    <th>Invalid or repeated</th>
                  </tr>
                </thead>
                <tbody>
                  {preview.sheets.map((s) => (
                    <tr key={`${s.register}-${s.sheetName}`} data-testid="register-import-sheet">
                      <td>{s.sheetName}</td>
                      <td>{REGISTERS[s.register].title}</td>
                      {s.sheetProblem ? (
                        <td colSpan={5} className="error" style={{ marginTop: 0 }}>
                          {s.sheetProblem}
                        </td>
                      ) : (
                        <>
                          <td>{s.total}</td>
                          <td>{s.valid}</td>
                          <td>{s.identical}</td>
                          <td>
                            {s.conflicts}
                            {s.platformDuplicates > 0 && (
                              <span className="muted"> ({s.platformDuplicates} kept by DPDP)</span>
                            )}
                          </td>
                          <td>{s.invalid + (s.duplicates - s.identical - s.conflicts)}</td>
                        </>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {allErrors.length > 0 && (
              <details open={allErrors.length <= 20} style={{ marginTop: 10 }}>
                <summary>
                  {allErrors.length} row problem{allErrors.length === 1 ? '' : 's'} (these rows are
                  not imported)
                </summary>
                <div className="table-wrap" style={{ maxHeight: 260, overflowY: 'auto' }}>
                  <table data-testid="register-import-errors">
                    <thead>
                      <tr>
                        {target === 'all' && <th>Sheet</th>}
                        <th>Row</th>
                        <th>Column</th>
                        <th>Reason</th>
                      </tr>
                    </thead>
                    <tbody>
                      {allErrors.slice(0, 500).map((e, i) => (
                        <tr key={i}>
                          {target === 'all' && <td>{e.sheet}</td>}
                          <td>{e.row}</td>
                          <td>{e.column}</td>
                          <td>{e.problem}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </details>
            )}
            {allConflicts.length > 0 && (
              <details open={allConflicts.length <= 20} style={{ marginTop: 10 }}>
                <summary>
                  {allConflicts.length === 1
                    ? '1 row matches an existing record but has different values'
                    : `${allConflicts.length} rows match an existing record but have different values`}{' '}
                  — choose below what happens to them
                </summary>
                <div className="table-wrap" style={{ maxHeight: 260, overflowY: 'auto' }}>
                  <table data-testid="register-import-conflicts">
                    <thead>
                      <tr>
                        {target === 'all' && <th>Sheet</th>}
                        <th>File row</th>
                        <th>Register row</th>
                        <th>Different columns</th>
                      </tr>
                    </thead>
                    <tbody>
                      {allConflicts.slice(0, 500).map((c, i) => (
                        <tr key={i}>
                          {target === 'all' && <td>{c.sheet}</td>}
                          <td>{c.row}</td>
                          <td>
                            {c.existingRow}
                            {c.existingCount > 1 &&
                              ` (+${c.existingCount - 1} more with the same key)`}
                          </td>
                          <td>{c.columns.join(', ')}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </details>
            )}
            {totals.conflicts > 0 && (
              <fieldset style={{ border: 'none', padding: 0, marginTop: 10 }}>
                <label style={{ fontWeight: 400 }}>
                  <input
                    type="radio"
                    style={{ width: 'auto' }}
                    checked={mode === 'skip'}
                    onChange={() => setMode('skip')}
                  />{' '}
                  Keep the register as it is; do not import these rows (recommended)
                </label>
                <label style={{ fontWeight: 400 }}>
                  <input
                    type="radio"
                    style={{ width: 'auto' }}
                    checked={mode === 'update'}
                    onChange={() => setMode('update')}
                    data-testid="register-import-update"
                  />{' '}
                  Replace the existing record with the values in this file (only records added in
                  the register, and only when exactly one matches; DPDP records and consent evidence
                  are never overwritten)
                </label>
                {totals.canAdd && (
                  <label style={{ fontWeight: 400 }}>
                    <input
                      type="radio"
                      style={{ width: 'auto' }}
                      checked={mode === 'add'}
                      onChange={() => setMode('add')}
                      data-testid="register-import-add"
                    />{' '}
                    They are different records: add them as separate Data Inventory records
                    (registers with an ID column never get a second record with the same ID)
                  </label>
                )}
              </fieldset>
            )}
            {(target === 'dpr' || target === 'all') && (
              <p className="muted">
                Imported requests are recorded only. No erasure, notification or other action is
                started for them.
              </p>
            )}
            <p className="muted">
              Preview valid until {new Date(preview.expiresAt).toLocaleTimeString()}.
            </p>
          </div>
        )}

        {result && (
          <div data-testid="register-import-result">
            <p>
              <strong>Import complete.</strong>
            </p>
            <ul>
              {(result.vault?.sheets ?? []).map((s) => (
                <li key={s.register}>
                  {REGISTERS[s.register].title}: {s.added} added, {s.updated} updated, {s.skipped}{' '}
                  skipped{s.invalid ? `, ${s.invalid} invalid` : ''}.
                </li>
              ))}
              {result.processors && (
                <li>
                  {REGISTERS.processors.title}: {result.processors.added} added,{' '}
                  {result.processors.updated} updated, {result.processors.skipped} skipped
                  {result.processors.rejected.length
                    ? `, ${result.processors.rejected.length} rejected (${result.processors.rejected
                        .slice(0, 5)
                        .map((r) => `row ${r.row}: ${r.problem}`)
                        .join('; ')})`
                    : ''}
                  .
                </li>
              )}
            </ul>
          </div>
        )}

        <div className="modal-actions">
          <button type="button" disabled={busy !== null} onClick={() => onClose(!!result)}>
            {result ? 'Close' : 'Cancel'}
          </button>
          {preview && !result && (
            <button
              type="button"
              className="primary"
              disabled={busy !== null || nothingToImport}
              onClick={() => void commit()}
              data-testid="register-import-confirm"
            >
              {busy === 'commit' ? 'Importing…' : 'Confirm import'}
            </button>
          )}
        </div>
      </div>
    </ModalOverlay>
  );
}

/** Register keys in sidebar order (exported for the index page). */
export const REGISTER_ORDER: readonly RegisterKey[] = REGISTER_KEYS;
