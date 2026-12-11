'use client';

import Link from 'next/link';
import { useParams, useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import { manualColumns, PROCESSOR_SECTIONS, type ThirdPartyProcessor } from '@dpdp/shared';
import { apiFetch, ApiError } from '../../../../lib/api';
import { useAuth } from '../../../../lib/auth';
import { useDialog } from '../../../../components/Dialog';
import { PageHeader } from '../../../../components/PageHeader';
import { ProcessorForm } from '../../../../components/ProcessorForm';
import { useToast } from '../../../../components/Toast';

const MANAGE_ROLES = new Set(['owner', 'dpo', 'compliance_officer']);

/** One processor: every register field, grouped as on the form. */
export default function ProcessorPage() {
  const { id } = useParams<{ id: string }>();
  const search = useSearchParams();
  const { user } = useAuth();
  const { showToast } = useToast();
  const { promptText } = useDialog();
  const canManage = !!user && MANAGE_ROLES.has(user.role);
  const [p, setP] = useState<ThirdPartyProcessor | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState(search.get('edit') === '1');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setP((await apiFetch<{ processor: ThirdPartyProcessor }>(`/processors/${id}`)).processor);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not load this processor.');
    }
  }, [id]);

  useEffect(() => {
    void load();
  }, [load]);

  async function onSave(values: Record<string, string>) {
    setBusy(true);
    setError(null);
    try {
      const res = await apiFetch<{ processor: ThirdPartyProcessor }>(`/processors/${id}`, {
        method: 'PUT',
        body: { fields: values },
      });
      setP(res.processor);
      setEditing(false);
      showToast('Processor updated.');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not save this processor.');
    } finally {
      setBusy(false);
    }
  }

  async function onSetStatus(status: 'Active' | 'Inactive') {
    const reason = await promptText({
      title: status === 'Inactive' ? 'Deactivate this processor' : 'Activate this processor',
      label: 'Reason (kept in the audit log)',
      required: false,
      confirmLabel: status === 'Inactive' ? 'Deactivate' : 'Activate',
    });
    if (reason === null) return;
    setBusy(true);
    setError(null);
    try {
      const res = await apiFetch<{ processor: ThirdPartyProcessor }>(`/processors/${id}/status`, {
        method: 'POST',
        body: { status, reason: reason.trim() || undefined },
      });
      setP(res.processor);
      showToast(status === 'Inactive' ? 'Processor deactivated.' : 'Processor activated.');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not change the status.');
    } finally {
      setBusy(false);
    }
  }

  async function onRemove() {
    const reason = await promptText({
      title: 'Remove this processor (recorded by mistake)',
      label:
        'Why is it being removed? Kept in the audit log. To stop using a processor, deactivate it instead.',
      required: true,
      confirmLabel: 'Remove',
    });
    if (!reason) return;
    try {
      const res = await apiFetch<{ processor: ThirdPartyProcessor }>(`/processors/${id}/remove`, {
        method: 'POST',
        body: { reason },
      });
      setP(res.processor);
      showToast('Processor removed.');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not remove this processor.');
    }
  }

  if (!p) return error ? <div className="error">{error}</div> : <p className="muted">Loading…</p>;
  const opStatus = p.values['Status'] || '';
  const columns = manualColumns('processors');

  return (
    <div>
      <p>
        <Link href="/processors">← Third Party Processors</Link>
      </p>
      <PageHeader
        title={`${p.values['Processor Name'] ?? 'Processor'} (${p.vendorId})`}
        subtitle={
          <>
            {p.status === 'removed' ? (
              <span className="badge error">Removed</span>
            ) : (
              <span
                className={`badge ${opStatus === 'Active' ? 'success' : opStatus ? 'neutral' : 'warning'}`}
                data-testid="processor-status"
              >
                {opStatus || 'Status not set'}
              </span>
            )}{' '}
            · version {p.version}
            {p.updatedAt ? ` · updated ${new Date(p.updatedAt).toLocaleString()}` : ''}
          </>
        }
        actions={
          canManage && p.status === 'active' && !editing ? (
            <>
              <button type="button" onClick={() => setEditing(true)} data-testid="edit-processor">
                Edit
              </button>
              {opStatus === 'Active' ? (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void onSetStatus('Inactive')}
                  data-testid="deactivate-processor"
                >
                  Deactivate
                </button>
              ) : (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void onSetStatus('Active')}
                  data-testid="activate-processor"
                >
                  Activate
                </button>
              )}
              <button type="button" className="link-button" onClick={() => void onRemove()}>
                Remove
              </button>
            </>
          ) : undefined
        }
      />
      {error && <div className="error">{error}</div>}
      {editing ? (
        <ProcessorForm
          initial={p.values}
          submitLabel="Save changes"
          busy={busy}
          onSubmit={(v) => void onSave(v)}
          onCancel={() => setEditing(false)}
        />
      ) : (
        <div data-testid="processor-details">
          {PROCESSOR_SECTIONS.map((section) => (
            <div key={section} className="panel">
              <h3 style={{ marginTop: 0 }}>{section}</h3>
              <div className="table-wrap">
                <table>
                  <tbody>
                    {section === PROCESSOR_SECTIONS[0] && (
                      <tr>
                        <td style={{ width: '32%' }}>Vendor ID</td>
                        <td className="mono">{p.vendorId}</td>
                      </tr>
                    )}
                    {columns
                      .filter((c) => c.section === section)
                      .map((c) => (
                        <tr key={c.name}>
                          <td style={{ width: '32%' }}>{c.name}</td>
                          <td style={{ whiteSpace: 'pre-wrap' }}>
                            {p.values[c.name] || <span className="muted">—</span>}
                          </td>
                        </tr>
                      ))}
                  </tbody>
                </table>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
