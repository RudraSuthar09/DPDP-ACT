'use client';

import type { VaultRecordView } from '@dpdp/shared';
import { fileHref, formatDate } from '../lib/registers';

export const CHANNEL: Record<string, string> = {
  WEB_LINK: 'Hosted web link',
  QR_DESK: 'QR code at desk',
  CA_ONBOARDING: 'CA onboarding',
  WEB_WIDGET: 'Website form',
  API: 'API',
  PORTAL: 'Self-service portal',
};

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/**
 * What ONE consent record's customer submitted, exactly as the Gateway read it
 * from the local vault: the customer block, then every purpose with the
 * questions as they were labelled on the form at the time (the workbook keeps
 * the historical field name) and their answers and files. Rendered only from
 * a live Gateway response — nothing here is fetched from or stored in DPDP.
 * Shared by the Consent Register record page and the Customer Directory.
 */
export function VaultRecordBody({ vault }: { vault: VaultRecordView }) {
  return (
    <>
      <h3>Customer</h3>
      <div className="table-wrap">
        <table data-testid="vault-customer">
          <tbody>
            <tr>
              <td style={{ width: '32%' }}>Name</td>
              <td>{vault.customerName ?? '—'}</td>
            </tr>
            <tr>
              <td>Mobile / email</td>
              <td>{vault.contact ?? '—'}</td>
            </tr>
            <tr>
              <td>Your reference</td>
              <td>{vault.localReference ?? '—'}</td>
            </tr>
            <tr>
              <td>Form</td>
              <td>{vault.form.name}</td>
            </tr>
            <tr>
              <td>Consent method</td>
              <td>{CHANNEL[vault.captureChannel] ?? vault.captureChannel}</td>
            </tr>
            <tr>
              <td>Language</td>
              <td>{vault.language.toUpperCase()}</td>
            </tr>
            <tr>
              <td>Submitted</td>
              <td>{formatDate(vault.submittedAt)}</td>
            </tr>
            <tr>
              <td>Saved in vault</td>
              <td>{formatDate(vault.writtenAt)}</td>
            </tr>
          </tbody>
        </table>
      </div>

      {vault.purposes.map((p) => (
        <div
          key={p.purposeId}
          style={{ marginTop: 16 }}
          data-testid={`vault-purpose-${p.purposeKey}`}
        >
          <h3 style={{ marginBottom: 4 }}>
            {p.label}{' '}
            <span className="badge neutral">
              {p.legalBasis === 'STATUTORY_OR_SERVICE'
                ? 'Required for service / by law'
                : 'Consent'}
            </span>{' '}
            <span className="badge info">
              {p.outcome === 'NOT_GRANTED' ? 'Not given — nothing kept' : (p.status ?? p.outcome)}
            </span>
          </h3>
          {p.statutoryHoldReason && (
            <p className="muted" style={{ fontSize: '0.85rem' }}>
              Kept by law: {p.statutoryHoldReason}
              {p.retentionUntil ? ` (until ${p.retentionUntil.slice(0, 10)})` : ''}
            </p>
          )}
          {p.values.length === 0 && p.files.length === 0 ? (
            <p className="muted">No values held for this purpose.</p>
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th style={{ width: '32%' }}>Field</th>
                    <th>Submitted value</th>
                  </tr>
                </thead>
                <tbody>
                  {p.values.map((v, i) => (
                    <tr key={`v${i}`}>
                      <td>{v.label}</td>
                      <td style={{ whiteSpace: 'pre-wrap' }}>
                        {v.value || <span className="muted">(empty)</span>}
                      </td>
                    </tr>
                  ))}
                  {p.files.map((f) => (
                    <tr key={f.fileId}>
                      <td>{f.fieldLabel}</td>
                      <td>
                        {f.contentBase64 ? (
                          <a
                            href={fileHref(f.contentType, f.contentBase64)}
                            download={f.originalFilename}
                            data-testid={`vault-file-${f.fileId}`}
                          >
                            {f.originalFilename}
                          </a>
                        ) : (
                          f.originalFilename
                        )}{' '}
                        <span className="muted" style={{ fontSize: '0.8rem' }}>
                          {formatBytes(f.bytes)} · SHA-256{' '}
                          <span className="mono">{f.sha256.slice(0, 12)}…</span>
                          {!f.contentBase64 &&
                            ' · too large to open here; find it in the vault folder'}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {p.history.length > 0 && (
            <p className="muted" style={{ fontSize: '0.8rem' }}>
              History:{' '}
              {p.history
                .map((h) => `${formatDate(h.at)} — ${h.status}${h.note ? ` (${h.note})` : ''}`)
                .join(' · ')}
            </p>
          )}
        </div>
      ))}
    </>
  );
}
