'use client';

import Link from 'next/link';
import { useEffect, useSyncExternalStore } from 'react';
import { useAuth } from '../lib/auth';
import {
  checkGateway,
  getGatewaySnapshot,
  setGatewayScope,
  subscribeGateway,
  type GatewaySnapshot,
  type GatewayStatus,
} from '../lib/gateway-state';

const HEALTH_INTERVAL_MS = 60_000;

/** The shared Gateway connection state (see lib/gateway-state.ts). */
export function useGatewayStatus(): GatewaySnapshot {
  return useSyncExternalStore(subscribeGateway, getGatewaySnapshot, getGatewaySnapshot);
}

/**
 * Mounted once in the authenticated shell: starts the Gateway check when the
 * platform opens, repeats it every minute and when the tab becomes visible
 * again, and clears it on sign-out or when the user/organisation changes.
 * Module pages never start their own connection check.
 */
export function GatewayConnectionProvider({ children }: { children: React.ReactNode }) {
  const { user } = useAuth();
  const scope = user ? `${user.tenantId}:${user.userId}` : null;

  useEffect(() => {
    setGatewayScope(scope);
    if (!scope) return;
    void checkGateway();
    const timer = setInterval(() => void checkGateway(true), HEALTH_INTERVAL_MS);
    const onVisible = () => {
      if (document.visibilityState === 'visible') void checkGateway(true);
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [scope]);

  // Signing out clears it (the shell unmounts).
  useEffect(() => () => setGatewayScope(null), []);

  return <>{children}</>;
}

const LABEL: Record<GatewayStatus, { text: string; tone: 'ok' | 'warn' | 'bad' | 'idle' }> = {
  idle: { text: 'Gateway', tone: 'idle' },
  checking: { text: 'Checking Gateway…', tone: 'idle' },
  connected: { text: 'Gateway connected', tone: 'ok' },
  unreachable: { text: 'Gateway not reachable here', tone: 'warn' },
  offline: { text: 'Gateway offline', tone: 'bad' },
  outdated: { text: 'Gateway update needed', tone: 'warn' },
  not_configured: { text: 'No Gateway', tone: 'bad' },
  no_access: { text: 'Gateway', tone: 'idle' },
};

const DETAIL: Partial<Record<GatewayStatus, string>> = {
  connected: 'Your local vault is available through the DPDP Gateway.',
  unreachable:
    'The Gateway is online, but this browser cannot open it. Use DPDP on the computer or network where the Gateway is installed.',
  offline: 'DPDP has not heard from your Gateway recently. Check that the Gateway is running.',
  outdated: 'The installed Gateway is too old for the registers. Update the DPDP Gateway.',
  not_configured: 'No DPDP Gateway is connected to this organisation.',
};

/** One compact, always-visible Gateway indicator for the app header. */
export function GatewayStatusIndicator() {
  const g = useGatewayStatus();
  if (g.status === 'idle' || g.status === 'no_access') return null;
  const { text, tone } = LABEL[g.status];
  const title = [
    DETAIL[g.status],
    g.agentVersion ? `Version ${g.agentVersion}.` : null,
    g.checkedAt ? `Checked ${new Date(g.checkedAt).toLocaleTimeString()}.` : null,
  ]
    .filter(Boolean)
    .join(' ');
  return (
    <Link
      href="/data-sources"
      className={`gateway-pill ${tone}`}
      title={title}
      data-testid="gateway-indicator"
      data-state={g.status}
    >
      <span className="gateway-dot" aria-hidden />
      {text}
    </Link>
  );
}

/**
 * A module-level warning, shown only when the Gateway is genuinely not usable
 * for the registers. Nothing at all when it is connected or still checking.
 */
export function GatewayWarning() {
  const g = useGatewayStatus();
  const detail = DETAIL[g.status];
  if (!detail || g.status === 'connected') return null;
  return (
    <div
      className="register-alert"
      role="status"
      data-testid="gateway-warning"
      data-state={g.status}
    >
      <div>
        <strong>{LABEL[g.status].text}.</strong> {detail} Adding, importing and viewing records need
        the Gateway; everything else in DPDP keeps working.
      </div>
      <button type="button" onClick={() => void checkGateway(true)} data-testid="gateway-retry">
        Retry
      </button>
    </div>
  );
}
