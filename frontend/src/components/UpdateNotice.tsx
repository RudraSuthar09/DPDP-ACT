'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useState } from 'react';
import { busyText, useDesktopUpdates } from '../lib/desktop-updates';

/**
 * A one-line notice in the app shell when a newer DPDP Platform app is
 * available (only inside the installed DPDP Platform app; nothing is shown in
 * a plain browser). Gateway updates are announced and installed in DPDP
 * Gateway Setup. "Install latest version" downloads the verified installer
 * and opens its normal wizard; Windows then asks for permission.
 */
export function UpdateNotice() {
  const pathname = usePathname();
  const { available, canDownload, state, run } = useDesktopUpdates();
  const [dismissed, setDismissed] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!available || !state || pathname === '/settings/updates') return null;
  if (state.busy && canDownload) {
    return (
      <div className="notice" style={{ margin: '0 24px', marginTop: 12, borderRadius: 6 }}>
        {busyText(state.busy)}
      </div>
    );
  }
  const desktop = state.components.find((c) => c.component === 'desktop');
  if (!desktop?.updateAvailable || (dismissed && !desktop.required)) return null;
  return (
    <div
      className="notice"
      style={{ margin: '0 24px', marginTop: 12, borderRadius: 6 }}
      data-testid="update-notice"
    >
      {desktop.required
        ? 'A required update of the DPDP Platform app is available: '
        : 'A new DPDP Platform app is available: '}
      version {desktop.latest}.{' '}
      {canDownload && state.canInstall && (
        <button
          type="button"
          className="link-button"
          onClick={async () => {
            const r = await run('installLatest');
            if (!r.ok) setError(r.error ?? 'The installer could not be started.');
          }}
        >
          Install latest version
        </button>
      )}{' '}
      <Link href="/settings/updates">Details</Link>
      {!desktop.required && (
        <button
          type="button"
          className="link-button"
          style={{ marginLeft: 12 }}
          onClick={() => setDismissed(true)}
        >
          Later
        </button>
      )}
      {error && <div style={{ marginTop: 4 }}>{error}</div>}
    </div>
  );
}
