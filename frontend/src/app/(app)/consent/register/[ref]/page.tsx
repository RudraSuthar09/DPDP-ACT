'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import type { ConsentRegisterItem, VaultRecordView } from '@dpdp/shared';
import { apiFetch, ApiError, downloadFile } from '../../../../../lib/api';
import { useAuth } from '../../../../../lib/auth';
import { PageHeader } from '../../../../../components/PageHeader';
import { RegisterFieldsPanel } from '../../../../../components/RegisterFieldsPanel';
import { CHANNEL, formatBytes, VaultRecordBody } from '../../../../../components/VaultRecordBody';
import { formatDate, readVaultRecord, VaultReadError } from '../../../../../lib/registers';

const VAULT_VIEWERS = new Set(['owner', 'dpo', 'compliance_officer']);
const PROOF_ROLES = new Set(['owner', 'dpo', 'compliance_officer', 'auditor']);

/**
 * One consent record. Two halves, kept visibly separate:
 *   1. What the customer submitted — every field and file, read live from the
 *      business's own vault through the Gateway (never stored in DPDP).
 *   2. The compliance record DPDP keeps — purposes, consent decisions, notice
 *      versions, withdrawal/erasure, proof of consent, and register fields.
 * Both are loaded for THIS consent ID only; the Gateway answers a single-use
 * request scoped to this one record.
 */
export default function ConsentRecordPage() {
  const { ref } = useParams<{ ref: string }>();
  const consentRefId = decodeURIComponent(ref);
  const { user } = useAuth();
  const canViewVault = !!user && VAULT_VIEWERS.has(user.role);
  const canProof = !!user && PROOF_ROLES.has(user.role);

  const [item, setItem] = useState<ConsentRegisterItem | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [vault, setVault] = useState<VaultRecordView | null>(null);
  const [vaultError, setVaultError] = useState<string | null>(null);
  const [vaultLoading, setVaultLoading] = useState(false);

  const loadItem = useCallback(async () => {
    setError(null);
    try {
      setItem(
        (
          await apiFetch<{ item: ConsentRegisterItem }>(
            `/consent/register/${encodeURIComponent(consentRefId)}`,
          )
        ).item,
      );
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not load this consent record.');
    }
  }, [consentRefId]);

  const loadVault = useCallback(async () => {
    setVaultLoading(true);
    setVaultError(null);
    try {
      const record = await readVaultRecord(consentRefId);
      // Belt and braces: show nothing that is not this exact record.
      if (record.consentRefId !== consentRefId)
        throw new VaultReadError('FAILED', 'The Gateway returned a different record.');
      setVault(record);
    } catch (err) {
      setVault(null);
      setVaultError(err instanceof VaultReadError ? err.message : 'Could not read the vault.');
    } finally {
      setVaultLoading(false);
    }
  }, [consentRefId]);

  useEffect(() => {
    void loadItem();
  }, [loadItem]);

  useEffect(() => {
    if (item && canViewVault) void loadVault();
  }, [item, canViewVault, loadVault]);

  async function onProof(purposeId: string) {
    if (!item) return;
    try {
      await downloadFile(
        `/consent/subjects/${encodeURIComponent(item.subjectRef)}/purposes/${purposeId}/proof-of-consent`,
        `proof-of-consent-${item.consentRefId}.pdf`,
        { method: 'POST' },
      );
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not generate the proof of consent.');
    }
  }

  if (error && !item) {
    return (
      <div>
        <p>
          <Link href="/consent/register?view=receipts">← Consent receipts</Link>
        </p>
        <div className="error">{error}</div>
      </div>
    );
  }
  if (!item) return <p className="muted">Loading…</p>;

  return (
    <div>
      <p>
        <Link href="/consent/register?view=receipts">← Consent receipts</Link>
      </p>
      <PageHeader
        title={
          vault?.customerName ? `${vault.customerName} — ${item.consentRefId}` : item.consentRefId
        }
        subtitle={
          <>
            {item.formName} · submitted {formatDate(item.submittedAt)} · Data Principal ID{' '}
            <span className="mono">{item.dataPrincipalId}</span> ·{' '}
            <span className="badge neutral">{item.status}</span>
          </>
        }
      />
      {error && <div className="error">{error}</div>}

      {/* 1. What the customer submitted (live from the vault) */}
      <div className="panel" data-testid="vault-submission">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}>
          <div>
            <h2 style={{ margin: 0 }}>What the customer submitted</h2>
            <p className="muted" style={{ fontSize: '0.85rem', margin: '4px 0 0' }}>
              Read live from your local vault through the DPDP Gateway. Not stored in DPDP.
            </p>
          </div>
          {canViewVault && (
            <button type="button" onClick={() => void loadVault()} disabled={vaultLoading}>
              {vaultLoading ? 'Reading…' : 'Reload from vault'}
            </button>
          )}
        </div>

        {!canViewVault && (
          <p className="muted">
            Only owners, DPOs and compliance officers can open customer details.
          </p>
        )}
        {vaultLoading && !vault && <p className="muted">Reading from the vault…</p>}
        {vaultError && (
          <div className="notice" data-testid="vault-error" style={{ marginTop: 8 }}>
            {vaultError}
          </div>
        )}

        {vault && <VaultRecordBody vault={vault} />}
      </div>

      {/* 2. The compliance record DPDP keeps */}
      <div className="panel" style={{ marginTop: 16 }} data-testid="consent-record-platform">
        <h2 style={{ margin: 0 }}>Consent decisions</h2>
        <div className="table-wrap" style={{ marginTop: 12 }}>
          <table>
            <thead>
              <tr>
                <th>Purpose</th>
                <th>Basis</th>
                <th>Consent given</th>
                <th>Notice</th>
                <th>Status</th>
                <th>Withdrawn</th>
                <th>Deleted</th>
                <th>Personal data collected</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {item.purposes.map((p) => (
                <tr key={p.purposeId}>
                  <td>{p.label}</td>
                  <td>
                    {p.legalBasis === 'CONSENT' ? 'Consent' : 'Required for service / by law'}
                  </td>
                  <td>{p.legalBasis === 'CONSENT' ? (p.granted ? 'Yes' : 'No') : 'n/a'}</td>
                  <td>{p.noticeVersion ? `v${p.noticeVersion}` : '—'}</td>
                  <td>{p.status}</td>
                  <td>
                    {p.withdrawnAt
                      ? `${formatDate(p.withdrawnAt)}${p.withdrawalMethod ? ` (${p.withdrawalMethod})` : ''}`
                      : '—'}
                  </td>
                  <td>{p.deletedAt ? formatDate(p.deletedAt) : '—'}</td>
                  <td style={{ fontSize: '0.85rem' }}>{p.fieldLabels.join(', ') || '—'}</td>
                  <td>
                    {canProof && p.legalBasis === 'CONSENT' && p.granted && (
                      <button type="button" onClick={() => void onProof(p.purposeId)}>
                        Proof of consent (PDF)
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="muted" style={{ fontSize: '0.85rem' }}>
          Method: {CHANNEL[item.captureChannel ?? ''] ?? item.captureChannel ?? '—'} · Language:{' '}
          {(item.language ?? '—').toUpperCase()} · Receipt in vault:{' '}
          <span className="mono">
            01_Registers\Consent\Customers\…__{item.consentRefId}\Consent_Receipt.pdf
          </span>
        </p>
        {item.files.length > 0 && (
          <>
            <h3>Uploaded documents</h3>
            <ul>
              {item.files.map((f, i) => (
                <li key={i}>
                  {f.fieldLabel}: {f.filename} ({formatBytes(f.byteSize)}) — kept in the local vault
                </li>
              ))}
            </ul>
          </>
        )}
      </div>

      <RegisterFieldsPanel
        register="consent"
        recordId={item.consentRefId}
        vaultValues={
          vault?.customerName ? { 'Data Principal Name': vault.customerName } : undefined
        }
      />
    </div>
  );
}
