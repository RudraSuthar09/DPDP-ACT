/**
 * Gateway enrollment lifecycle (Phase 3C, agent side) — the piece identified as
 * missing during the Phase 2 investigation: the backend has always fully
 * supported POST /gateway/enroll, /gateway/heartbeat, /gateway/session/refresh,
 * and /gateway/deenroll (backend/src/modules/gateway), but nothing in this
 * package ever called them. This file is the CLIENT half of an existing,
 * already-implemented server protocol — not a second enrollment mechanism, not
 * a second device table, not a second security model.
 *
 * Flow:
 *   1. On first run, a human supplies the one-time enrollment code DPDP showed
 *      them (GATEWAY_ENROLLMENT_CODE).
 *   2. ensureEnrolled() redeems it exactly once via POST /gateway/enroll,
 *      receiving a device token (a long-lived `gateway_device` JWT — see
 *      backend/src/modules/identity/token.service.ts).
 *   3. The device token is persisted to a local JSON file under `stateDir` —
 *      NOT the central database (I1: the central platform never gains a second
 *      copy of a credential that must stay in the client environment), NOT the
 *      enrollment code itself (single-use, already spent by this point), and
 *      entirely separate from any client-database credential (those live only
 *      in GATEWAY_SOURCES, untouched by this file).
 *   4. Every subsequent start loads the persisted token and skips enrollment
 *      entirely — no code is asked for or needed again while the credential
 *      remains valid (item 5/9 of the Phase 1 spec).
 *   5. A heartbeat runs on an interval using the persisted token.
 *   6. deenroll() calls the backend to remove the device, then deletes the
 *      local file — the backend has no record of this device afterward, so
 *      re-enrollment requires a brand-new code, exactly as a first install.
 */
import { randomUUID, generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync, chmodSync } from 'node:fs';
import path from 'node:path';
import type {
  GatewayAgentPlatform,
  VaultSubmissionRecord,
  VaultTask,
  RegisterSnapshot,
  VaultViewScope,
  GatewayVaultReport,
  VaultTaskResult,
} from '@dpdp/shared';
import { fetch } from 'undici';
import { classifyTransportError, TransportError, type Transport } from './transport';

export interface PersistedCredential {
  tenantId: string;
  deviceId: string;
  deviceToken: string;
  enrolledAt: string;
}

export class EnrollmentRequiredError extends Error {
  constructor() {
    super(
      'This Gateway has no persisted device credential and no enrollment code was ' +
        'supplied (GATEWAY_ENROLLMENT_CODE). Generate a one-time enrollment code in ' +
        'DPDP (Data Sources -> Enterprise Gateway -> Connect Enterprise Gateway) and ' +
        'set GATEWAY_ENROLLMENT_CODE before starting the Gateway.',
    );
    this.name = 'EnrollmentRequiredError';
  }
}

/** Thrown by the HTTP client on any non-2xx response; carries the status so
 *  callers (the heartbeat loop) can tell "credential rejected" (401/403) apart
 *  from "transiently unreachable" without parsing message text. */
export class ControlPlaneHttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly body: unknown,
  ) {
    super(`Gateway control-plane call failed (HTTP ${status})`);
    this.name = 'ControlPlaneHttpError';
  }
}

/** The server answered, but not like the DPDP API (a non-JSON body). Almost
 *  always a wrong server address, e.g. the dashboard's web address. */
export class UnexpectedServerResponseError extends Error {
  constructor(public readonly status: number) {
    super(
      `The server at the configured address answered, but not like the DPDP API (HTTP ${status}, not JSON). ` +
        'Check that the Gateway uses the DPDP server address shown in the dashboard, not the dashboard web address.',
    );
    this.name = 'UnexpectedServerResponseError';
  }
}

// --- local credential persistence -------------------------------------------

function credentialFilePath(stateDir: string): string {
  return path.join(stateDir, 'device-credential.json');
}

/** Never throws for "not enrolled yet" — returns null. Throws only if the file
 *  exists but is unreadable/corrupt, so a real problem is never silently
 *  swallowed into "just re-enroll". */
export function loadPersistedCredential(stateDir: string): PersistedCredential | null {
  const file = credentialFilePath(stateDir);
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  const parsed = JSON.parse(raw) as Partial<PersistedCredential>;
  if (
    typeof parsed.tenantId !== 'string' ||
    typeof parsed.deviceId !== 'string' ||
    typeof parsed.deviceToken !== 'string' ||
    typeof parsed.enrolledAt !== 'string'
  ) {
    throw new Error(`Corrupt Gateway credential file at ${file} — delete it and re-enroll.`);
  }
  return parsed as PersistedCredential;
}

/** Restrictive permissions (owner read/write only) where the platform supports
 *  it — this is a bearer credential, handled like an SSH private key, not an
 *  ordinary config file. */
export function savePersistedCredential(stateDir: string, cred: PersistedCredential): void {
  mkdirSync(stateDir, { recursive: true });
  const file = credentialFilePath(stateDir);
  writeFileSync(file, JSON.stringify(cred, null, 2), { encoding: 'utf8', mode: 0o600 });
  try {
    chmodSync(file, 0o600);
  } catch {
    // Best-effort: chmod semantics differ on Windows. The file is still only
    // readable by the account the agent runs as; this is defence in depth.
  }
}

/** Whether a device credential FILE exists, without reading it. For callers
 *  that cannot decrypt it (the elevated helper runs as a different Windows
 *  account than the service that encrypted it). */
export function hasPersistedCredentialFile(stateDir: string): boolean {
  return existsSync(credentialFilePath(stateDir));
}

export function clearPersistedCredential(stateDir: string): void {
  try {
    rmSync(credentialFilePath(stateDir), { force: true });
  } catch {
    // Best-effort — de-enrollment must not fail just because local cleanup did.
  }
}

/**
 * The credential-storage boundary (Phase 1 of the production build-out) —
 * REPLACEABLE so a later OS-specific phase can swap in Windows Credential
 * Manager / a Linux keyring/libsecret backend without touching
 * `ensureEnrolled`/`deenroll` at all. `createFileCredentialStore` below is
 * the one implementation that exists today, wrapping the exact three
 * functions above (not a second storage mechanism — the free functions
 * stay exactly as they were, including for existing tests that call them
 * directly) — it is what every caller gets unless a future caller injects
 * something else.
 */
export interface CredentialStore {
  load(): PersistedCredential | null;
  save(cred: PersistedCredential): void;
  clear(): void;
}

export function createFileCredentialStore(stateDir: string): CredentialStore {
  return {
    load: () => loadPersistedCredential(stateDir),
    save: (cred) => savePersistedCredential(stateDir, cred),
    clear: () => clearPersistedCredential(stateDir),
  };
}

// --- the control-plane HTTP client ------------------------------------------

export interface GatewayControlPlaneClient {
  enroll(input: {
    enrollmentCode: string;
    publicKey: string;
    platform: GatewayAgentPlatform;
    agentVersion: string;
    displayName: string;
    deviceRef: string | null;
  }): Promise<{ deviceId: string; tenantId: string; deviceToken: string }>;
  /** `localEndpoint`: this Gateway's own loopback listener, so the dashboard
   *  needs no manually entered address. The reply may carry the dashboard
   *  origins the local listener should accept (older backends send none). */
  heartbeat(
    deviceToken: string,
    agentVersion: string,
    localEndpoint?: string | null,
    vault?: GatewayVaultReport | null,
  ): Promise<HeartbeatReply | void>;
  refreshSession(
    deviceToken: string,
    sessionToken: string,
  ): Promise<{ sessionToken: string; expiresAt: string }>;
  deenroll(deviceToken: string): Promise<void>;
  redeemPairing(
    deviceToken: string,
    input: { nonce: string; sourceId: string },
  ): Promise<{ sessionToken: string; expiresAt: string }>;
  /** Storage data-plane integration: the storage-plane sibling of
   *  redeemPairing, scoped to a storageRootId. Posts to the SAME backend host
   *  as every other control-plane call — one client, one more method, not a
   *  second HTTP client. */
  redeemStoragePairing(
    deviceToken: string,
    input: { nonce: string; storageRootId: string },
  ): Promise<{ sessionToken: string; expiresAt: string }>;

  // --- submission delivery queue (backend/src/modules/delivery) ------------
  // Same device token, same backend host, four more methods — not a second
  // control-plane client. See delivery/poller.ts for the caller.

  /** Metadata only — no payload (see submission-delivery.controller.ts). */
  listPendingSubmissions(deviceToken: string): Promise<{
    submissions: Array<{ id: string; formId: string; createdAt: string; attemptCount: number }>;
  }>;

  /** Atomically claims the oldest pending submission (or a stale abandoned
   *  claim) and returns its DECRYPTED payload — the only moment this agent
   *  ever sees a customer field value. `ready:false` means nothing is
   *  claimable right now (either no submissions are pending, or none can be
   *  claimed yet because this tenant has no Central DPDP Storage root
   *  configured) — not an error. */
  /** Registers a folder THIS Gateway's administrator authorized, and receives
   *  its DPDP record ids. The label is a display name; the folder's path is
   *  never sent. */
  authorizeFolder(
    deviceToken: string,
    input: { label: string; access: 'read' | 'write' | 'both' },
  ): Promise<{ sourceId: string | null; storageRootId: string | null; label: string }>;

  /** The reverse direction: which folder records DPDP has revoked, so this
   *  Gateway can stop offering them. An explicit revocation list — never an
   *  "active set" to reconcile against, because this Gateway also holds
   *  entries its own operator configured by hand. */
  listFolderRevocations(
    deviceToken: string,
  ): Promise<{ revokedSourceIds: string[]; revokedStorageRootIds: string[] }>;

  claimSubmission(
    deviceToken: string,
    capabilities?: DeliveryCapabilities,
  ): Promise<ClaimedSubmission>;

  ackSubmission(deviceToken: string, deliveryId: string): Promise<{ ok: boolean }>;

  failSubmission(deviceToken: string, deliveryId: string, error: string): Promise<{ ok: boolean }>;

  /** Withdrawal & erasure task loop: claim the oldest open vault task. */
  claimVaultTask(deviceToken: string): Promise<{ ready: false } | { ready: true; task: VaultTask }>;

  completeVaultTask(
    deviceToken: string,
    taskId: string,
    result: VaultTaskResult,
  ): Promise<{ ok: boolean }>;

  failVaultTask(deviceToken: string, taskId: string, error: string): Promise<{ ok: boolean }>;

  // --- register workbooks + live vault views (backend/src/modules/registers) --
  // Optional so existing test fakes need no change; createControlPlaneClient
  // always provides them.

  /** Rows of the six registers (no vault values — those are added locally). */
  getRegisterSnapshot?(deviceToken: string): Promise<RegisterSnapshot>;

  /** Consumes a browser's single-use vault-view nonce; returns what may be served. */
  redeemVaultPairing?(deviceToken: string, nonce: string): Promise<{ scope: VaultViewScope }>;
}

export interface HeartbeatReply {
  dashboardOrigins?: unknown;
}

/** What this Gateway can deliver, sent with every claim: DPDP hands it a
 *  vault record only when a vault folder is configured here. */
export interface DeliveryCapabilities {
  vault: boolean;
}

/** One submission for the local vault (see @dpdp/shared vault.ts). */
export interface ClaimedVaultSubmission {
  ready: true;
  target: 'vault';
  deliveryId: string;
  record: VaultSubmissionRecord;
}

export type ClaimedSubmission =
  { ready: false; reason: 'NOTHING_PENDING' | 'NOT_CONFIGURED' } | ClaimedVaultSubmission;

// The ONE outbound HTTP call site for the whole control-plane client (see
// data-plane.spec.ts's boundary guard) — postJson/getJson are both thin
// wrappers over this, never a second independent fetch() call site.
//
// undici's fetch, not the global one, so the request uses the transport's
// dispatcher (proxy tunnel and CA trust; see transport.ts). A failure with no
// HTTP response becomes a TransportError with a redacted, actionable message;
// nothing here retries it on a different route.
async function requestJson(
  transport: Transport,
  method: 'GET' | 'POST',
  url: string,
  headers: Record<string, string>,
  body?: unknown,
): Promise<unknown> {
  let status: number;
  let ok: boolean;
  let text: string;
  try {
    const res = await fetch(url, {
      method,
      headers: body === undefined ? headers : { 'content-type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
      dispatcher: transport.dispatcherFor(url),
    });
    status = res.status;
    ok = res.ok;
    text = await res.text();
  } catch (err) {
    throw classifyTransportError(err, transport.usesProxy(url));
  }
  let json: unknown = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      // Not the DPDP API (every DPDP response, including errors, is JSON):
      // typically the dashboard's web address entered instead of the server
      // address. Never put the response body in the error -- it is someone
      // else's HTML.
      throw new UnexpectedServerResponseError(status);
    }
  }
  if (!ok) throw new ControlPlaneHttpError(status, json);
  return json;
}

/** Reads claims from a JWT WITHOUT verifying its signature. Safe only because
 *  the result is used purely for local bookkeeping (which tenant this
 *  credential belongs to, for logging/display) — never for an authorization
 *  decision. Every real check happens on the BACKEND, which verifies the
 *  signature on every call this token is subsequently used for. */
function decodeJwtPayloadUnsafe(token: string): Record<string, unknown> {
  const parts = token.split('.');
  if (parts.length !== 3) return {};
  try {
    return JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as Record<
      string,
      unknown
    >;
  } catch {
    return {};
  }
}

/**
 * The real client. Every call carries metadata only — ids, hashes, tokens,
 * non-secret device info — never a client-database credential and never a
 * customer value; the routes themselves enforce this server-side
 * (backend/src/modules/gateway/gateway.dto.ts's rejectSecretFields).
 */
export function createControlPlaneClient(
  controlPlaneUrl: string,
  transport: Transport,
): GatewayControlPlaneClient {
  const postJson = (
    url: string,
    headers: Record<string, string>,
    body: unknown,
  ): Promise<unknown> => requestJson(transport, 'POST', url, headers, body);
  const getJson = (url: string, headers: Record<string, string>): Promise<unknown> =>
    requestJson(transport, 'GET', url, headers);
  return {
    async enroll(input) {
      const json = (await postJson(
        `${controlPlaneUrl}/gateway/enroll`,
        { 'x-gateway-enrollment-code': input.enrollmentCode },
        {
          publicKey: input.publicKey,
          platform: input.platform,
          agentVersion: input.agentVersion,
          displayName: input.displayName,
          deviceRef: input.deviceRef,
        },
      )) as { device: { id: string }; deviceToken: string };
      const claims = decodeJwtPayloadUnsafe(json.deviceToken);
      const tenantId = typeof claims.tenant_id === 'string' ? claims.tenant_id : '';
      return { deviceId: json.device.id, tenantId, deviceToken: json.deviceToken };
    },
    async heartbeat(deviceToken, agentVersion, localEndpoint, vault) {
      // `vault` is ignored by backends older than 0.2.1 (unknown fields are
      // not rejected), so a newer Gateway keeps working with them.
      const reply = (await postJson(
        `${controlPlaneUrl}/gateway/heartbeat`,
        { 'x-gateway-device-token': deviceToken },
        {
          agentVersion,
          ...(localEndpoint ? { localEndpoint } : {}),
          ...(vault ? { vault } : {}),
        },
      )) as HeartbeatReply | null;
      return reply ?? undefined;
    },
    async refreshSession(deviceToken, sessionToken) {
      return (await postJson(
        `${controlPlaneUrl}/gateway/session/refresh`,
        { 'x-gateway-device-token': deviceToken },
        { sessionToken },
      )) as { sessionToken: string; expiresAt: string };
    },
    async deenroll(deviceToken) {
      await postJson(
        `${controlPlaneUrl}/gateway/deenroll`,
        { 'x-gateway-device-token': deviceToken },
        {},
      );
    },
    async redeemPairing(deviceToken, input) {
      return (await postJson(
        `${controlPlaneUrl}/gateway/pair/redeem`,
        { 'x-gateway-device-token': deviceToken },
        input,
      )) as { sessionToken: string; expiresAt: string };
    },
    async redeemStoragePairing(deviceToken, input) {
      return (await postJson(
        `${controlPlaneUrl}/storage/gateway/pair/redeem`,
        { 'x-gateway-device-token': deviceToken },
        input,
      )) as { sessionToken: string; expiresAt: string };
    },
    async listPendingSubmissions(deviceToken) {
      return (await getJson(`${controlPlaneUrl}/gateway/submissions/pending`, {
        'x-gateway-device-token': deviceToken,
      })) as {
        submissions: Array<{ id: string; formId: string; createdAt: string; attemptCount: number }>;
      };
    },
    async authorizeFolder(deviceToken, input) {
      return (await postJson(
        `${controlPlaneUrl}/gateway/folders`,
        { 'x-gateway-device-token': deviceToken },
        input,
      )) as {
        sourceId: string | null;
        storageRootId: string | null;
        label: string;
      };
    },
    async listFolderRevocations(deviceToken) {
      return (await getJson(`${controlPlaneUrl}/gateway/folders/revocations`, {
        'x-gateway-device-token': deviceToken,
      })) as { revokedSourceIds: string[]; revokedStorageRootIds: string[] };
    },
    async claimSubmission(deviceToken, capabilities) {
      return (await postJson(
        `${controlPlaneUrl}/gateway/submissions/claim`,
        { 'x-gateway-device-token': deviceToken },
        capabilities ?? {},
      )) as ClaimedSubmission;
    },
    async ackSubmission(deviceToken, deliveryId) {
      return (await postJson(
        `${controlPlaneUrl}/gateway/submissions/${encodeURIComponent(deliveryId)}/ack`,
        { 'x-gateway-device-token': deviceToken },
        {},
      )) as { ok: boolean };
    },
    async failSubmission(deviceToken, deliveryId, error) {
      return (await postJson(
        `${controlPlaneUrl}/gateway/submissions/${encodeURIComponent(deliveryId)}/fail`,
        { 'x-gateway-device-token': deviceToken },
        { error },
      )) as { ok: boolean };
    },
    async claimVaultTask(deviceToken) {
      return (await postJson(
        `${controlPlaneUrl}/gateway/vault-tasks/claim`,
        { 'x-gateway-device-token': deviceToken },
        {},
      )) as { ready: false } | { ready: true; task: VaultTask };
    },
    async completeVaultTask(deviceToken, taskId, result) {
      return (await postJson(
        `${controlPlaneUrl}/gateway/vault-tasks/${encodeURIComponent(taskId)}/complete`,
        { 'x-gateway-device-token': deviceToken },
        result,
      )) as { ok: boolean };
    },
    async failVaultTask(deviceToken, taskId, error) {
      return (await postJson(
        `${controlPlaneUrl}/gateway/vault-tasks/${encodeURIComponent(taskId)}/fail`,
        { 'x-gateway-device-token': deviceToken },
        { error },
      )) as { ok: boolean };
    },
    async getRegisterSnapshot(deviceToken) {
      return (await getJson(`${controlPlaneUrl}/gateway/registers/snapshot`, {
        'x-gateway-device-token': deviceToken,
      })) as RegisterSnapshot;
    },
    async redeemVaultPairing(deviceToken, nonce) {
      return (await postJson(
        `${controlPlaneUrl}/gateway/vault/redeem`,
        { 'x-gateway-device-token': deviceToken },
        { nonce },
      )) as { scope: VaultViewScope };
    },
  };
}

// --- orchestration -----------------------------------------------------------

export interface EnsureEnrolledOptions {
  stateDir: string;
  client: GatewayControlPlaneClient;
  enrollmentCode: string | null;
  platform: GatewayAgentPlatform;
  agentVersion: string;
  displayName: string;
  log: (line: string) => void;
  /** Defaults to `createFileCredentialStore(stateDir)` — pass a different
   *  implementation (e.g. an OS-keychain-backed one, once built) to change
   *  WHERE the credential lives without changing this function at all. */
  credentialStore?: CredentialStore;
}

/**
 * Loads a persisted credential if one exists; otherwise redeems the supplied
 * one-time enrollment code exactly once and persists the result. Never asks
 * for a code on a run where a credential already exists.
 */
export async function ensureEnrolled(options: EnsureEnrolledOptions): Promise<PersistedCredential> {
  const store = options.credentialStore ?? createFileCredentialStore(options.stateDir);
  const existing = store.load();
  if (existing) {
    options.log(`Using persisted Gateway credential (device ${existing.deviceId}).`);
    return existing;
  }

  if (!options.enrollmentCode) {
    throw new EnrollmentRequiredError();
  }

  options.log('No persisted credential found — enrolling with the supplied one-time code...');

  // A keypair is generated because the enrollment DTO REQUIRES a genuine PEM
  // public key (backend/src/modules/gateway/gateway.dto.ts's parseEnrollDevice
  // rejects an empty one, and gateway_devices.public_key is NOT NULL) — this
  // is not dead weight, the protocol depends on this value existing. What IS
  // still a placeholder: nothing verifies a SIGNATURE made with it yet (see
  // shared/src/gateway.ts §3), so the private half is discarded immediately
  // rather than persisted for a capability that doesn't exist. Wiring real
  // signature verification is a backend+protocol change, out of this phase's
  // scope (see the Phase 1 report) — tracked, not silently dropped.
  const { publicKey } = generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });

  const result = await options.client.enroll({
    enrollmentCode: options.enrollmentCode,
    publicKey,
    platform: options.platform,
    agentVersion: options.agentVersion,
    displayName: options.displayName,
    deviceRef: randomUUID(),
  });

  const credential: PersistedCredential = {
    tenantId: result.tenantId,
    deviceId: result.deviceId,
    deviceToken: result.deviceToken,
    enrolledAt: new Date().toISOString(),
  };
  store.save(credential);
  options.log(`Enrolled and persisted Gateway credential (device ${credential.deviceId}).`);
  return credential;
}

/** The heartbeat's own internal view of connectivity — "clear internal
 *  connection states" (Phase 1 of the production build-out). Exposed as
 *  `.getState()` on the handle `startHeartbeat` returns, never as a second
 *  return value — see that function's own comment for why. */
export type HeartbeatConnectionState =
  'connecting' | 'connected' | 'degraded' | 'auth_failed' | 'stopped';

/** A stop function (unchanged call signature — `handle()` stops the
 *  heartbeat exactly as it always has) that ALSO exposes `.getState()` and
 *  `.getLastSuccessAt()`, additively — nothing that already calls
 *  `startHeartbeat()` and invokes the returned function needs to change.
 *  `getLastSuccessAt` (Phase 2 of the production build-out) lets the local
 *  /health endpoint report "last successful heartbeat" without a round trip
 *  to the backend — the agent already knows this from its own loop. */
export type HeartbeatHandle = (() => void) & {
  getState: () => HeartbeatConnectionState;
  getLastSuccessAt: () => string | null;
  /** Stable code of the most recent failure (a NetworkErrorCode, or
   *  HTTP_<status> for a backend error response); null after a success. */
  getLastErrorCode: () => string | null;
};

/**
 * Runs heartbeat on an interval. Returns a handle: call it to stop, or read
 * `.getState()` for the current connection state. A transient failure is
 * logged, never thrown out of the interval — a network blip must not crash
 * the process. `onAuthFailure` fires only for a definitive rejection (401/403
 * — the token itself is no longer accepted, e.g. revoked centrally), so the
 * caller can decide whether to clear the local credential.
 *
 * Deliberately a RECURSIVE setTimeout, not setInterval: the next call is
 * only ever scheduled once the current one has fully settled, so two
 * heartbeat calls overlapping in flight is structurally impossible, not
 * just discouraged — "no duplicate pollers, concurrent initialization
 * races" (Phase 1). The tradeoff (and it's the right one here) is that the
 * interval becomes "N seconds after the PREVIOUS call finished" rather than
 * a fixed wall-clock cadence — fine for a heartbeat, where "don't pile up
 * requests behind a slow network" matters far more than exact timing.
 */
export function startHeartbeat(
  client: GatewayControlPlaneClient,
  credential: PersistedCredential,
  agentVersion: string,
  intervalSeconds: number,
  log: (line: string) => void,
  onAuthFailure: () => void,
  options: {
    /** Reported on every heartbeat (see GatewayControlPlaneClient.heartbeat). */
    localEndpoint?: string | null;
    /** Read on every heartbeat: the compliance vault's current state. */
    getVault?: () => GatewayVaultReport | null;
    /** Called with the dashboard origins from each successful reply. */
    onDashboardOrigins?: (origins: unknown) => void;
    /** Called after each SUCCESSFUL check-in. Used to pull anything that is
     *  only knowable while DPDP is reachable — currently the folders the
     *  customer has removed, which is how a removal recorded while this
     *  Gateway was offline gets applied on reconnect. Never awaited: a slow
     *  follow-up must not delay or skip the next heartbeat. */
    onCheckIn?: () => void;
  } = {},
): HeartbeatHandle {
  let state: HeartbeatConnectionState = 'connecting';
  let lastSuccessAt: string | null = null;
  let lastErrorCode: string | null = null;
  let stopped = false;
  let timer: NodeJS.Timeout | null = null;

  const tick = (): void => {
    client
      .heartbeat(
        credential.deviceToken,
        agentVersion,
        options.localEndpoint ?? null,
        options.getVault?.() ?? null,
      )
      .then((reply) => {
        state = 'connected';
        lastSuccessAt = new Date().toISOString();
        lastErrorCode = null;
        if (reply && reply.dashboardOrigins !== undefined)
          options.onDashboardOrigins?.(reply.dashboardOrigins);
        try {
          options.onCheckIn?.();
        } catch {
          // A follow-up task must never break the heartbeat loop.
        }
      })
      .catch((err: unknown) => {
        lastErrorCode =
          err instanceof TransportError
            ? err.code
            : err instanceof ControlPlaneHttpError
              ? `HTTP_${err.status}`
              : err instanceof UnexpectedServerResponseError
                ? 'WRONG_SERVER'
                : 'NETWORK_ERROR';
        if (err instanceof ControlPlaneHttpError && (err.status === 401 || err.status === 403)) {
          state = 'auth_failed';
          // Terminal: the token is dead, so stop calling the backend with it
          // rather than retrying forever. Pairing again starts a new loop.
          stopped = true;
          log(
            'Gateway heartbeat rejected — this device credential is no longer valid (revoked or expired). Heartbeat stopped.',
          );
          onAuthFailure();
          return;
        }
        state = 'degraded';
        log(
          `Gateway heartbeat failed (will retry): ${err instanceof Error ? err.message : String(err)}`,
        );
      })
      .finally(() => {
        if (stopped) return;
        timer = setTimeout(tick, intervalSeconds * 1000);
        timer.unref?.();
      });
  };

  // The FIRST heartbeat goes out immediately (Phase 6): with the default 60 s
  // interval, waiting a full interval left a freshly paired or just-restarted
  // Gateway showing "connecting" for a minute, and the Setup wizard (which
  // waits for "connected") reported a successful pairing as a failure.
  timer = setTimeout(tick, 0);
  timer.unref?.();

  const handle = (() => {
    stopped = true;
    state = 'stopped';
    if (timer) clearTimeout(timer);
  }) as HeartbeatHandle;
  handle.getState = () => state;
  handle.getLastSuccessAt = () => lastSuccessAt;
  handle.getLastErrorCode = () => lastErrorCode;
  return handle;
}

/**
 * De-enrolls with the backend, then removes the local credential. The local
 * clear happens even if the backend call fails — a clean local uninstall must
 * not be blocked by connectivity — but the caller is told so it can advise
 * revoking the device centrally instead (item 8/9: re-enrollment afterward
 * still requires a new code either way, since this device's local credential
 * is gone regardless of which half succeeded).
 *
 * `credentialStore` defaults to `createFileCredentialStore(stateDir)` — same
 * pattern as `EnsureEnrolledOptions` (Phase 1) — so every existing call site
 * (including every test that passes just a bare `stateDir`) keeps working
 * unchanged; a caller using the Windows DPAPI store (Phase 2) passes its own
 * instance instead, and clear() still just removes the file regardless of
 * which implementation produced it.
 */
export async function deenroll(
  client: GatewayControlPlaneClient,
  credential: PersistedCredential,
  stateDir: string,
  credentialStore: CredentialStore = createFileCredentialStore(stateDir),
): Promise<{ backendNotified: boolean }> {
  let backendNotified = false;
  try {
    await client.deenroll(credential.deviceToken);
    backendNotified = true;
  } catch {
    // Swallowed deliberately: a clean local uninstall must not be blocked by
    // connectivity. The local clear still runs below either way.
  }
  credentialStore.clear();
  return { backendNotified };
}
