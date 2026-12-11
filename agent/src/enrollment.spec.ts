import { mkdtempSync, rmSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  loadPersistedCredential,
  savePersistedCredential,
  clearPersistedCredential,
  ensureEnrolled,
  startHeartbeat,
  deenroll,
  EnrollmentRequiredError,
  ControlPlaneHttpError,
  type GatewayControlPlaneClient,
  type PersistedCredential,
} from './enrollment';
import { TransportError } from './transport';

function freshStateDir(): string {
  return mkdtempSync(path.join(tmpdir(), 'dpdp-gateway-test-'));
}

const CRED: PersistedCredential = {
  tenantId: 'tenant-1',
  deviceId: 'device-1',
  deviceToken: 'header.payload.signature',
  enrolledAt: '2026-01-01T00:00:00.000Z',
};

function fakeClient(overrides: Partial<GatewayControlPlaneClient> = {}): GatewayControlPlaneClient {
  return {
    enroll: jest.fn().mockResolvedValue({
      deviceId: CRED.deviceId,
      tenantId: CRED.tenantId,
      deviceToken: CRED.deviceToken,
    }),
    heartbeat: jest.fn().mockResolvedValue(undefined),
    refreshSession: jest
      .fn()
      .mockResolvedValue({ sessionToken: 'x', expiresAt: '2026-01-01T00:00:00.000Z' }),
    deenroll: jest.fn().mockResolvedValue(undefined),
    redeemPairing: jest
      .fn()
      .mockResolvedValue({ sessionToken: 'x', expiresAt: '2026-01-01T00:00:00.000Z' }),
    redeemStoragePairing: jest
      .fn()
      .mockResolvedValue({ sessionToken: 'x', expiresAt: '2026-01-01T00:00:00.000Z' }),
    authorizeFolder: jest
      .fn()
      .mockResolvedValue({ sourceId: 'src-1', storageRootId: null, label: 'Folder' }),
    listFolderRevocations: jest
      .fn()
      .mockResolvedValue({ revokedSourceIds: [], revokedStorageRootIds: [] }),
    listPendingSubmissions: jest.fn().mockResolvedValue({ submissions: [] }),
    claimSubmission: jest.fn().mockResolvedValue({ ready: false, reason: 'NOTHING_PENDING' }),
    ackSubmission: jest.fn().mockResolvedValue({ ok: true }),
    failSubmission: jest.fn().mockResolvedValue({ ok: true }),
    claimVaultTask: jest.fn().mockResolvedValue({ ready: false }),
    completeVaultTask: jest.fn().mockResolvedValue({ ok: true }),
    failVaultTask: jest.fn().mockResolvedValue({ ok: true }),
    ...overrides,
  };
}

describe('Phase 3C — local credential persistence (agent-side enrollment)', () => {
  let stateDir: string;
  beforeEach(() => {
    stateDir = freshStateDir();
  });
  afterEach(() => {
    rmSync(stateDir, { recursive: true, force: true });
  });

  it('1. no persisted credential yet -> loadPersistedCredential returns null, not an error', () => {
    expect(loadPersistedCredential(stateDir)).toBeNull();
  });

  it('2. save -> load round-trips exactly, and the file is written under stateDir', () => {
    savePersistedCredential(stateDir, CRED);
    expect(existsSync(path.join(stateDir, 'device-credential.json'))).toBe(true);
    expect(loadPersistedCredential(stateDir)).toEqual(CRED);
  });

  it('3. clearPersistedCredential removes the file; a subsequent load is null again', () => {
    savePersistedCredential(stateDir, CRED);
    clearPersistedCredential(stateDir);
    expect(loadPersistedCredential(stateDir)).toBeNull();
  });

  it('clearPersistedCredential on an already-clear dir does not throw', () => {
    expect(() => clearPersistedCredential(stateDir)).not.toThrow();
  });

  it('a corrupt/incomplete credential file throws (never silently treated as "not enrolled")', () => {
    writeFileSync(
      path.join(stateDir, 'device-credential.json'),
      JSON.stringify({ tenantId: 'only-this' }),
    );
    expect(() => loadPersistedCredential(stateDir)).toThrow(/Corrupt Gateway credential file/);
  });
});

describe('Phase 3C — ensureEnrolled (the missing enrollment handshake)', () => {
  let stateDir: string;
  beforeEach(() => {
    stateDir = freshStateDir();
  });
  afterEach(() => {
    rmSync(stateDir, { recursive: true, force: true });
  });

  it('5/9. a persisted credential is reused — the enrollment code is never asked for again', async () => {
    savePersistedCredential(stateDir, CRED);
    const client = fakeClient();
    const result = await ensureEnrolled({
      stateDir,
      client,
      enrollmentCode: null, // no code supplied — must not be needed
      platform: 'linux',
      agentVersion: '1.0.0',
      displayName: 'test-device',
      log: () => {},
    });
    expect(result).toEqual(CRED);
    expect(client.enroll).not.toHaveBeenCalled();
  });

  it('1/2/3/4. with no persisted credential, a supplied one-time code redeems via POST /gateway/enroll (through the client) and the result is persisted', async () => {
    const client = fakeClient();
    const result = await ensureEnrolled({
      stateDir,
      client,
      enrollmentCode: 'ONE-TIME-CODE',
      platform: 'windows',
      agentVersion: '1.0.0',
      displayName: 'test-device',
      log: () => {},
    });
    expect(client.enroll).toHaveBeenCalledTimes(1);
    const call = (client.enroll as jest.Mock).mock.calls[0][0];
    expect(call.enrollmentCode).toBe('ONE-TIME-CODE');
    expect(call.platform).toBe('windows');
    expect(call.displayName).toBe('test-device');
    // A real, well-formed PEM public key was generated and submitted — never a
    // private key, never empty.
    expect(call.publicKey).toContain('PUBLIC KEY');
    expect(call.publicKey).not.toContain('PRIVATE KEY');

    expect(result.deviceId).toBe(CRED.deviceId);
    expect(loadPersistedCredential(stateDir)).toEqual(result);
  });

  it('no persisted credential and no code -> EnrollmentRequiredError, and enroll() is never called', async () => {
    const client = fakeClient();
    await expect(
      ensureEnrolled({
        stateDir,
        client,
        enrollmentCode: null,
        platform: 'linux',
        agentVersion: '1.0.0',
        displayName: 'test-device',
        log: () => {},
      }),
    ).rejects.toBeInstanceOf(EnrollmentRequiredError);
    expect(client.enroll).not.toHaveBeenCalled();
  });

  it('9. a used-up/rejected enrollment code surfaces as a clear failure, and nothing is persisted', async () => {
    const client = fakeClient({
      enroll: jest.fn().mockRejectedValue(new ControlPlaneHttpError(401, { error: 'INVALID' })),
    });
    await expect(
      ensureEnrolled({
        stateDir,
        client,
        enrollmentCode: 'ALREADY-USED',
        platform: 'linux',
        agentVersion: '1.0.0',
        displayName: 'test-device',
        log: () => {},
      }),
    ).rejects.toBeInstanceOf(ControlPlaneHttpError);
    expect(loadPersistedCredential(stateDir)).toBeNull();
  });
});

describe('Phase 3C — heartbeat lifecycle', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('6. heartbeat fires immediately (Phase 6), then on the configured interval, using the persisted credential', async () => {
    const client = fakeClient();
    const stop = startHeartbeat(
      client,
      CRED,
      '1.0.0',
      30,
      () => {},
      () => {},
    );
    expect(client.heartbeat).not.toHaveBeenCalled(); // asynchronous: never inside startHeartbeat itself
    await jest.advanceTimersByTimeAsync(0);
    expect(client.heartbeat).toHaveBeenCalledTimes(1);
    expect(client.heartbeat).toHaveBeenCalledWith(CRED.deviceToken, '1.0.0', null, null); // no local endpoint, no vault reporter
    await jest.advanceTimersByTimeAsync(29_000);
    expect(client.heartbeat).toHaveBeenCalledTimes(1); // nothing before the interval elapses
    // Recursive setTimeout (Phase 1 overlap-safety fix): the NEXT call is
    // only scheduled once the first one's promise chain has settled, so the
    // second tick needs the async variant to actually land within this
    // window — advanceTimersByTimeAsync drains microtasks between timer
    // advances for exactly this reason.
    await jest.advanceTimersByTimeAsync(1_000);
    expect(client.heartbeat).toHaveBeenCalledTimes(2);
    stop();
    await jest.advanceTimersByTimeAsync(60_000);
    expect(client.heartbeat).toHaveBeenCalledTimes(2); // no more ticks after stop()
  });

  it("(Phase 6) reports the local endpoint on every heartbeat and hands the reply's dashboard origins over", async () => {
    const heartbeat = jest
      .fn()
      .mockResolvedValue({ dashboardOrigins: ['https://app.dpdp.example'] });
    const onDashboardOrigins = jest.fn();
    const handle = startHeartbeat(
      fakeClient({ heartbeat }),
      CRED,
      '1.0.0',
      10,
      () => {},
      () => {},
      {
        localEndpoint: 'http://loopback.test:7071',
        onDashboardOrigins,
      },
    );
    await jest.advanceTimersByTimeAsync(0);
    expect(heartbeat).toHaveBeenCalledWith(
      CRED.deviceToken,
      '1.0.0',
      'http://loopback.test:7071',
      null,
    );
    expect(onDashboardOrigins).toHaveBeenCalledWith(['https://app.dpdp.example']);
    await jest.advanceTimersByTimeAsync(10_000);
    expect(heartbeat).toHaveBeenCalledTimes(2);
    handle();
  });

  it('(0.2.1) reports the vault status on every heartbeat, read fresh each tick', async () => {
    const heartbeat = jest.fn().mockResolvedValue(undefined);
    let ready: boolean | null = null;
    const handle = startHeartbeat(
      fakeClient({ heartbeat }),
      CRED,
      '1.0.0',
      10,
      () => {},
      () => {},
      {
        getVault: () => ({
          configured: true,
          ready,
          location: 'E:\\Vault',
          problem: ready === false ? 'NOT_WRITABLE' : null,
        }),
      },
    );
    await jest.advanceTimersByTimeAsync(0);
    expect(heartbeat).toHaveBeenLastCalledWith(CRED.deviceToken, '1.0.0', null, {
      configured: true,
      ready: null,
      location: 'E:\\Vault',
      problem: null,
    });
    ready = false;
    await jest.advanceTimersByTimeAsync(10_000);
    expect(heartbeat).toHaveBeenLastCalledWith(CRED.deviceToken, '1.0.0', null, {
      configured: true,
      ready: false,
      location: 'E:\\Vault',
      problem: 'NOT_WRITABLE',
    });
    handle();
  });

  it('(Phase 6) an older backend that returns nothing is fine: no origins callback, still connected', async () => {
    const onDashboardOrigins = jest.fn();
    const handle = startHeartbeat(
      fakeClient({ heartbeat: jest.fn().mockResolvedValue(undefined) }),
      CRED,
      '1.0.0',
      10,
      () => {},
      () => {},
      { onDashboardOrigins },
    );
    await jest.advanceTimersByTimeAsync(0);
    expect(handle.getState()).toBe('connected');
    expect(onDashboardOrigins).not.toHaveBeenCalled();
    handle();
  });

  it('(Phase 6) a freshly started heartbeat reports "connected" within moments, not after a full interval', async () => {
    const handle = startHeartbeat(
      fakeClient(),
      CRED,
      '1.0.0',
      60,
      () => {},
      () => {},
    );
    await jest.advanceTimersByTimeAsync(0);
    expect(handle.getState()).toBe('connected');
    expect(handle.getLastSuccessAt()).not.toBeNull();
    handle();
  });

  it('never overlaps: a heartbeat call still in flight is not joined by a second concurrent call', async () => {
    let resolveFirst: (() => void) | undefined;
    const slowHeartbeat = jest.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveFirst = resolve;
        }),
    );
    const client = fakeClient({ heartbeat: slowHeartbeat });
    const stop = startHeartbeat(
      client,
      CRED,
      '1.0.0',
      10,
      () => {},
      () => {},
    );

    await jest.advanceTimersByTimeAsync(10_000);
    expect(slowHeartbeat).toHaveBeenCalledTimes(1);

    // Even though two more full intervals elapse while the first call is
    // still unresolved, no second/third call is made — the next tick is
    // only ever SCHEDULED after the in-flight one settles.
    await jest.advanceTimersByTimeAsync(30_000);
    expect(slowHeartbeat).toHaveBeenCalledTimes(1);

    resolveFirst?.();
    await jest.advanceTimersByTimeAsync(10_000);
    expect(slowHeartbeat).toHaveBeenCalledTimes(2);
    stop();
  });

  it('a revoked/expired credential (401/403) triggers onAuthFailure; a transient failure does not', async () => {
    const authFailure = jest.fn();
    const rejecting = fakeClient({
      heartbeat: jest
        .fn()
        .mockRejectedValue(new ControlPlaneHttpError(403, { error: 'AGENT_REVOKED' })),
    });
    const handle = startHeartbeat(rejecting, CRED, '1.0.0', 10, () => {}, authFailure);
    await jest.advanceTimersByTimeAsync(10_000);
    expect(authFailure).toHaveBeenCalledTimes(1);
    expect(handle.getState()).toBe('auth_failed');

    const authFailure2 = jest.fn();
    const flaky = fakeClient({ heartbeat: jest.fn().mockRejectedValue(new Error('network blip')) });
    const handle2 = startHeartbeat(flaky, CRED, '1.0.0', 10, () => {}, authFailure2);
    await jest.advanceTimersByTimeAsync(10_000);
    expect(authFailure2).not.toHaveBeenCalled();
    expect(handle2.getState()).toBe('degraded');
  });

  it('getState() reports connecting before the first tick and connected after a successful one', async () => {
    const client = fakeClient();
    const handle = startHeartbeat(
      client,
      CRED,
      '1.0.0',
      10,
      () => {},
      () => {},
    );
    expect(handle.getState()).toBe('connecting');
    await jest.advanceTimersByTimeAsync(10_000);
    expect(handle.getState()).toBe('connected');
    handle();
    expect(handle.getState()).toBe('stopped');
  });

  it('getLastSuccessAt() is null before any successful heartbeat, then an ISO timestamp after one — and is never cleared by a later transient failure', async () => {
    const heartbeat = jest
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('network blip'));
    const client = fakeClient({ heartbeat });
    const handle = startHeartbeat(
      client,
      CRED,
      '1.0.0',
      10,
      () => {},
      () => {},
    );
    expect(handle.getLastSuccessAt()).toBeNull();

    await jest.advanceTimersByTimeAsync(0);
    const firstSuccess = handle.getLastSuccessAt();
    expect(firstSuccess).not.toBeNull();
    expect(() => new Date(firstSuccess!).toISOString()).not.toThrow();

    // A later transient failure must not erase the last KNOWN-good timestamp
    // — that is exactly what a status UI needs to show "last seen at ..."
    // through a degraded patch, not null.
    await jest.advanceTimersByTimeAsync(10_000);
    expect(handle.getState()).toBe('degraded');
    expect(handle.getLastSuccessAt()).toBe(firstSuccess);
  });

  it('(Phase 4) records the failure code during a proxy/network outage and recovers when it ends', async () => {
    const heartbeat = jest
      .fn()
      .mockRejectedValueOnce(
        new TransportError('PROXY_UNREACHABLE', 'proxy down', true, true, 'ECONNREFUSED'),
      )
      .mockRejectedValueOnce(new ControlPlaneHttpError(503, null))
      .mockResolvedValue(undefined);
    const log = jest.fn();
    const onAuthFailure = jest.fn();
    const handle = startHeartbeat(fakeClient({ heartbeat }), CRED, '1.0.0', 10, log, onAuthFailure);

    await jest.advanceTimersByTimeAsync(0);
    expect(handle.getState()).toBe('degraded');
    expect(handle.getLastErrorCode()).toBe('PROXY_UNREACHABLE');
    await jest.advanceTimersByTimeAsync(10_000);
    expect(handle.getLastErrorCode()).toBe('HTTP_503');
    await jest.advanceTimersByTimeAsync(10_000);
    expect(handle.getState()).toBe('connected');
    expect(handle.getLastErrorCode()).toBeNull();
    expect(onAuthFailure).not.toHaveBeenCalled();
    expect(log.mock.calls.join('\n')).not.toContain(CRED.deviceToken);
    handle();
  });
});

describe('Phase 3C — de-enrollment (item 8: clean, and item 9: forces a fresh code next time)', () => {
  let stateDir: string;
  beforeEach(() => {
    stateDir = freshStateDir();
    savePersistedCredential(stateDir, CRED);
  });
  afterEach(() => {
    rmSync(stateDir, { recursive: true, force: true });
  });

  it('calls the backend de-enroll and clears the local credential', async () => {
    const client = fakeClient();
    const result = await deenroll(client, CRED, stateDir);
    expect(client.deenroll).toHaveBeenCalledWith(CRED.deviceToken);
    expect(result.backendNotified).toBe(true);
    expect(loadPersistedCredential(stateDir)).toBeNull();
  });

  it('still clears the local credential even if the backend call fails (best-effort local cleanup)', async () => {
    const client = fakeClient({ deenroll: jest.fn().mockRejectedValue(new Error('offline')) });
    const result = await deenroll(client, CRED, stateDir);
    expect(result.backendNotified).toBe(false);
    expect(loadPersistedCredential(stateDir)).toBeNull();
  });

  it('9. after de-enrollment, ensureEnrolled requires a NEW code — the old one is spent and nothing is cached', async () => {
    const client = fakeClient();
    await deenroll(client, CRED, stateDir);
    await expect(
      ensureEnrolled({
        stateDir,
        client,
        enrollmentCode: null,
        platform: 'linux',
        agentVersion: '1.0.0',
        displayName: 'test-device',
        log: () => {},
      }),
    ).rejects.toBeInstanceOf(EnrollmentRequiredError);
  });
});
