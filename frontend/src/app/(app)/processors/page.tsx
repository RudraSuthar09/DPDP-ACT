'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ThirdPartyProcessor } from '@dpdp/shared';
import { apiFetch, ApiError } from '../../../lib/api';
import { ModuleRegisterViews } from '../../../components/ModuleRegisterViews';
import { useAuth } from '../../../lib/auth';
import { PageHeader } from '../../../components/PageHeader';

const MANAGE_ROLES = new Set(['owner', 'dpo', 'compliance_officer']);
type StatusFilter = 'all' | 'Active' | 'Inactive';

/** The operational status as recorded (an older record may hold a previous value). */
function operationalStatus(p: ThirdPartyProcessor): string {
  return p.status === 'removed' ? 'Removed' : p.values['Status'] || '—';
}
function statusBadge(status: string): string {
  if (status === 'Active') return 'success';
  if (status === 'Inactive' || status === 'Removed') return 'neutral';
  return 'warning';
}

/**
 * Third Party Processor Register: external service providers that process
 * personal data on the organisation's behalf, recorded by hand or imported
 * from Excel (22 artifact columns). The table shows a summary; everything else is on
 * the record's page.
 */
function ProcessorsPage() {
  const { user } = useAuth();
  const router = useRouter();
  const canManage = !!user && MANAGE_ROLES.has(user.role);
  const [processors, setProcessors] = useState<ThirdPartyProcessor[]>([]);
  const [includeRemoved, setIncludeRemoved] = useState(false);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<StatusFilter>('all');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const q = includeRemoved ? '?includeRemoved=true' : '';
      setProcessors(
        (await apiFetch<{ processors: ThirdPartyProcessor[] }>(`/processors${q}`)).processors,
      );
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not load the processor register.');
    } finally {
      setLoading(false);
    }
  }, [includeRemoved]);

  useEffect(() => {
    void load();
  }, [load]);

  const current = processors.filter((p) => p.status === 'active');
  const counts = {
    total: current.length,
    active: current.filter((p) => p.values['Status'] === 'Active').length,
    inactive: current.filter((p) => p.values['Status'] === 'Inactive').length,
  };

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return processors.filter((p) => {
      if (filter !== 'all' && p.values['Status'] !== filter) return false;
      if (!q) return true;
      return [p.vendorId, p.values['Processor Name'] ?? '', p.values['Service Provided'] ?? '']
        .join(' ')
        .toLowerCase()
        .includes(q);
    });
  }, [processors, query, filter]);

  return (
    <div>
      <PageHeader
        subtitle="Add processors, track their status and link them to your Data Inventory."
        actions={
          canManage ? (
            <button
              className="primary"
              type="button"
              onClick={() => router.push('/processors/new')}
              data-testid="add-processor"
            >
              + Add processor
            </button>
          ) : undefined
        }
      />
      {error && <div className="error">{error}</div>}

      <div
        style={{ display: 'flex', gap: 12, flexWrap: 'wrap', marginBottom: 16 }}
        data-testid="processor-counts"
      >
        {[
          ['Total processors', counts.total],
          ['Active', counts.active],
          ['Inactive', counts.inactive],
        ].map(([label, n]) => (
          <div
            key={label}
            className="panel"
            style={{ margin: 0, minWidth: 150, padding: '10px 14px' }}
          >
            <div className="muted" style={{ fontSize: '0.8rem' }}>
              {label}
            </div>
            <div style={{ fontSize: '1.5rem', fontWeight: 600 }}>{loading ? '…' : n}</div>
          </div>
        ))}
      </div>

      <div
        className="toolbar"
        style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}
      >
        <input
          placeholder="Search by name, Vendor ID or service…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          style={{ maxWidth: 340 }}
          data-testid="processor-search"
        />
        <select
          value={filter}
          onChange={(e) => setFilter(e.target.value as StatusFilter)}
          style={{ width: 'auto' }}
          data-testid="processor-status-filter"
          aria-label="Operational status"
        >
          <option value="all">All statuses</option>
          <option value="Active">Active</option>
          <option value="Inactive">Inactive</option>
        </select>
        <label style={{ display: 'flex', alignItems: 'center', gap: 6, margin: 0 }}>
          <input
            type="checkbox"
            style={{ width: 'auto' }}
            checked={includeRemoved}
            onChange={(e) => setIncludeRemoved(e.target.checked)}
          />
          Show removed
        </label>
        <span className="muted" style={{ marginLeft: 'auto' }}>
          {visible.length} of {processors.length}
        </span>
      </div>

      {loading && <p className="muted">Loading…</p>}
      {!loading && processors.length === 0 && (
        <p className="muted" data-testid="no-processors">
          No processors recorded yet. Add the external service providers that handle personal data
          for you — for example a booking engine, payroll provider, cloud host or accounting
          software.
        </p>
      )}
      {!loading && processors.length > 0 && (
        <div className="table-wrap">
          <table data-testid="processors-table">
            <thead>
              <tr>
                <th>Vendor ID</th>
                <th>Processor Name</th>
                <th>Service Provided</th>
                <th>DPA Status</th>
                <th>Next Review Date</th>
                <th>Operational Status</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {visible.map((p) => {
                const st = operationalStatus(p);
                return (
                  <tr
                    key={p.id}
                    className={p.status === 'removed' ? 'muted' : undefined}
                    data-testid={`processor-row-${p.vendorId}`}
                  >
                    <td className="mono">{p.vendorId}</td>
                    <td>{p.values['Processor Name'] || <span className="muted">—</span>}</td>
                    <td>{p.values['Service Provided'] || <span className="muted">—</span>}</td>
                    <td>
                      {p.values['DPA Signed'] ? (
                        `Signed: ${p.values['DPA Signed']}`
                      ) : (
                        <span className="muted">—</span>
                      )}
                    </td>
                    <td>{p.values['Next Review Date'] || <span className="muted">—</span>}</td>
                    <td>
                      <span className={`badge ${statusBadge(st)}`}>{st}</span>
                    </td>
                    <td style={{ whiteSpace: 'nowrap' }}>
                      <Link href={`/processors/${p.id}`}>View details</Link>
                      {canManage && p.status === 'active' && (
                        <>
                          {' · '}
                          <Link
                            href={`/processors/${p.id}?edit=1`}
                            data-testid={`edit-${p.vendorId}`}
                          >
                            Edit
                          </Link>
                        </>
                      )}
                    </td>
                  </tr>
                );
              })}
              {visible.length === 0 && (
                <tr>
                  <td colSpan={7} className="muted">
                    No processor matches this search.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

/** Third Party Processors: the artifact register (default view) and the manage processors. */
export default function ProcessorsModule() {
  return (
    <ModuleRegisterViews
      register="processors"
      title="Third Party Processors"
      subtitle="External service providers that process personal data on your behalf: your register records and processor management."
      workflowView="manage"
      workflowLabel="Manage processors"
      workflow={<ProcessorsPage />}
    />
  );
}
