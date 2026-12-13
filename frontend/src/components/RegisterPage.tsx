'use client';

import Link from 'next/link';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import {
  REGISTERS,
  REGISTER_KEYS,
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
import { PageHeader } from './PageHeader';
import { RegisterWorkbookNote } from './RegisterWorkbookNote';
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

interface BannerState {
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
  LOCKED: 'Workbook locked',
  TIMEOUT: 'Gateway did not answer',
  INVALID: 'Check the values',
  CHANGED: 'Record changed',
  FAILED: 'Something went wrong',
};

/**
 * The columns shown in the register table: a readable summary per register
 * (every column stays available through "Show all columns", View and Edit).
 * Names must match shared/src/registers.ts exactly; unknown names are dropped.
 */
const SUMMARY_COLUMNS: Record<RegisterKey, readonly string[]> = {
  consent: [
    'Consent ID',
    'Data Principal ID',
    'Data Principal Name',
    'Purpose of Processing',
    'Consent Obtained',
    'Consent Date',
    'Processing Status',
    'Withdrawal Date',
  ],
  inventory: [
    'Department',
    'Business Process',
    'Application/System',
    'Dataset Name',
    'Personal Data Elements',
    'Purpose of Processing',
    'Retention Period',
    'Risk Rating',
  ],
  breach: [
    'Incident ID',
    'Date Reported',
    'Business Unit',
    'Incident Description',
    'Risk Severity',
    'Investigation Status',
    'Target Closure Date',
  ],
  dpr: [
    'Request ID',
    'Date Received',
    'Data Principal Name',
    'Request Type',
    'Status',
    'Target Response Date',
    'Date Closed',
  ],
  grievance: [
    'Grievance ID',
    'Date Received',
    'Data Principal Name',
    'Grievance Category',
    'Investigation Status',
    'Target Resolution Date',
    'Closure Date',
  ],
  processors: [
    'Vendor ID',
    'Processor Name',
    'Service Provided',
    'Business Owner',
    'DPA Signed',
    'Risk Rating',
    'Status',
    'Next Review Date',
  ],
  checklist: [
    'Control ID',
    'DPDP Section',
    'Compliance Requirement',
    'Status',
    'Evidence Required',
    'Control Owner',
    'Priority',
    'Target Date',
  ],
};

/**
 * One register, read from and written to the business's local vault through
 * its Gateway. `embedded`: shown inside an existing module page (that page
 * owns the title); otherwise a page of its own.
 */
export function RegisterPage({
  registerKey,
  embedded = false,
}: {
  registerKey: RegisterKey;
  embedded?: boolean;
}) {
  const def = REGISTERS[registerKey];
  const { user } = useAuth();
  const { showToast } = useToast();
  const canRead = canReadRegister(registerKey, user?.role);
  const canWrite = canWriteRegister(registerKey, user?.role);
  const canAll = canWriteRegister('all', user?.role);

  const [banner, setBanner] = useState<BannerState>({ kind: 'loading' });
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
  const [allColumns, setAllColumns] = useState(false);
  const loadSeq = useRef(0);

  const load = useCallback(
    async (refresh = false) => {
      if (!canRead) return;
      const seq = ++loadSeq.current;
      setBanner({ kind: refresh ? 'syncing' : 'loading' });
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
        setBanner({ kind: 'ready' });
      } catch (err) {
        if (seq !== loadSeq.current) return;
        // Keep whatever was shown before, marked as not current: never
        // replace it with an empty register because the Gateway went away.
        setStale(true);
        setBanner({
          kind: 'error',
          state: err instanceof RegisterVaultError ? err.state : 'FAILED',
          message: err instanceof Error ? err.message : 'The register could not be read.',
        });
      }
    },
    [canRead, registerKey, appliedSearch, appliedFilter, pageNo, pageSize],
  );

  useEffect(() => {
    void load();
  }, [load]);

  const download = async (target: RegisterTarget, kind: 'template' | 'export') => {
    const label = `${kind}-${target}`;
    setBusyFile(label);
    try {
      const name = await downloadRegisterFile(target, kind);
      showToast(`Downloaded ${name}.`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'The file could not be prepared.', 'error');
    } finally {
      setBusyFile(null);
    }
  };

  const summary = SUMMARY_COLUMNS[registerKey];
  const summaryColumns = def.columns.filter((c) => summary.includes(c.name));
  const columns =
    allColumns || summaryColumns.length === 0 || summaryColumns.length === def.columns.length
      ? def.columns
      : summaryColumns;
  const totalPages = page ? Math.max(1, Math.ceil(page.matched / page.pageSize)) : 1;

  if (!canRead) {
    return (
      <div>
        {!embedded && <PageHeader title={def.title} />}
        <div className="notice">Your role cannot open this register.</div>
      </div>
    );
  }

  return (
    <div data-testid={`register-page-${registerKey}`}>
      {!embedded && (
        <PageHeader
          title={def.title}
          subtitle={`The ${def.columns.length}-column register kept in your local vault, read and updated through your Gateway.`}
        />
      )}

      <div className="toolbar" style={{ flexWrap: 'wrap', gap: 8 }} data-testid="register-actions">
        {canWrite && (
          <>
            <button
              className="primary"
              type="button"
              onClick={() => setEditing('create')}
              data-testid="register-add"
            >
              Add record
            </button>
            <button
              type="button"
              onClick={() => setImportTarget(registerKey)}
              data-testid="register-import"
            >
              Import Excel
            </button>
          </>
        )}
        <button
          type="button"
          disabled={busyFile !== null}
          onClick={() => void download(registerKey, 'template')}
          data-testid="register-template"
        >
          {busyFile === `template-${registerKey}` ? 'Preparing…' : 'Download template'}
        </button>
        <button
          type="button"
          disabled={busyFile !== null}
          onClick={() => void download(registerKey, 'export')}
          data-testid="register-export"
        >
          {busyFile === `export-${registerKey}` ? 'Preparing…' : 'Export Excel'}
        </button>
        <button
          type="button"
          onClick={() => void load(true)}
          disabled={banner.kind === 'loading' || banner.kind === 'syncing'}
          data-testid="register-refresh"
          style={{ marginLeft: 'auto' }}
        >
          {banner.kind === 'syncing' ? 'Refreshing…' : 'Refresh'}
        </button>
      </div>

      <StatusBanner
        banner={banner}
        page={page}
        onRetry={() => void load(banner.kind === 'error' ? false : true)}
      />

      <form
        className="toolbar"
        style={{ flexWrap: 'wrap', gap: 8 }}
        onSubmit={(e) => {
          e.preventDefault();
          setPageNo(1);
          setAppliedSearch(search.trim());
          setAppliedFilter({ column: filterColumn, value: filterValue.trim() });
        }}
      >
        <input
          placeholder="Search every column…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          style={{ maxWidth: 320 }}
          data-testid="register-search"
        />
        <select
          value={filterColumn}
          onChange={(e) => setFilterColumn(e.target.value)}
          aria-label="Filter column"
          data-testid="register-filter-column"
          style={{ maxWidth: 240 }}
        >
          <option value="">Filter: any column</option>
          {columns.map((c) => (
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
          style={{ maxWidth: 200 }}
          data-testid="register-filter-value"
        />
        <button type="submit" data-testid="register-apply">
          Apply
        </button>
        {(appliedSearch || appliedFilter.column) && (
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
        {summaryColumns.length > 0 && summaryColumns.length < def.columns.length && (
          <label
            style={{ display: 'flex', alignItems: 'center', gap: 6, margin: '0 0 0 auto' }}
            className="muted"
          >
            <input
              type="checkbox"
              style={{ width: 'auto' }}
              checked={allColumns}
              onChange={(e) => setAllColumns(e.target.checked)}
              data-testid="register-all-columns"
            />
            Show all {def.columns.length} columns
          </label>
        )}
        {page && (
          <span
            className="muted"
            style={{ marginLeft: summaryColumns.length < def.columns.length ? 12 : 'auto' }}
            data-testid="register-count"
          >
            {page.matched} of {page.total} records
          </span>
        )}
      </form>

      {page && (
        <div style={{ opacity: stale ? 0.55 : 1 }}>
          {stale && (
            <p className="muted" data-testid="register-stale">
              Showing the rows last read from the vault — they may not be current.
            </p>
          )}
          {page.rows.length === 0 ? (
            <p className="muted" data-testid="register-empty">
              {page.total === 0
                ? 'This register has no records yet. Add one, or import an Excel file.'
                : 'No record matches this search.'}
            </p>
          ) : (
            <div className="table-wrap" style={{ overflowX: 'auto' }}>
              <table data-testid="register-table" style={{ minWidth: columns.length * 140 }}>
                <thead>
                  <tr>
                    <th style={{ position: 'sticky', left: 0, background: 'var(--panel)' }} />
                    {columns.map((c) => (
                      <th key={c.name} style={{ whiteSpace: 'nowrap' }}>
                        {c.name}
                      </th>
                    ))}
                    <th style={{ whiteSpace: 'nowrap' }}>Source</th>
                  </tr>
                </thead>
                <tbody>
                  {page.rows.map((r) => (
                    <tr key={r.rowKey} data-testid="register-row">
                      <td style={{ position: 'sticky', left: 0, background: 'var(--panel)' }}>
                        <button
                          type="button"
                          className="link-button"
                          onClick={() => setSelected(r)}
                          data-testid="register-view"
                        >
                          View
                        </button>
                      </td>
                      {columns.map((c) => (
                        <td
                          key={c.name}
                          style={{
                            maxWidth: 280,
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                          title={r.values[c.name] ?? ''}
                        >
                          {r.values[c.name] || <span className="muted">—</span>}
                        </td>
                      ))}
                      <td style={{ whiteSpace: 'nowrap' }}>
                        <span className="badge neutral">
                          {r.addedBy === 'import' ? 'Imported' : ORIGIN_LABEL[r.origin]}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <div className="toolbar" style={{ gap: 8 }}>
            <button
              type="button"
              disabled={pageNo <= 1}
              onClick={() => setPageNo((p) => Math.max(1, p - 1))}
              data-testid="register-prev"
            >
              Previous
            </button>
            <span className="muted">
              Page {page.page} of {totalPages}
            </span>
            <button
              type="button"
              disabled={pageNo >= totalPages}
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
              style={{ maxWidth: 140 }}
            >
              {PAGE_SIZES.map((n) => (
                <option key={n} value={n}>
                  {n} per page
                </option>
              ))}
            </select>
          </div>
        </div>
      )}

      {canAll && (
        <details style={{ marginTop: 16 }} data-testid="register-all-registers">
          <summary className="muted">All seven registers in one workbook</summary>
          <div className="toolbar" style={{ flexWrap: 'wrap', gap: 8, marginTop: 8 }}>
            <button
              type="button"
              disabled={busyFile !== null}
              onClick={() => void download('all', 'template')}
              data-testid="register-template-all"
              title="One workbook with all seven register sheets"
            >
              {busyFile === 'template-all' ? 'Preparing…' : 'Download complete template'}
            </button>
            <button
              type="button"
              disabled={busyFile !== null}
              onClick={() => void download('all', 'export')}
              data-testid="register-export-all"
            >
              {busyFile === 'export-all' ? 'Preparing…' : 'Export all registers'}
            </button>
            <button
              type="button"
              onClick={() => setImportTarget('all')}
              data-testid="register-import-all"
            >
              Import complete workbook
            </button>
          </div>
        </details>
      )}

      <RegisterWorkbookNote register={registerKey} />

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
            void load(refresh);
          }}
        />
      )}

      {importTarget && (
        <ImportDialog
          target={importTarget}
          onClose={(changed) => {
            setImportTarget(null);
            if (changed) void load(true);
          }}
        />
      )}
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

function StatusBanner({
  banner,
  page,
  onRetry,
}: {
  banner: BannerState;
  page: RegisterViewPage | null;
  onRetry: () => void;
}) {
  if (banner.kind === 'loading') {
    return (
      <div className="notice" data-testid="register-status" data-state="loading">
        Connecting to your Gateway and reading the register from the vault…
      </div>
    );
  }
  if (banner.kind === 'syncing') {
    return (
      <div className="notice" data-testid="register-status" data-state="syncing">
        Updating the workbook from DPDP and reading it again…
      </div>
    );
  }
  if (banner.kind === 'error') {
    return (
      <div
        className="notice"
        data-testid="register-status"
        data-state={banner.state}
        style={{ borderColor: 'var(--danger)', background: '#fdeeee' }}
      >
        <strong>{STATE_TITLE[banner.state ?? 'FAILED']}.</strong> {banner.message}{' '}
        <button
          type="button"
          className="link-button"
          onClick={onRetry}
          data-testid="register-retry"
        >
          Retry
        </button>
      </div>
    );
  }
  return (
    <div
      className="notice"
      data-testid="register-status"
      data-state="ready"
      style={{ background: '#eef8f0', borderColor: '#a9d8b4' }}
    >
      Gateway connected · vault ready
      {page?.workbook.exists === false && ' · the workbook is created at the next sync'}
      {page?.workbook.updatedAt &&
        ` · workbook updated ${new Date(page.workbook.updatedAt).toLocaleString()}`}
    </div>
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
          Worksheet row {row.sheetRow}.
          {row.origin === 'platform' &&
            ' Kept by its DPDP module: the module’s own columns are rewritten at each sync; the register fields can be edited here.'}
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
                  <td style={{ width: '36%' }}>{c.name}</td>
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
              Open in its module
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
