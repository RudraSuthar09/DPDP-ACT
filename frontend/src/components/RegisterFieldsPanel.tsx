'use client';

import { useCallback, useEffect, useState } from 'react';
import {
  REGISTERS,
  YES_NO,
  YES_NO_NA,
  YES_NO_UNKNOWN,
  joinMultiValue,
  splitMultiValue,
  validateRegisterFields,
  type RegisterColumn,
  type RegisterKey,
} from '@dpdp/shared';
import { ApiError } from '../lib/api';
import { useAuth } from '../lib/auth';
import {
  getRegisterRecord,
  saveRegisterDetails,
  workbookLocation,
  type RegisterRecordResponse,
} from '../lib/registers';
import { useToast } from './Toast';

const EDIT_ROLES: Record<RegisterKey, readonly string[]> = {
  consent: ['owner', 'dpo', 'compliance_officer'],
  inventory: ['owner', 'dpo', 'compliance_officer'],
  breach: ['owner', 'dpo', 'compliance_officer'],
  dpr: ['owner', 'dpo', 'compliance_officer', 'grievance_officer'],
  grievance: ['owner', 'dpo', 'compliance_officer', 'grievance_officer'],
  processors: ['owner', 'dpo', 'compliance_officer'],
  checklist: ['owner', 'dpo', 'compliance_officer'],
};

/**
 * Every column of this record's register row (reference workbook layout).
 *   - From the record: read-only here; change them in the module itself.
 *   - Register fields: edited here; each save is a new audited version.
 *   - Kept in your vault: personal values the Gateway adds to the workbook
 *     from the local vault; never stored in DPDP.
 */
export function RegisterFieldsPanel({
  register,
  recordId,
  vaultValues,
}: {
  register: RegisterKey;
  recordId: string;
  /** Values of 'vault' columns already read live (e.g. by the consent detail page). */
  vaultValues?: Record<string, string>;
}) {
  const def = REGISTERS[register];
  const { user } = useAuth();
  const { showToast } = useToast();
  const canEdit = !!user && EDIT_ROLES[register].includes(user.role);

  const [data, setData] = useState<RegisterRecordResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [form, setForm] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setError(null);
    try {
      const res = await getRegisterRecord(register, recordId);
      setData(res);
      setForm(res.details.values);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not load the register fields.');
    }
  }, [register, recordId]);

  useEffect(() => {
    void load();
  }, [load]);

  async function onSave() {
    const checked = validateRegisterFields(register, form, data?.details.values ?? {});
    if (!checked.ok) {
      setError(checked.problem);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await saveRegisterDetails(register, recordId, checked.values);
      setEditing(false);
      showToast('Register fields saved.');
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not save the register fields.');
    } finally {
      setBusy(false);
    }
  }

  const firstRow = data?.rows[0]?.cells ?? {};
  // Consent: one row per purpose; show per-purpose columns for every purpose.
  const perPurpose = register === 'consent' && (data?.rows.length ?? 0) > 1;

  function cellValue(c: RegisterColumn): string {
    if (c.source === 'vault') return vaultValues?.[c.name] ?? '';
    if (perPurpose && c.source === 'record') {
      const values = [
        ...new Set((data?.rows ?? []).map((r) => r.cells[c.name] ?? '').filter(Boolean)),
      ];
      return values.join(' | ');
    }
    return firstRow[c.name] ?? '';
  }

  return (
    <div className="panel" data-testid={`register-fields-${register}`} style={{ marginTop: 16 }}>
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'baseline',
          gap: 12,
        }}
      >
        <div>
          <h2 style={{ margin: 0 }}>{def.title} — register fields</h2>
          <p className="muted" style={{ fontSize: '0.85rem', margin: '4px 0 0' }}>
            All {def.columns.length} columns of this record&apos;s row in{' '}
            <span className="mono">{workbookLocation(register)}</span>.
          </p>
        </div>
        {canEdit && !editing && data && (
          <button type="button" onClick={() => setEditing(true)} data-testid="edit-register-fields">
            Edit register fields
          </button>
        )}
      </div>

      {error && (
        <div className="error" style={{ marginTop: 8 }}>
          {error}
        </div>
      )}
      {!data && !error && <p className="muted">Loading…</p>}

      {data && (
        <div className="table-wrap" style={{ marginTop: 12 }}>
          <table>
            <thead>
              <tr>
                <th style={{ width: '32%' }}>Column</th>
                <th>Value</th>
                <th style={{ width: 150 }}>Source</th>
              </tr>
            </thead>
            <tbody>
              {def.columns.map((c) => (
                <tr key={c.name}>
                  <td>
                    {c.name}
                    {c.required && <span className="muted"> *</span>}
                  </td>
                  <td style={{ whiteSpace: 'pre-wrap' }}>
                    {editing && c.source === 'manual' ? (
                      <FieldInput
                        column={c}
                        value={form[c.name] ?? ''}
                        onChange={(v) => setForm((f) => ({ ...f, [c.name]: v }))}
                      />
                    ) : (
                      cellValue(c) || <span className="muted">—</span>
                    )}
                  </td>
                  <td>
                    <span className={`badge ${c.source === 'manual' ? 'info' : 'neutral'}`}>
                      {c.source === 'record'
                        ? 'From the record'
                        : c.source === 'manual'
                          ? 'Register field'
                          : 'Kept in your vault'}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {data && data.details.version > 0 && !editing && (
        <p className="muted" style={{ fontSize: '0.8rem', marginTop: 8 }}>
          Register fields version {data.details.version}
          {data.details.updatedAt
            ? `, saved ${new Date(data.details.updatedAt).toLocaleString()}`
            : ''}
          .
        </p>
      )}

      {editing && (
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 12 }}>
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setEditing(false);
              setForm(data?.details.values ?? {});
              setError(null);
            }}
          >
            Cancel
          </button>
          <button
            className="primary"
            type="button"
            disabled={busy}
            onClick={() => void onSave()}
            data-testid="save-register-fields"
          >
            {busy ? 'Saving…' : 'Save register fields'}
          </button>
        </div>
      )}
    </div>
  );
}

export function FieldInput({
  column,
  value,
  onChange,
}: {
  column: RegisterColumn;
  value: string;
  onChange: (value: string) => void;
}) {
  const label = `register-field-${column.name}`;
  if (column.input === 'textarea') {
    return (
      <textarea
        aria-label={column.name}
        data-testid={label}
        rows={3}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
    );
  }
  if (column.input === 'date') {
    return (
      <input
        aria-label={column.name}
        data-testid={label}
        type="date"
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
    );
  }
  if (column.input === 'multiselect') {
    const chosen = splitMultiValue(value);
    // Parts that are not offered options (typed on an older record) are shown
    // and kept, never silently dropped.
    const extra = chosen.filter((c) => !(column.options ?? []).includes(c));
    const toggle = (o: string, on: boolean) =>
      onChange(joinMultiValue(on ? [...chosen, o] : chosen.filter((c) => c !== o)));
    return (
      <div
        role="group"
        aria-label={column.name}
        data-testid={label}
        style={{ display: 'flex', flexWrap: 'wrap', gap: '2px 14px' }}
      >
        {[...(column.options ?? []), ...extra].map((o) => (
          <label
            key={o}
            style={{ display: 'flex', alignItems: 'center', gap: 4, margin: 0, fontWeight: 400 }}
          >
            <input
              type="checkbox"
              style={{ width: 'auto' }}
              checked={chosen.includes(o)}
              onChange={(e) => toggle(o, e.target.checked)}
            />
            {o}
          </label>
        ))}
      </div>
    );
  }
  if (
    column.input === 'yesno' ||
    column.input === 'yesnounknown' ||
    column.input === 'yesnona' ||
    column.input === 'select'
  ) {
    const options: readonly string[] =
      column.input === 'yesno'
        ? YES_NO
        : column.input === 'yesnounknown'
          ? YES_NO_UNKNOWN
          : column.input === 'yesnona'
            ? YES_NO_NA
            : (column.options ?? []);
    // A stored value that is no longer offered stays selectable as itself.
    const legacy = value && !options.includes(value) ? value : null;
    return (
      <select
        aria-label={column.name}
        data-testid={label}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      >
        <option value="">—</option>
        {options.map((o) => (
          <option key={o} value={o}>
            {o}
          </option>
        ))}
        {legacy && <option value={legacy}>{legacy} (previous value)</option>}
      </select>
    );
  }
  // Free text, optionally with suggestions (typed values are kept as written).
  const listId = column.suggestions?.length ? `${label}-suggestions` : undefined;
  return (
    <>
      <input
        aria-label={column.name}
        data-testid={label}
        value={value}
        inputMode={column.input === 'number' ? 'numeric' : undefined}
        placeholder={column.hint ?? (column.multiple ? 'Separate several with commas' : undefined)}
        list={listId}
        onChange={(e) => onChange(e.target.value)}
      />
      {listId && (
        <datalist id={listId}>
          {column.suggestions!.map((s) => (
            <option key={s} value={s} />
          ))}
        </datalist>
      )}
    </>
  );
}
