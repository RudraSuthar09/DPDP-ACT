'use client';

import { useState } from 'react';
import { apiFetch, ApiError } from '../../../../lib/api';
import { useAuth } from '../../../../lib/auth';
import { useDialog } from '../../../../components/Dialog';
import { useToast } from '../../../../components/Toast';

const LOOKUP_ROLES = new Set(['owner', 'dpo', 'compliance_officer']);

type LookupBy = 'consent_ref' | 'local_reference' | 'contact' | 'subject_key';
const LOOKUP_OPTIONS: Array<{ by: LookupBy; label: string; placeholder: string }> = [
  { by: 'consent_ref', label: 'Consent reference', placeholder: 'CR-7K3M9QXA' },
  { by: 'local_reference', label: 'Folio / client code', placeholder: 'ROOM-204' },
  { by: 'contact', label: 'Mobile or email', placeholder: '98765 43210' },
  { by: 'subject_key', label: 'Subject key', placeholder: '64-character key' },
];

interface Purpose {
  purposeId: string;
  purposeName: string | null;
  purposeKey: string | null;
  legalBasis: 'CONSENT' | 'STATUTORY_OR_SERVICE';
  status: 'active' | 'withdrawn' | 'expired' | 'not_given' | 'held';
  holdReason: string | null;
  retainUntil: string | null;
  lastChangedAt: string | null;
}
interface Match {
  subjectKey: string;
  submissions: Array<{
    id: string;
    consentRefId: string | null;
    formName: string;
    captureChannel: string | null;
    localReference: string | null;
    submittedAt: string;
    vaultState: string;
    receiptPath: string | null;
    files: Array<{
      fieldLabel: string;
      filename: string;
      byteSize: number;
      contentType: string | null;
    }>;
  }>;
  purposes: Purpose[];
  consentHistory: Array<{
    purposeId: string;
    purposeName: string | null;
    status: string;
    occurredAt: string;
    source: string;
  }>;
  requests: Array<{
    referenceCode: string;
    rightType: string | null;
    status: string;
    createdAt: string;
    closedAt: string | null;
    dueAt: string | null;
  }>;
  vaultTasks: Array<{
    id: string;
    kind: 'WITHDRAWAL' | 'ERASURE';
    requestReference: string | null;
    status: 'PENDING' | 'COMPLETED' | 'HELD_BY_STATUTORY_LAW';
    holdReason: string | null;
    retainUntil: string | null;
    result: {
      recordsMatched: number;
      purposesErased: number;
      purposesHeld: number;
      filesRemoved: number;
    } | null;
    attempts: number;
    lastError: string | null;
    createdAt: string;
  }>;
}

const STATUS_BADGE: Record<Purpose['status'], { className: string; label: string }> = {
  active: { className: 'badge success', label: 'Active' },
  withdrawn: { className: 'badge denied', label: 'Withdrawn' },
  expired: { className: 'badge neutral', label: 'Expired' },
  not_given: { className: 'badge neutral', label: 'Not given' },
  held: { className: 'badge warning', label: 'Held (by law)' },
};

const TASK_BADGE: Record<Match['vaultTasks'][number]['status'], string> = {
  PENDING: 'badge info',
  COMPLETED: 'badge success',
  HELD_BY_STATUTORY_LAW: 'badge warning',
};

const VAULT_STATE: Record<string, string> = {
  delivered: 'In vault',
  pending: 'Waiting for Gateway',
  failed: 'Vault write failed',
  partially_delivered: 'Vault write failed',
};

const date = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : '—');

/**
 * Customer Detail Lookup: one person's consent history, purpose statuses,
 * rights requests, vault receipts/files and withdrawal/erasure tasks. The
 * lookup value is POSTed (never put in a URL); field values themselves stay in
 * the business's local vault — use Gateway Setup → Vault & exports on that PC
 * for a full copy of a person's records.
 */
export default function CustomerLookupPage() {
  const { user } = useAuth();
  const canUse = !!user && LOOKUP_ROLES.has(user.role);
  const { promptText } = useDialog();
  const { showToast } = useToast();
  const [by, setBy] = useState<LookupBy>('consent_ref');
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [matches, setMatches] = useState<Match[] | null>(null);

  async function search(e?: React.FormEvent) {
    e?.preventDefault();
    if (!value.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const res = await apiFetch<{ matches: Match[] }>('/consent/lookup', {
        method: 'POST',
        body: { by, value: value.trim() },
      });
      setMatches(res.matches);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Lookup failed.');
      setMatches(null);
    } finally {
      setBusy(false);
    }
  }

  async function requestErasure(subjectKey: string) {
    const reason = await promptText({
      title: 'Erase this person’s vault records',
      label: 'Reason (e.g. guest asked at the front desk)',
      required: true,
      confirmLabel: 'Send to Gateway',
    });
    if (reason === null) return;
    setBusy(true);
    setError(null);
    try {
      await apiFetch('/consent/lookup/erasure', { method: 'POST', body: { subjectKey, reason } });
      showToast('Erasure task sent to your Gateway. Records required by law will be held.');
      await search();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not queue the erasure.');
    } finally {
      setBusy(false);
    }
  }

  if (!canUse)
    return (
      <p className="muted">
        Customer lookup is available to the owner, DPO and compliance officer.
      </p>
    );
  const option = LOOKUP_OPTIONS.find((o) => o.by === by)!;

  return (
    <div>
      <h1>Customer lookup</h1>
      <p className="muted">
        Find one person by their consent reference, folio or client code, mobile or email, or
        subject key. DPDP shows what it holds — consent history, purpose status, requests and vault
        tasks. The person&apos;s own details and files are in your local vault.
      </p>

      <form
        onSubmit={(e) => void search(e)}
        className="panel"
        style={{ display: 'flex', gap: 12, alignItems: 'flex-end', flexWrap: 'wrap' }}
      >
        <div>
          <label htmlFor="lookup-by">Look up by</label>
          <select
            id="lookup-by"
            value={by}
            onChange={(e) => setBy(e.target.value as LookupBy)}
            disabled={busy}
          >
            {LOOKUP_OPTIONS.map((o) => (
              <option key={o.by} value={o.by}>
                {o.label}
              </option>
            ))}
          </select>
        </div>
        <div style={{ flex: '1 1 260px' }}>
          <label htmlFor="lookup-value">{option.label}</label>
          <input
            id="lookup-value"
            value={value}
            onChange={(e) => setValue(e.target.value)}
            placeholder={option.placeholder}
            disabled={busy}
            autoComplete="off"
          />
        </div>
        <button
          className="primary"
          type="submit"
          disabled={busy || !value.trim()}
          data-testid="lookup-submit"
        >
          {busy ? 'Searching…' : 'Look up'}
        </button>
      </form>

      {error && (
        <div className="error" style={{ marginTop: 12 }}>
          {error}
        </div>
      )}
      {matches && matches.length === 0 && (
        <p className="muted" style={{ marginTop: 12 }}>
          No one found for that {option.label.toLowerCase()}.
        </p>
      )}
      {matches && matches.length > 1 && (
        <div className="notice" style={{ marginTop: 12 }}>
          {matches.length} people share this {option.label.toLowerCase()} — each is shown separately
          below.
        </div>
      )}

      {matches?.map((m) => (
        <div
          key={m.subjectKey}
          className="panel"
          style={{ marginTop: 16 }}
          data-testid="lookup-match"
        >
          <div style={{ display: 'flex', gap: 12, alignItems: 'baseline', flexWrap: 'wrap' }}>
            <h2 style={{ margin: 0 }}>Person</h2>
            <span
              className="mono muted"
              style={{ fontSize: '0.75rem', wordBreak: 'break-all' }}
              title="Subject key (pseudonymous)"
            >
              {m.subjectKey}
            </span>
            <button
              type="button"
              disabled={busy || m.submissions.length === 0}
              onClick={() => void requestErasure(m.subjectKey)}
              style={{ marginLeft: 'auto' }}
            >
              Erase vault records…
            </button>
          </div>

          <h3>Purposes</h3>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Purpose</th>
                  <th>Basis</th>
                  <th>Status</th>
                  <th>Kept until / why</th>
                </tr>
              </thead>
              <tbody>
                {m.purposes.map((p) => (
                  <tr
                    key={p.purposeId}
                    data-testid={`lookup-purpose-${p.purposeKey ?? p.purposeId}`}
                  >
                    <td>
                      {p.purposeName ?? p.purposeId}
                      {p.purposeKey && (
                        <div className="mono muted" style={{ fontSize: '0.75rem' }}>
                          03_purpose_records/{p.purposeKey}/
                        </div>
                      )}
                    </td>
                    <td>{p.legalBasis === 'CONSENT' ? 'Consent' : 'Service / law'}</td>
                    <td>
                      <span className={STATUS_BADGE[p.status].className}>
                        {STATUS_BADGE[p.status].label}
                      </span>
                    </td>
                    <td className="muted" style={{ fontSize: '0.85rem' }}>
                      {p.status === 'held'
                        ? `${p.retainUntil ?? '—'} · ${p.holdReason ?? ''}`
                        : '—'}
                    </td>
                  </tr>
                ))}
                {m.purposes.length === 0 && (
                  <tr>
                    <td colSpan={4} className="muted">
                      No purposes recorded.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>

          <h3>Receipts &amp; vault files</h3>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Reference</th>
                  <th>Form</th>
                  <th>Submitted</th>
                  <th>Vault</th>
                  <th>Files</th>
                </tr>
              </thead>
              <tbody>
                {m.submissions.map((s) => (
                  <tr key={s.id}>
                    <td className="mono">
                      {s.consentRefId ?? '—'}
                      {s.localReference && (
                        <div className="muted" style={{ fontSize: '0.75rem' }}>
                          {s.localReference}
                        </div>
                      )}
                      {s.receiptPath && (
                        <div className="muted" style={{ fontSize: '0.7rem' }}>
                          {s.receiptPath}
                        </div>
                      )}
                    </td>
                    <td>{s.formName}</td>
                    <td className="muted">{date(s.submittedAt)}</td>
                    <td>{VAULT_STATE[s.vaultState] ?? s.vaultState}</td>
                    <td style={{ fontSize: '0.85rem' }}>
                      {s.files.length === 0 ? (
                        <span className="muted">—</span>
                      ) : (
                        s.files.map((f) => (
                          <div key={f.filename}>
                            {f.fieldLabel}: <span className="mono">{f.filename}</span>{' '}
                            <span className="muted">({Math.ceil(f.byteSize / 1024)} KB)</span>
                          </div>
                        ))
                      )}
                    </td>
                  </tr>
                ))}
                {m.submissions.length === 0 && (
                  <tr>
                    <td colSpan={5} className="muted">
                      No form submissions.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>

          <h3>Withdrawal &amp; erasure tasks</h3>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Task</th>
                  <th>Requested</th>
                  <th>Status</th>
                  <th>Outcome</th>
                </tr>
              </thead>
              <tbody>
                {m.vaultTasks.map((t) => (
                  <tr key={t.id} data-testid="lookup-task">
                    <td>
                      {t.kind === 'ERASURE' ? 'Erasure' : 'Withdrawal'}
                      {t.requestReference && (
                        <div className="mono muted" style={{ fontSize: '0.75rem' }}>
                          {t.requestReference}
                        </div>
                      )}
                    </td>
                    <td className="muted">{date(t.createdAt)}</td>
                    <td>
                      <span className={TASK_BADGE[t.status]}>
                        {t.status === 'HELD_BY_STATUTORY_LAW'
                          ? 'Held by law'
                          : t.status === 'PENDING'
                            ? 'Waiting for Gateway'
                            : 'Completed'}
                      </span>
                    </td>
                    <td className="muted" style={{ fontSize: '0.85rem' }}>
                      {t.result
                        ? `${t.result.purposesErased} erased, ${t.result.purposesHeld} held`
                        : t.lastError
                          ? `Retrying (${t.lastError})`
                          : '—'}
                      {t.status === 'HELD_BY_STATUTORY_LAW' && (
                        <div>
                          Kept until {t.retainUntil ?? '—'}: {t.holdReason}
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
                {m.vaultTasks.length === 0 && (
                  <tr>
                    <td colSpan={4} className="muted">
                      No tasks.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>

          <h3>Rights requests</h3>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Reference</th>
                  <th>Right</th>
                  <th>Status</th>
                  <th>Due</th>
                </tr>
              </thead>
              <tbody>
                {m.requests.map((r) => (
                  <tr key={r.referenceCode}>
                    <td className="mono">{r.referenceCode}</td>
                    <td>{r.rightType ?? '—'}</td>
                    <td>{r.status}</td>
                    <td className="muted">{date(r.dueAt)}</td>
                  </tr>
                ))}
                {m.requests.length === 0 && (
                  <tr>
                    <td colSpan={4} className="muted">
                      No rights requests linked to this person.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>

          <h3>Consent history</h3>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>When</th>
                  <th>Purpose</th>
                  <th>Event</th>
                  <th>Source</th>
                </tr>
              </thead>
              <tbody>
                {m.consentHistory.map((h, i) => (
                  <tr key={`${h.purposeId}-${h.occurredAt}-${i}`}>
                    <td className="muted">{date(h.occurredAt)}</td>
                    <td>{h.purposeName ?? h.purposeId}</td>
                    <td>
                      <span
                        className={`badge ${h.status === 'GRANTED' ? 'success' : h.status === 'WITHDRAWN' ? 'denied' : 'neutral'}`}
                      >
                        {h.status}
                      </span>
                    </td>
                    <td className="muted">{h.source}</td>
                  </tr>
                ))}
                {m.consentHistory.length === 0 && (
                  <tr>
                    <td colSpan={4} className="muted">
                      No consent events.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      ))}
    </div>
  );
}
