'use client';

/**
 * What DPDP holds for ONE person (a subject key): purpose statuses, receipts and
 * vault files, withdrawal/erasure tasks, rights requests and consent history —
 * metadata only, from POST /consent/lookup. Shared by the Customer Directory's
 * search results and its customer detail page.
 */

export interface CustomerPurpose {
  purposeId: string;
  purposeName: string | null;
  purposeKey: string | null;
  legalBasis: 'CONSENT' | 'STATUTORY_OR_SERVICE';
  status: 'active' | 'withdrawn' | 'expired' | 'not_given' | 'held';
  holdReason: string | null;
  retainUntil: string | null;
  lastChangedAt: string | null;
}
export interface CustomerMatch {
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
  purposes: CustomerPurpose[];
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

const STATUS_BADGE: Record<CustomerPurpose['status'], { className: string; label: string }> = {
  active: { className: 'badge success', label: 'Active' },
  withdrawn: { className: 'badge denied', label: 'Withdrawn' },
  expired: { className: 'badge neutral', label: 'Expired' },
  not_given: { className: 'badge neutral', label: 'Not given' },
  held: { className: 'badge warning', label: 'Held (by law)' },
};

const TASK_BADGE: Record<CustomerMatch['vaultTasks'][number]['status'], string> = {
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

export function CustomerMatchPanel({
  m,
  busy = false,
  onErase,
  heading,
}: {
  m: CustomerMatch;
  busy?: boolean;
  onErase?: (subjectKey: string) => void;
  heading?: string;
}) {
  return (
    <div className="panel" style={{ marginTop: 16 }} data-testid="lookup-match">
      <div style={{ display: 'flex', gap: 12, alignItems: 'baseline', flexWrap: 'wrap' }}>
        <h2 style={{ margin: 0 }}>{heading ?? 'Person'}</h2>
        <span
          className="mono muted"
          style={{ fontSize: '0.75rem', wordBreak: 'break-all' }}
          title="Subject key (pseudonymous)"
        >
          {m.subjectKey}
        </span>
        {onErase && (
          <button
            type="button"
            disabled={busy || m.submissions.length === 0}
            onClick={() => onErase(m.subjectKey)}
            style={{ marginLeft: 'auto' }}
          >
            Erase vault records…
          </button>
        )}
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
              <tr key={p.purposeId} data-testid={`lookup-purpose-${p.purposeKey ?? p.purposeId}`}>
                <td>
                  {p.purposeName ?? p.purposeId}
                  {p.purposeKey && (
                    <div className="mono muted" style={{ fontSize: '0.75rem' }}>
                      {p.purposeKey}__…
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
                  {p.status === 'held' ? `${p.retainUntil ?? '—'} · ${p.holdReason ?? ''}` : '—'}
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
      <p className="muted" style={{ fontSize: '0.8rem', marginTop: -6 }}>
        Rights requests are listed when they were matched to this person. Grievances are not
        recorded against a person&apos;s subject key, so they cannot be listed here reliably — see
        the Grievance Register.
      </p>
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
  );
}
