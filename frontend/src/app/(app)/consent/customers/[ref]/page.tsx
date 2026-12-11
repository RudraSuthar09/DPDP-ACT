'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import type { VaultRecordView } from '@dpdp/shared';
import { apiFetch, ApiError } from '../../../../../lib/api';
import { useAuth } from '../../../../../lib/auth';
import { useDialog } from '../../../../../components/Dialog';
import { useToast } from '../../../../../components/Toast';
import { PageHeader } from '../../../../../components/PageHeader';
import {
  CustomerMatchPanel,
  type CustomerMatch,
} from '../../../../../components/CustomerMatchPanel';
import { VaultRecordBody } from '../../../../../components/VaultRecordBody';
import { formatDate, readVaultRecord, VaultReadError } from '../../../../../lib/registers';

const DIRECTORY_ROLES = new Set(['owner', 'dpo', 'compliance_officer']);

type VaultResult = { record: VaultRecordView } | { error: string };

/**
 * One customer, opened from the Customer Directory by one of their consent
 * references. DPDP resolves the reference to the person's subject key and
 * returns what it holds (POST /consent/lookup — purposes, receipts, files,
 * tasks, rights requests, consent history). Then, for each of that person's
 * submissions, the Gateway is asked — one single-use, role-checked request per
 * record — for exactly what was submitted: every question as it was labelled
 * on the form at the time, every answer and document. Those values are shown
 * in this browser only and never stored in DPDP.
 */
export default function CustomerDetailPage() {
  const { ref } = useParams<{ ref: string }>();
  const consentRefId = decodeURIComponent(ref);
  const { user } = useAuth();
  const canUse = !!user && DIRECTORY_ROLES.has(user.role);
  const { promptText } = useDialog();
  const { showToast } = useToast();

  const [match, setMatch] = useState<CustomerMatch | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [vault, setVault] = useState<Map<string, VaultResult>>(new Map());
  const [vaultLoading, setVaultLoading] = useState(false);

  const load = useCallback(async () => {
    setError(null);
    try {
      const res = await apiFetch<{ matches: CustomerMatch[] }>('/consent/lookup', {
        method: 'POST',
        body: { by: 'consent_ref', value: consentRefId },
      });
      // A consent reference belongs to exactly one submission, so one person.
      const found = res.matches.find((m) =>
        m.submissions.some((s) => s.consentRefId === consentRefId),
      );
      if (!found) setError('No customer was found for this consent reference.');
      setMatch(found ?? null);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not load this customer.');
    }
  }, [consentRefId]);

  const refs = (match?.submissions ?? [])
    .map((s) => s.consentRefId)
    .filter((r): r is string => !!r);
  const refsKey = refs.join(',');

  const loadVault = useCallback(async () => {
    if (!refsKey) return;
    setVaultLoading(true);
    const next = new Map<string, VaultResult>();
    // Sequential: one single-use nonce per record; stop early if the Gateway
    // itself is not reachable (every other record would fail the same way).
    for (const r of refsKey.split(',')) {
      try {
        const record = await readVaultRecord(r);
        if (record.consentRefId !== r)
          throw new VaultReadError('FAILED', 'The Gateway returned a different record.');
        next.set(r, { record });
      } catch (err) {
        const message = err instanceof VaultReadError ? err.message : 'Could not read the vault.';
        next.set(r, { error: message });
        if (
          err instanceof VaultReadError &&
          ['NO_GATEWAY', 'NOT_CONNECTED', 'UNREACHABLE', 'NOT_ALLOWED'].includes(err.code)
        ) {
          for (const rest of refsKey.split(','))
            if (!next.has(rest)) next.set(rest, { error: message });
          break;
        }
      }
      setVault(new Map(next));
    }
    setVault(next);
    setVaultLoading(false);
  }, [refsKey]);

  useEffect(() => {
    if (canUse) void load();
  }, [canUse, load]);

  useEffect(() => {
    if (canUse) void loadVault();
  }, [canUse, loadVault]);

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
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not queue the erasure.');
    } finally {
      setBusy(false);
    }
  }

  const back = (
    <p>
      <Link href="/consent/customers">← All customers</Link>
    </p>
  );
  if (!canUse)
    return (
      <div>
        {back}
        <p className="muted">
          Customer details are available to the owner, DPO and compliance officer.
        </p>
      </div>
    );
  if (error && !match)
    return (
      <div>
        {back}
        <div className="error">{error}</div>
      </div>
    );
  if (!match) return <p className="muted">Loading…</p>;

  const records = [...vault.values()].flatMap((v) => ('record' in v ? [v.record] : []));
  const distinct = (xs: Array<string | null>) => [...new Set(xs.filter((x): x is string => !!x))];
  const namesSeen = distinct(records.map((r) => r.customerName));
  const contactsSeen = distinct(records.map((r) => r.contact));
  const errors = distinct([...vault.values()].map((v) => ('error' in v ? v.error : null)));

  return (
    <div>
      {back}
      <PageHeader
        title={namesSeen.length === 1 ? namesSeen[0]! : 'Customer'}
        subtitle={
          <>
            {match.submissions.length} submission{match.submissions.length === 1 ? '' : 's'} ·
            subject key{' '}
            <span className="mono" style={{ fontSize: '0.75rem' }}>
              {match.subjectKey.slice(0, 16)}…
            </span>
          </>
        }
      />
      {error && <div className="error">{error}</div>}

      <div className="panel" data-testid="customer-contact">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}>
          <div>
            <h2 style={{ margin: 0 }}>Name and contact</h2>
            <p className="muted" style={{ fontSize: '0.85rem', margin: '4px 0 0' }}>
              Read live from your local vault through the DPDP Gateway. Not stored in DPDP.
            </p>
          </div>
          <button type="button" onClick={() => void loadVault()} disabled={vaultLoading}>
            {vaultLoading ? 'Reading…' : 'Reload from vault'}
          </button>
        </div>
        {vaultLoading && records.length === 0 && <p className="muted">Reading from the vault…</p>}
        {errors.length > 0 && (
          <div className="notice" data-testid="customer-vault-error" style={{ marginTop: 8 }}>
            {errors.join(' ')} What DPDP holds about this person is still shown below.
          </div>
        )}
        {records.length > 0 && (
          <div className="table-wrap" style={{ marginTop: 8 }}>
            <table>
              <tbody>
                <tr>
                  <td style={{ width: '32%' }}>Name{namesSeen.length > 1 ? 's given' : ''}</td>
                  <td>{namesSeen.join(' · ') || '—'}</td>
                </tr>
                <tr>
                  <td>Mobile / email</td>
                  <td>{contactsSeen.join(' · ') || '—'}</td>
                </tr>
              </tbody>
            </table>
          </div>
        )}
      </div>

      <h2 style={{ marginTop: 24 }}>Submissions</h2>
      <p className="muted" style={{ fontSize: '0.85rem' }}>
        Each submission shows the questions exactly as they were worded on the form at the time,
        with the answers and documents. Open the consent record for the proof-of-consent PDF and
        register fields.
      </p>
      {match.submissions.map((s) => {
        const v = s.consentRefId ? vault.get(s.consentRefId) : undefined;
        return (
          <details
            key={s.id}
            className="panel"
            style={{ marginTop: 12 }}
            open={s.consentRefId === consentRefId}
            data-testid={`customer-submission-${s.consentRefId ?? s.id}`}
          >
            <summary style={{ cursor: 'pointer' }}>
              <strong>{s.formName}</strong> · <span className="mono">{s.consentRefId ?? '—'}</span>{' '}
              · <span className="muted">{formatDate(s.submittedAt)}</span>
            </summary>
            {s.consentRefId && (
              <p style={{ fontSize: '0.85rem' }}>
                <Link href={`/consent/register/${encodeURIComponent(s.consentRefId)}`}>
                  Open consent record (proof of consent, register fields) →
                </Link>
              </p>
            )}
            {!v && vaultLoading && <p className="muted">Reading from the vault…</p>}
            {v && 'error' in v && (
              <p className="muted">Submitted details not available: {v.error}</p>
            )}
            {v && 'record' in v && <VaultRecordBody vault={v.record} />}
          </details>
        );
      })}

      <CustomerMatchPanel
        m={match}
        busy={busy}
        heading="Consent, retention and requests"
        onErase={(k) => void requestErasure(k)}
      />
    </div>
  );
}
