'use client';

import { currentRegisterFields, manualColumns, validateRegisterFields } from '@dpdp/shared';
import { useState } from 'react';
import { FieldInput } from './RegisterFieldsPanel';

/**
 * The processor form (Vendor ID is generated), in the register's column order. Nothing is pre-filled except what the record already holds:
 * a contract term or assessment nobody has checked stays empty or "Unknown".
 */
export function ProcessorForm({
  initial,
  submitLabel,
  busy,
  onSubmit,
  onCancel,
}: {
  initial: Record<string, string>;
  submitLabel: string;
  busy: boolean;
  onSubmit: (values: Record<string, string>) => void;
  onCancel: () => void;
}) {
  // Only the register's current fields: a retired one stays in the record's
  // history and is not sent back.
  const [original] = useState(() => currentRegisterFields('processors', initial));
  const [form, setForm] = useState<Record<string, string>>(original);
  const [problem, setProblem] = useState<string | null>(null);
  const columns = manualColumns('processors');

  return (
    <form
      className="panel"
      data-testid="processor-form"
      onSubmit={(e) => {
        e.preventDefault();
        const checked = validateRegisterFields('processors', form, original);
        if (!checked.ok) {
          setProblem(checked.problem);
          return;
        }
        setProblem(null);
        onSubmit(checked.values);
      }}
    >
      {problem && <div className="error">{problem}</div>}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fill, minmax(280px, 1fr))',
          gap: '4px 16px',
        }}
      >
        {columns.map((c) => (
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
              {c.required && ' *'}
            </label>
            <FieldInput
              column={c}
              value={form[c.name] ?? ''}
              onChange={(v) => setForm((f) => ({ ...f, [c.name]: v }))}
            />
          </div>
        ))}
      </div>
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 12 }}>
        <button type="button" disabled={busy} onClick={onCancel}>
          Cancel
        </button>
        <button className="primary" type="submit" disabled={busy} data-testid="processor-submit">
          {busy ? 'Saving…' : submitLabel}
        </button>
      </div>
    </form>
  );
}
