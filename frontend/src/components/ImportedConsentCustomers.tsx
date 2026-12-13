'use client';

import Link from 'next/link';
import { useCallback, useState } from 'react';
import type { RegisterViewRow } from '@dpdp/shared';
import { readRegister, RegisterVaultError } from '../lib/register-vault';

interface Group {
  dataPrincipalId: string;
  name: string;
  rows: RegisterViewRow[];
}

/**
 * Consent records that were added to the Consent Register workbook by hand or
 * by Excel import (historical consent). They exist only in the local vault, so
 * they are read through the Gateway on request and grouped by Data Principal
 * ID — never matched to hosted-form customers by name. They carry no DPDP
 * receipt or submission evidence, and are labelled so.
 */
export function ImportedConsentCustomers() {
  const [groups, setGroups] = useState<Group[] | null>(null);
  const [state, setState] = useState<'idle' | 'loading' | 'failed'>('idle');
  const [note, setNote] = useState<string | null>(null);

  const load = useCallback(async () => {
    setState('loading');
    setNote(null);
    try {
      const rows: RegisterViewRow[] = [];
      for (let page = 1; page <= 25; page += 1) {
        const view = await readRegister('consent', { page, pageSize: 200 });
        rows.push(...view.rows.filter((r) => r.origin === 'entry' || r.origin === 'external'));
        if (page * view.pageSize >= view.matched) break;
      }
      const byId = new Map<string, Group>();
      for (const r of rows) {
        const id = (r.values['Data Principal ID'] ?? '').trim() || '(no Data Principal ID)';
        const g = byId.get(id) ?? { dataPrincipalId: id, name: '', rows: [] };
        g.rows.push(r);
        const name = (r.values['Data Principal Name'] ?? '').trim();
        // Show a name only when every record of this ID agrees on it.
        g.name = g.rows.length === 1 ? name : g.name === name ? name : '';
        byId.set(id, g);
      }
      setGroups(
        [...byId.values()].sort((a, b) => a.dataPrincipalId.localeCompare(b.dataPrincipalId)),
      );
      setState('idle');
    } catch (err) {
      setState('failed');
      setNote(
        err instanceof RegisterVaultError ? err.message : 'The Consent Register could not be read.',
      );
    }
  }, []);

  return (
    <div className="panel" data-testid="imported-consent-customers" style={{ marginTop: 20 }}>
      <h3 style={{ marginTop: 0 }}>Imported and manually added consent records</h3>
      <p className="muted" style={{ marginTop: 0 }}>
        Historical consent added to the Consent Register workbook (by hand or Excel import). Kept
        only in your local vault; DPDP holds no receipt or form submission for these.
      </p>
      <button
        type="button"
        onClick={() => void load()}
        disabled={state === 'loading'}
        data-testid="imported-consent-load"
      >
        {state === 'loading' ? 'Reading the vault…' : groups ? 'Refresh' : 'Show from vault'}
      </button>
      {note && <div className="error">{note}</div>}
      {groups && groups.length === 0 && (
        <p className="muted">No imported or manually added consent records.</p>
      )}
      {groups && groups.length > 0 && (
        <div className="table-wrap" style={{ marginTop: 10 }}>
          <table data-testid="imported-consent-table">
            <thead>
              <tr>
                <th>Data Principal ID</th>
                <th>Name</th>
                <th>Consent IDs</th>
                <th>Purposes</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {groups.map((g) => (
                <tr key={g.dataPrincipalId}>
                  <td className="mono">{g.dataPrincipalId}</td>
                  <td>{g.name || <span className="muted">—</span>}</td>
                  <td className="mono">
                    {[...new Set(g.rows.map((r) => r.values['Consent ID'] ?? ''))]
                      .filter(Boolean)
                      .join(', ')}
                  </td>
                  <td>
                    {[...new Set(g.rows.map((r) => r.values['Purpose of Processing'] ?? ''))]
                      .filter(Boolean)
                      .join('; ')}
                  </td>
                  <td>
                    {[...new Set(g.rows.map((r) => r.values['Processing Status'] ?? ''))]
                      .filter(Boolean)
                      .join(', ') || <span className="muted">—</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="muted" style={{ marginBottom: 0 }}>
        <Link href="/consent/register?view=records">Open the Consent Register records</Link> to view
        or edit these records.
      </p>
    </div>
  );
}
