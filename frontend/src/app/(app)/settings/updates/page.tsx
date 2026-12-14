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
  type ComponentUpdate,
  type UpdateResult,
} from '../../../../lib/desktop-updates';

/**
 * Settings → Software updates. DPDP's online service (everything this page
 * itself shows) updates automatically with every deployment; no reinstall is
 * needed for that. This page is about the two programs installed on the
 * customer's own computer:
 *   - the DPDP Platform app: rarely changes; when it does, the installed app
 *     downloads the installer, verifies it against the signed release and
 *     opens the normal Setup wizard (window.dpdpUpdates);
 *   - the DPDP Gateway: updated from DPDP Gateway Setup → Software updates.
 * This page itself never downloads or runs anything.
 */

const MANAGE_ROLES = new Set(['owner', 'dpo', 'compliance_officer']);

/** The latest full DPDP installer (Platform app + Gateway), published by the
 *  client release workflow. Offered only to Platform apps too old to download
 *  their own verified installer. */
const PLATFORM_INSTALLER_URL =
  process.env.NEXT_PUBLIC_CLIENT_DOWNLOADS_URL ??
  'https://dpdp-client-releases-160895053784.s3.ap-southeast-2.amazonaws.com/client-releases/installers/DPDP-Setup.exe';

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
  const ok =
    result.state === 'downloaded' ||
    result.state === 'installer-started' ||
    result.state === 'done';
  return (
    <div className={ok ? 'notice' : 'error'} style={{ marginTop: 12 }} data-testid="update-result">
      {result.message}
    </div>
  );
}

export default function SoftwareUpdatesPage() {
  const { user } = useAuth();
  const { capabilities } = useCapabilities();
  const { available, canDownload, state, check, run } = useDesktopUpdates();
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

  async function onAction(action: 'download' | 'installLatest' | 'showDownloaded') {
    setActionError(null);
    const r = await run(action);
    if (!r.ok && action === 'showDownloaded')
      setActionError(r.error ?? 'Nothing has been downloaded yet.');
  }

  const busy = state?.busy ?? null;
  const desktop = state?.components.find((c) => c.component === 'desktop') ?? null;
  const gatewayHere = state?.components.find((c) => c.component === 'gateway') ?? null;
  const gatewayLatest = gatewayHere?.latest ?? null;
  const desktopInstalled = desktop?.installed ?? state?.appVersion ?? null;

  return (
    <div>
      <p className="muted" style={{ marginBottom: 4 }}>
        <Link href="/settings">Settings</Link> / Software updates
      </p>
      <h1>Software updates</h1>
      <p className="muted">
        DPDP&apos;s online service updates itself — new features and fixes reach you automatically,
        without reinstalling anything. Only the programs installed on your computer, the DPDP
        Platform app and the DPDP Gateway, are updated separately, with their normal installers,
        over the existing installation: sign-in, Gateway pairing, vault folder, records, backups and
        settings are kept.
      </p>

      {!available && (
        <div className="panel" style={{ marginTop: 16 }} data-testid="updates-unavailable">
          <h2 style={{ marginTop: 0 }}>This computer</h2>
          {isInsideDesktopApp() ? (
            <p className="muted" style={{ marginTop: 0 }}>
              This copy of the DPDP Platform app was installed before built-in updates existed. It
              keeps working and receives DPDP&apos;s online updates automatically. To get the latest
              app, run the latest <strong>DPDP-Setup.exe</strong> over the existing installation.{' '}
              <a href={PLATFORM_INSTALLER_URL} rel="noreferrer">
                Download DPDP-Setup.exe
              </a>
            </p>
          ) : (
            <p className="muted" style={{ marginTop: 0 }}>
              Open this page in the DPDP Platform app to see its version. The DPDP Gateway is
              updated from <strong>DPDP Gateway Setup → Software updates</strong> on its computer.
            </p>
          )}
        </div>
      )}

      {available && state && (
        <div className="panel" style={{ marginTop: 16 }} data-testid="updates-this-computer">
          <h2 style={{ marginTop: 0 }}>DPDP Platform app on this computer</h2>
          <div style={{ display: 'flex', gap: 32, flexWrap: 'wrap' }}>
            <div>
              <Label>Installed version</Label>
              <div className="mono" data-testid="update-desktop-installed">
                {desktopInstalled ?? '—'}
              </div>
            </div>
            <div>
              <Label>Latest version</Label>
              <div className="mono">{desktop?.latest ?? '—'}</div>
            </div>
            <div>
              <Label>Status</Label>
              <div>{desktop ? statusBadge(desktop) : '—'}</div>
            </div>
            <div>
              <Label>Last checked</Label>
              <div>
                {state.lastCheckedAt ? new Date(state.lastCheckedAt).toLocaleString() : 'Not yet'}
              </div>
            </div>
          </div>

          {desktop?.updateAvailable && desktop.notes && (
            <div style={{ marginTop: 12, whiteSpace: 'pre-line' }}>
              <Label>What is new in {desktop.latest}</Label>
              <div className="muted" style={{ fontSize: '0.9rem' }}>
                {desktop.notes}
              </div>
            </div>
          )}

          {busy && canDownload && (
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
          {!busy && canDownload && state.lastResult && <ResultPanel result={state.lastResult} />}
          {state.lastError && (
            <div className="error" style={{ marginTop: 12 }} data-testid="update-check-error">
              {updateCheckErrorText(state)}
              {state.releaseTrust === 'test' &&
                ' This is a test build: it accepts only test-signed releases, not production updates.'}
            </div>
          )}
          {!state.lastError &&
            state.lastCheckOk &&
            desktop &&
            !desktop.updateAvailable &&
            !busy && (
              <div className="notice" style={{ marginTop: 12 }} data-testid="update-up-to-date">
                You have the latest DPDP Platform app.
              </div>
            )}
          {actionError && (
            <div className="error" style={{ marginTop: 12 }}>
              {actionError}
            </div>
          )}

          <div style={{ display: 'flex', gap: 8, marginTop: 16, flexWrap: 'wrap' }}>
            <button type="button" onClick={() => void onCheck()} disabled={checking || !!busy}>
              {checking ? 'Checking…' : 'Check for updates'}
            </button>
            {canDownload && (
              <>
                <button
                  type="button"
                  disabled={!!busy || !desktop?.latest}
                  onClick={() => void onAction('download')}
                  data-testid="update-download"
                >
                  Download installer
                </button>
                {state.lastDownload?.component === 'desktop' && (
                  <button type="button" onClick={() => void onAction('showDownloaded')}>
                    Open downloaded folder
                  </button>
                )}
                <button
                  type="button"
                  className="primary"
                  disabled={!!busy || !desktop?.updateAvailable || !state.canInstall}
                  onClick={() => void onAction('installLatest')}
                  data-testid="update-install-latest"
                >
                  Install latest version
                </button>
              </>
            )}
          </div>
          {canDownload ? (
            <p className="muted" style={{ fontSize: '0.8rem', marginBottom: 0 }}>
              Install latest version downloads the installer, checks it against DPDP&apos;s signed
              release information and opens it. Windows asks for permission and DPDP Platform
              closes; the installer upgrades it in place and reopens it. Do not uninstall first. If
              the installer does not start, use Download installer and run the file from your
              Downloads folder.
            </p>
          ) : (
            desktop?.updateAvailable && (
              <p className="muted" style={{ fontSize: '0.85rem', marginBottom: 0 }}>
                This version of the DPDP Platform app cannot install app updates itself. It keeps
                working and receives DPDP&apos;s online updates automatically. To get DPDP Platform{' '}
                {desktop.latest}, run the latest installer over the existing installation (do not
                uninstall first):{' '}
                <a href={PLATFORM_INSTALLER_URL} rel="noreferrer">
                  Download DPDP-Setup.exe
                </a>
              </p>
            )
          )}

          {state.gateway && (
            <div style={{ marginTop: 20 }} data-testid="updates-gateway-here">
              <h2>DPDP Gateway on this computer</h2>
              <div style={{ display: 'flex', gap: 32, flexWrap: 'wrap' }}>
                <div>
                  <Label>Installed version</Label>
                  <div className="mono">{gatewayHere?.installed ?? '—'}</div>
                </div>
                <div>
                  <Label>Latest version</Label>
                  <div className="mono">{gatewayLatest ?? '—'}</div>
                </div>
                <div>
                  <Label>Connection</Label>
                  <div>
                    {!state.gateway.running
                      ? 'Service not running'
                      : (CONNECTION_TEXT[state.gateway.connection ?? ''] ??
                        (state.gateway.enrolled ? 'Paired' : 'Not paired'))}
                  </div>
                </div>
              </div>
              <p className="muted" style={{ fontSize: '0.85rem', marginBottom: 0 }}>
                {gatewayHere?.updateAvailable ? `DPDP Gateway ${gatewayLatest} is available. ` : ''}
                Gateway updates are installed from{' '}
                <strong>DPDP Gateway Setup → Software updates</strong>.
              </p>
            </div>
          )}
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
              Version {gatewayLatest} is available. Install it from DPDP Gateway Setup → Software
              updates on the Gateway&apos;s computer.
            </p>
          )}
        </div>
      )}
    </div>
  );
}
