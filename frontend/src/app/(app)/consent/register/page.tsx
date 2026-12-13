'use client';

import Link from 'next/link';
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ConsentRegisterItem } from '@dpdp/shared';
import { apiFetch, ApiError } from '../../../../lib/api';
import { ModuleRegisterViews } from '../../../../components/ModuleRegisterViews';
import { useAuth } from '../../../../lib/auth';
import { PageHeader } from '../../../../components/PageHeader';
import { readVaultNames, VaultReadError } from '../../../../lib/registers';

const VAULT_VIEWERS = new Set(['owner', 'dpo', 'compliance_officer']);

function statusBadge(status: string): string {
  if (status === 'Active') return 'success';
  if (status === 'Withdrawn' || status === 'Erased') return 'error';
  if (status === 'Partly withdrawn') return 'warning';
  return 'neutral';
}

/**
 * The Consent Register: every consent record (one consent reference per form
 * submission). The register data comes from DPDP; the customer's name is read
 * live from the business's own vault through the Gateway and is never stored
 * in DPDP.
 */
function ConsentRegisterPage() {
  const { user } = useAuth();
  const canViewVault = !!user && VAULT_VIEWERS.has(user.role);
  const [items, setItems] = useState<ConsentRegisterItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [names, setNames] = useState<Map<string, string>>(new Map());
  const [namesNote, setNamesNote] = useState<string | null>(null);
  const [query, setQuery] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setItems((await apiFetch<{ items: ConsentRegisterItem[] }>('/consent/register')).items);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not load the Consent Register.');
    } finally {
      setLoading(false);
    }
  }, []);

  const loadNames = useCallback(async () => {
    setNamesNote(null);
    try {
      const view = await readVaultNames();
      setNames(
        new Map(
          view.names
            .filter((n) => n.customerName)
            .map((n) => [n.consentRefId, n.customerName as string]),
        ),
      );
    } catch (err) {
      setNamesNote(
        err instanceof VaultReadError
          ? err.message
          : 'Customer names could not be read from the vault.',
      );
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (canViewVault && items.length > 0) void loadNames();
  }, [canViewVault, items.length, loadNames]);

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items;
    return items.filter((i) =>
      [
        i.consentRefId,
        i.dataPrincipalId,
        names.get(i.consentRefId) ?? '',
        i.formName,
        ...i.purposes.map((p) => p.label),
      ]
        .join(' ')
        .toLowerCase()
        .includes(q),
    );
  }, [items, names, query]);

  return (
    <div>
      <PageHeader subtitle="Every consent record collected through your forms. Open a record to see exactly what the customer submitted." />

      {error && <div className="error">{error}</div>}
      {namesNote && (
        <div className="notice" data-testid="names-note">
          Names not shown: {namesNote}
        </div>
      )}

      <div className="toolbar">
        <input
          placeholder="Search by consent ID, name, data principal ID, purpose…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          style={{ maxWidth: 420 }}
          data-testid="consent-register-search"
        />
        <span className="muted" style={{ marginLeft: 'auto' }}>
          {visible.length} of {items.length} records
        </span>
      </div>

      {loading && <p className="muted">Loading…</p>}
      {!loading && items.length === 0 && (
        <p className="muted" data-testid="consent-register-empty">
          No consent records yet. They appear here as soon as a customer submits one of your forms.
        </p>
      )}
      {!loading && items.length > 0 && (
        <div className="table-wrap">
          <table data-testid="consent-register-table">
            <thead>
              <tr>
                <th>Consent ID</th>
                <th>Data Principal ID</th>
                <th>Customer name</th>
                <th>Purpose of processing</th>
                <th>Consent date</th>
                <th>Status</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {visible.map((i) => (
                <tr key={i.consentRefId} data-testid={`consent-row-${i.consentRefId}`}>
                  <td className="mono">{i.consentRefId}</td>
                  <td className="mono">{i.dataPrincipalId}</td>
                  <td>{names.get(i.consentRefId) ?? <span className="muted">—</span>}</td>
                  <td>
                    {i.purposes.map((p) => (
                      <div key={p.purposeId}>
                        {p.label}
                        {p.status !== 'Active' && (
                          <span className="muted" style={{ fontSize: '0.8rem' }}>
                            {' '}
                            ({p.status})
                          </span>
                        )}
                      </div>
                    ))}
                  </td>
                  <td>{new Date(i.submittedAt).toLocaleString()}</td>
                  <td>
                    <span className={`badge ${statusBadge(i.status)}`}>{i.status}</span>
                  </td>
                  <td>
                    <Link
                      href={`/consent/register/${i.consentRefId}`}
                      data-testid={`view-${i.consentRefId}`}
                    >
                      View details
                    </Link>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

/** Consent Register: the artifact register (default view) and the consent receipts. */
export default function ConsentRegisterModule() {
  return (
    <ModuleRegisterViews
      register="consent"
      title="Consent Register"
      subtitle="Consent given by your customers, for each purpose."
      workflows={[
        {
          view: 'receipts',
          label: 'Consent receipts',
          content: <ConsentRegisterPage />,
          hidden: true,
        },
      ]}
    />
  );
}
