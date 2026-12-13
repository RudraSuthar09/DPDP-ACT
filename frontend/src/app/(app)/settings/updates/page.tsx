'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { apiFetch } from '../../../../lib/api';
import { useAuth } from '../../../../lib/auth';
import { useCapabilities } from '../../../../lib/capabilities';
import { classifyGatewayConnection } from '../../../../lib/gateway-connection';
import {
  busyText,
  isInsideDesktopApp,
  updateCheckErrorText,
  useDesktopUpdates,
  type ComponentName,
  type ComponentUpdate,
  type UpdateResult,
} from '../../../../lib/desktop-updates';

/**
 * Settings → Software updates. Cloud parts of DPDP update themselves; this
 * page is about the software installed on the customer's own computer: the
 * DPDP Platform app and the DPDP Gateway. The version facts and the install
 * action come from the installed app (window.dpdpUpdates), which verifies
 * the signed release itself — this page never downloads or runs anything.
 */

const MANAGE_ROLES = new Set(['owner', 'dpo', 'compliance_officer']);

/** Where the full installers are published (the one-time upgrade for apps
 *  that predate built-in updates). */
const DOWNLOADS_URL =
  process.env.NEXT_PUBLIC_CLIENT_DOWNLOADS_URL ??
  'https://dpdp-client-releases-160895053784.s3.ap-southeast-2.amazonaws.com/client-releases/installers/';

const CONNECTION_TEXT: Record<string, string> = {
  connected: 'Connected',
  connecting: 'Connecting…',
  degraded: 'Connection problems',
  auth_failed: 'Not paired',
  stopped: 'Stopped',
  disabled: 'Not paired',
};

interface ActiveDevice {
  agentVersion: string;
  displayName: string;
  status: string;
  endpoint: string | null;
  lastHeartbeatAt: string | null;
}

function Label({ children }: { children: React.ReactNode }) {
  return (
    <div
      className="muted"
      style={{ fontSize: '0.72rem', textTransform: 'uppercase', letterSpacing: '0.04em' }}
    >
      {children}
    </div>
  );
}

function statusBadge(c: ComponentUpdate) {
  if (!c.installed) return <span className="badge neutral">Not installed</span>;
  if (!c.latest) return <span className="badge neutral">Unknown</span>;
  if (c.required) return <span className="badge error">Update required</span>;
  if (c.updateAvailable) return <span className="badge warning">Update available</span>;
  return <span className="badge success">Up to date</span>;
}

function ResultPanel({ result }: { result: UpdateResult }) {
  const ok = result.state === 'done';
  return (
    <div className={ok ? 'notice' : 'error'} style={{ marginTop: 12 }} data-testid="update-result">
      <strong>
        {ok
          ? 'Update installed.'
          : result.state === 'cancelled'
            ? 'Update not installed.'
            : result.state === 'rolled-back'
              ? 'Update failed — the previous version was restored.'
              : 'Update failed.'}
      </strong>{' '}
      {result.message}
      {(result.results ?? []).map((r) => (
        <div key={r.component} style={{ fontSize: '0.85rem', marginTop: 4 }}>
          {r.component === 'gateway' ? 'DPDP Gateway' : 'DPDP Platform'} {r.from ?? ''} →{' '}
          {r.to ?? ''}
          {': '}
          {r.outcome === 'updated'
            ? 'updated'
            : r.rolledBack
              ? 'not updated, previous version restored'
              : 'not updated'}
          {r.reconnected === true && ', reconnected to DPDP'}
          {r.reconnected === false && ', reconnecting to DPDP'}
          {r.rollbackError && ` (${r.rollbackError})`}
        </div>
      ))}
      {result.finishedAt && (
        <div className="muted" style={{ fontSize: '0.8rem', marginTop: 4 }}>
          {new Date(result.finishedAt).toLocaleString()}
        </div>
      )}
    </div>
  );
}

export default function SoftwareUpdatesPage() {
  const { user } = useAuth();
  const { capabilities } = useCapabilities();
  const { available, state, check, install } = useDesktopUpdates();
  const [checking, setChecking] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [device, setDevice] = useState<ActiveDevice | null | undefined>(undefined);

  const canSeeGateway =
    !!user && MANAGE_ROLES.has(user.role) && !!capabilities?.features?.enterpriseGateway;

  useEffect(() => {
    if (!canSeeGateway) return;
    apiFetch<{ device: ActiveDevice | null }>('/gateway/devices/active')
      .then((r) => setDevice(r.device))
      .catch(() => setDevice(null));
  }, [canSeeGateway]);

  // Ask the release server once when the page opens.
  useEffect(() => {
    if (!available) return;
    setChecking(true);
    void check().finally(() => setChecking(false));
  }, [available, check]);

  async function onCheck() {
    setChecking(true);
    setActionError(null);
    try {
      await check();
    } finally {
      setChecking(false);
    }
  }

  async function onInstall(components: 'all' | ComponentName[]) {
    setActionError(null);
    const r = await install(components);
    if (!r.ok) setActionError(r.error ?? 'The update could not be started.');
  }

  const busy = state?.busy ?? null;
  const pending = (state?.components ?? []).filter((c) => c.updateAvailable);
  const gatewayLatest = state?.components.find((c) => c.component === 'gateway')?.latest ?? null;

  return (
    <div>
      <p className="muted" style={{ marginBottom: 4 }}>
        <Link href="/settings">Settings</Link> / Software updates
      </p>
      <h1>Software updates</h1>
      <p className="muted">
        DPDP&apos;s online service updates itself. The software installed on your computer — the
        DPDP Platform app and the DPDP Gateway — is updated from here. Updates keep your sign-in,
        license, Gateway pairing, vault folder, records, backups and settings; nothing needs to be
        uninstalled or set up again.
      </p>

      {!available && (
        <div className="panel" style={{ marginTop: 16 }} data-testid="updates-unavailable">
          <h2 style={{ marginTop: 0 }}>This computer</h2>
          {isInsideDesktopApp() ? (
            <p className="muted" style={{ marginTop: 0 }}>
              This copy of the DPDP Platform app was installed before built-in updates existed.
              Install the latest <strong>DPDP-Setup.exe</strong> once, over the top of the existing
              installation — your sign-in, Gateway pairing, vault and settings are kept. After that,
              updates install from this page.{' '}
              <a href={DOWNLOADS_URL} target="_blank" rel="noreferrer">
                Download the latest installer
              </a>
            </p>
          ) : (
            <p className="muted" style={{ marginTop: 0 }}>
              Open this page in the DPDP Platform app on the computer you want to update. A
              Gateway-only computer can also update itself from{' '}
              <strong>DPDP Gateway Setup → Software updates</strong>.
            </p>
          )}
        </div>
      )}

      {available && state && (
        <div className="panel" style={{ marginTop: 16 }} data-testid="updates-this-computer">
          <h2 style={{ marginTop: 0 }}>This computer</h2>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Software</th>
                  <th>Installed</th>
                  <th>Latest</th>
                  <th>Status</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {state.components.map((c) => (
                  <tr key={c.component} data-testid={`update-row-${c.component}`}>
                    <td>{c.displayName}</td>
                    <td className="mono">
                      {c.installed ?? (c.component === 'desktop' ? (state.appVersion ?? '—') : '—')}
                    </td>
                    <td className="mono">{c.latest ?? '—'}</td>
                    <td>{statusBadge(c)}</td>
                    <td style={{ textAlign: 'right' }}>
                      {c.updateAvailable && (
                        <button
                          type="button"
                          disabled={!!busy || !state.canInstall}
                          onClick={() => void onInstall([c.component])}
                        >
                          Update
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {state.gateway && (
            <div style={{ display: 'flex', gap: 32, marginTop: 12 }}>
              <div>
                <Label>Gateway on this computer</Label>
                <div>
                  {!state.gateway.running
                    ? 'Service not running'
                    : (CONNECTION_TEXT[state.gateway.connection ?? ''] ??
                      (state.gateway.enrolled ? 'Paired' : 'Not paired'))}
                </div>
              </div>
              <div>
                <Label>Last checked</Label>
                <div>
                  {state.lastCheckedAt ? new Date(state.lastCheckedAt).toLocaleString() : 'Not yet'}
                </div>
              </div>
            </div>
          )}

          {pending.some((c) => c.notes) && (
            <div style={{ marginTop: 12 }}>
              <Label>Release notes</Label>
              {pending.map((c) => (
                <div key={c.component} style={{ marginTop: 6, whiteSpace: 'pre-line' }}>
                  <strong>
                    {c.displayName} {c.latest}
                  </strong>
                  <div className="muted" style={{ fontSize: '0.9rem' }}>
                    {c.notes}
                  </div>
                </div>
              ))}
            </div>
          )}

          {busy && (
            <div className="notice" style={{ marginTop: 12 }} data-testid="update-progress">
              {busyText(busy)}
              {busy.phase === 'downloading' && busy.total ? (
                <progress
                  value={busy.received ?? 0}
                  max={busy.total}
                  style={{ display: 'block', width: '100%', marginTop: 6 }}
                />
              ) : null}
            </div>
          )}
          {!busy && state.lastResult && <ResultPanel result={state.lastResult} />}
          {state.lastError && (
            <div className="error" style={{ marginTop: 12 }} data-testid="update-check-error">
              {updateCheckErrorText(state)}
              {state.releaseTrust === 'test' &&
                ' This is a test build: it accepts only test-signed releases, not production updates.'}
            </div>
          )}
          {!state.lastError && state.lastCheckOk && !state.updatesAvailable && !busy && (
            <div className="notice" style={{ marginTop: 12 }} data-testid="update-up-to-date">
              You are up to date.
            </div>
          )}
          {actionError && (
            <div className="error" style={{ marginTop: 12 }}>
              {actionError}
            </div>
          )}

          <div style={{ display: 'flex', gap: 8, marginTop: 16 }}>
            <button type="button" onClick={() => void onCheck()} disabled={checking || !!busy}>
              {checking ? 'Checking…' : 'Check for updates'}
            </button>
            <button
              type="button"
              className="primary"
              disabled={!!busy || pending.length === 0 || !state.canInstall}
              onClick={() => void onInstall('all')}
              data-testid="update-all"
            >
              {pending.length > 1 ? 'Update all' : 'Update now'}
            </button>
          </div>
          <p className="muted" style={{ fontSize: '0.8rem', marginBottom: 0 }}>
            Windows asks for permission before anything is installed. If DPDP Platform itself is
            updated, it closes and reopens by itself.
          </p>
        </div>
      )}

      {canSeeGateway && device && (
        <div className="panel" style={{ marginTop: 16 }} data-testid="updates-workspace-gateway">
          <h2 style={{ marginTop: 0 }}>Your workspace&apos;s Gateway</h2>
          <div style={{ display: 'flex', gap: 32, flexWrap: 'wrap' }}>
            <div>
              <Label>Name</Label>
              <div>{device.displayName}</div>
            </div>
            <div>
              <Label>Version</Label>
              <div className="mono">{device.agentVersion}</div>
            </div>
            <div>
              <Label>Connection</Label>
              <div>
                {classifyGatewayConnection(device, null) === 'connected' ? 'Connected' : 'Offline'}
              </div>
            </div>
          </div>
          {gatewayLatest && device.agentVersion !== gatewayLatest && (
            <p className="muted" style={{ fontSize: '0.9rem', marginBottom: 0 }}>
              Version {gatewayLatest} is available. Update it from this page on the Gateway&apos;s
              computer, or from DPDP Gateway Setup → Software updates there.
            </p>
          )}
        </div>
      )}
    </div>
  );
}
