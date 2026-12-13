/**
 * The Gateway connection, shared by the whole authenticated app.
 *
 * Before this, every register and customer screen looked up the tenant's
 * active Gateway again on every mount (GET /gateway/devices/active) and showed
 * its own "connecting" banner, so moving between modules felt like
 * reconnecting each time. Now one store, scoped to the signed-in user and
 * organisation, holds:
 *   - the active device's metadata (id + local address + version: no customer
 *     data), looked up once and re-used, with concurrent look-ups merged;
 *   - the Gateway's reachability from THIS browser (its /health), checked once
 *     at start-up, then every minute, on returning to the tab, and whenever a
 *     register call fails to reach it.
 *
 * What is deliberately NOT shared: the single-use pairing nonce. Every read or
 * write still asks DPDP for a fresh nonce (role-checked, device-bound,
 * audited) and the Gateway still redeems it before answering. Nothing read
 * from the vault is kept here.
 */
import { apiFetch, ApiError } from './api';
import { isHeartbeatRecent, probeGatewayHealth } from './gateway-connection';

export interface ActiveGatewayDevice {
  id: string;
  endpoint: string | null;
  status: string;
  agentVersion?: string | null;
  lastHeartbeatAt?: string | null;
}

/** Oldest Gateway that can show register workbooks (0.2.3 added the register plane). */
export const MIN_REGISTER_GATEWAY_VERSION = '0.2.3';

export type GatewayStatus =
  | 'idle' // signed out
  | 'checking'
  | 'connected' // the Gateway is online and this browser can reach it
  | 'unreachable' // online, but this browser cannot open its local address
  | 'offline' // DPDP has not heard from it recently
  | 'outdated' // reachable, but too old for the registers
  | 'not_configured' // no Gateway enrolled for this organisation
  | 'no_access'; // this role cannot see the Gateway (the registers decide per call)

export interface GatewaySnapshot {
  status: GatewayStatus;
  device: ActiveGatewayDevice | null;
  agentVersion: string | null;
  checkedAt: number | null;
}

const DEVICE_TTL_MS = 60_000;

let scope: string | null = null;
let device: { value: ActiveGatewayDevice | null; at: number; forbidden: boolean } | null = null;
let deviceInFlight: Promise<ActiveGatewayDevice | null> | null = null;
let checkInFlight: Promise<GatewaySnapshot> | null = null;
let snapshot: GatewaySnapshot = {
  status: 'idle',
  device: null,
  agentVersion: null,
  checkedAt: null,
};
const listeners = new Set<() => void>();

function publish(next: GatewaySnapshot) {
  snapshot = next;
  for (const l of listeners) l();
}

export function subscribeGateway(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getGatewaySnapshot(): GatewaySnapshot {
  return snapshot;
}

/**
 * Called by the app shell with "<tenant>:<user>" when signed in, or null when
 * signed out. A different scope (sign-out, another user or organisation)
 * drops everything known about the previous one.
 */
export function setGatewayScope(next: string | null) {
  if (next === scope) return;
  scope = next;
  device = null;
  deviceInFlight = null;
  checkInFlight = null;
  publish({
    status: next ? 'checking' : 'idle',
    device: null,
    agentVersion: null,
    checkedAt: null,
  });
}

/**
 * The tenant's active Gateway (metadata only). Re-used for a minute; parallel
 * callers share one request. `fresh` forces a new look-up (after a failure).
 */
export async function getActiveGatewayDevice(fresh = false): Promise<ActiveGatewayDevice | null> {
  if (!fresh && device && Date.now() - device.at < DEVICE_TTL_MS) return device.value;
  if (deviceInFlight) return deviceInFlight;
  const forScope = scope;
  const request = (async () => {
    let value: ActiveGatewayDevice | null = null;
    let forbidden = false;
    try {
      value = (await apiFetch<{ device: ActiveGatewayDevice | null }>('/gateway/devices/active'))
        .device;
    } catch (err) {
      forbidden = err instanceof ApiError && err.status === 403;
      value = null;
    }
    // A sign-out or organisation switch while this was in flight: discard it.
    if (forScope === scope) device = { value, at: Date.now(), forbidden };
    return value;
  })();
  deviceInFlight = request;
  try {
    return await request;
  } finally {
    if (deviceInFlight === request) deviceInFlight = null;
  }
}

function versionAtLeast(version: string, minimum: string): boolean {
  const a = version.split(/[.+-]/).map((x) => Number.parseInt(x, 10) || 0);
  const b = minimum.split('.').map((x) => Number.parseInt(x, 10) || 0);
  for (let i = 0; i < b.length; i += 1) {
    if ((a[i] ?? 0) !== b[i]) return (a[i] ?? 0) > b[i]!;
  }
  return true;
}

/**
 * Re-check the Gateway: the device record (from DPDP) and its /health (from
 * this browser). Concurrent calls share one check.
 */
export function checkGateway(fresh = false): Promise<GatewaySnapshot> {
  if (!scope) return Promise.resolve(snapshot);
  if (checkInFlight) return checkInFlight;
  const forScope = scope;
  const run = (async (): Promise<GatewaySnapshot> => {
    if (snapshot.status === 'idle') publish({ ...snapshot, status: 'checking' });
    const d = await getActiveGatewayDevice(fresh);
    let next: GatewaySnapshot;
    if (!d) {
      next = {
        status: device?.forbidden ? 'no_access' : 'not_configured',
        device: null,
        agentVersion: null,
        checkedAt: Date.now(),
      };
    } else if (d.status !== 'active') {
      next = { status: 'not_configured', device: d, agentVersion: null, checkedAt: Date.now() };
    } else {
      const probe = d.endpoint ? await probeGatewayHealth(d.endpoint) : { reached: false };
      const reported =
        probe.reached && typeof probe.body?.agentVersion === 'string'
          ? probe.body.agentVersion
          : (d.agentVersion ?? null);
      const healthy = probe.reached && probe.body?.status === 'ok';
      const online = healthy || isHeartbeatRecent(d.lastHeartbeatAt);
      const status: GatewayStatus = !online
        ? 'offline'
        : !healthy
          ? 'unreachable'
          : reported && !versionAtLeast(reported, MIN_REGISTER_GATEWAY_VERSION)
            ? 'outdated'
            : 'connected';
      next = { status, device: d, agentVersion: reported, checkedAt: Date.now() };
    }
    if (forScope === scope) publish(next);
    return next;
  })();
  checkInFlight = run;
  return run.finally(() => {
    if (checkInFlight === run) checkInFlight = null;
  });
}

/**
 * A register or customer call could not reach the Gateway: forget the cached
 * device and re-check, so the header shows the real state and the next call
 * looks the device up again.
 */
export function reportGatewayUnreachable() {
  device = null;
  void checkGateway(true);
}

/** A call reached the Gateway: if the header still says otherwise, re-check it. */
export function reportGatewayReachable() {
  if (snapshot.status !== 'connected' && snapshot.status !== 'checking') void checkGateway(true);
}
