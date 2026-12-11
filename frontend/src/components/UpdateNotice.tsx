'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useState } from 'react';
import { busyText, useDesktopUpdates } from '../lib/desktop-updates';

/**
 * A one-line notice in the app shell when the installed DPDP software on
 * this computer has an update (only inside the installed DPDP Platform app;
 * nothing is shown in a plain browser). "Update now" asks the app to install
 * everything that is out of date; Windows then asks for permission.
 */
export function UpdateNotice() {
  const pathname = usePathname();
  const { available, state, install } = useDesktopUpdates();
  const [dismissed, setDismissed] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!available || !state || pathname === '/settings/updates') return null;
  if (state.busy) {
    return (
      <div className="notice" style={{ margin: '0 24px', marginTop: 12, borderRadius: 6 }}>
        {busyText(state.busy)}
      </div>
    );
  }
  if (!state.updatesAvailable || (dismissed && !state.updateRequired)) return null;
  const names = state.components
    .filter((c) => c.updateAvailable)
    .map((c) => `${c.displayName} ${c.latest}`)
    .join(' and ');
  return (
    <div
      className="notice"
      style={{ margin: '0 24px', marginTop: 12, borderRadius: 6 }}
      data-testid="update-notice"
    >
      {state.updateRequired
        ? 'A required software update is available: '
        : 'Software update available: '}
      {names}.{' '}
      {state.canInstall && (
        <button
          type="button"
          className="link-button"
          onClick={async () => {
            const r = await install('all');
            if (!r.ok) setError(r.error ?? 'The update could not be started.');
          }}
        >
          Update now
        </button>
      )}{' '}
      <Link href="/settings/updates">Details</Link>
      {!state.updateRequired && (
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
