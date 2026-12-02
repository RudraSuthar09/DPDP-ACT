import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { VaultSubmissionRecord } from '@dpdp/shared';
import type { ClaimedSubmission, GatewayControlPlaneClient } from '../enrollment';
import { ensureVaultLayout } from '../vault/vault-store';
import { startDeliveryPoller } from './poller';

/** Polls a real condition with real timers — for the tests that do real
 *  fs/promises I/O, which fake timers cannot advance. */
async function waitUntil(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitUntil: condition never became true');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const NOTICE = '11111111-1111-4111-8111-111111111111';

function record(ref = 'CR-ABCD2345'): VaultSubmissionRecord {
  return {
    format: 'dpdp-vault-submission',
    version: 1,
    consentRefId: ref,
    subjectKey: 'a'.repeat(64),
    contact: 'test@example.com',
    localReference: null,
    captureChannel: 'WEB_LINK',
    language: 'en',
    submittedAt: '2026-12-01T10:00:00.000Z',
    form: { id: 'form-1', name: 'Check-in' },
    businessName: 'Hill Inn',
    contacts: { dpo: null, grievanceOfficer: null },
    purposes: [
      {
        purposeId: 'p1',
        purposeKey: 'stay_billing',
        label: 'Stay',
        legalBasis: 'STATUTORY_OR_SERVICE',
        granted: null,
        consentEventId: null,
        noticeVersionId: NOTICE,
        noticeText: 'Guest register.',
        retentionMonths: 72,
        statutoryHoldReason: 'Required by law.',
        fields: [{ fieldId: 'f1', label: 'Email', textValue: 'test@example.com' }],
      },
    ],
  } as VaultSubmissionRecord;
}

const READY = (r = record()): Extract<ClaimedSubmission, { ready: true }> => ({
  ready: true,
  target: 'vault',
  deliveryId: 'delivery-1',
  record: r,
});

function fakeClient(overrides: Partial<GatewayControlPlaneClient> = {}): GatewayControlPlaneClient {
  return {
    enroll: jest.fn(),
    heartbeat: jest.fn(),
    refreshSession: jest.fn(),
    deenroll: jest.fn(),
    redeemPairing: jest.fn(),
    redeemStoragePairing: jest.fn(),
    listPendingSubmissions: jest.fn(),
    claimSubmission: jest.fn().mockResolvedValue({ ready: false, reason: 'NOTHING_PENDING' }),
    ackSubmission: jest.fn().mockResolvedValue({ ok: true }),
    failSubmission: jest.fn().mockResolvedValue({ ok: true }),
    claimVaultTask: jest.fn().mockResolvedValue({ ready: false }),
    completeVaultTask: jest.fn().mockResolvedValue({ ok: true }),
    failVaultTask: jest.fn().mockResolvedValue({ ok: true }),
    ...overrides,
  } as GatewayControlPlaneClient;
}

describe('delivery poller — vault delivery, overlap safety and lifecycle', () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'dpdp-delivery-test-'));
  });
  afterEach(() => {
    jest.useRealTimers();
    rmSync(root, { recursive: true, force: true });
  });

  it('claims (reporting a vault), writes into the vault, and acks — runs once immediately', async () => {
    await ensureVaultLayout(root);
    const client = fakeClient({
      claimSubmission: jest
        .fn()
        .mockResolvedValueOnce(READY())
        .mockResolvedValue({ ready: false, reason: 'NOTHING_PENDING' }),
    });
    const stop = startDeliveryPoller({
      client,
      deviceToken: 'device-token',
      pollIntervalSeconds: 60,
      vaultRoot: root,
      log: () => {},
    });
    await waitUntil(() => (client.ackSubmission as jest.Mock).mock.calls.length > 0);
    expect(client.claimSubmission).toHaveBeenCalledWith('device-token', { vault: true });
    expect(client.ackSubmission).toHaveBeenCalledWith('device-token', 'delivery-1');
    const receipt = path.join(root, '01_consent_records', 'receipts', 'CR-ABCD2345.json');
    expect(existsSync(receipt)).toBe(true);
    expect(JSON.parse(readFileSync(receipt, 'utf8'))).toMatchObject({
      consentRefId: 'CR-ABCD2345',
    });
    stop();
  });

  it('no vault folder set: claims nothing at all', async () => {
    jest.useFakeTimers();
    const client = fakeClient();
    const logs: string[] = [];
    const stop = startDeliveryPoller({
      client,
      deviceToken: 'device-token',
      pollIntervalSeconds: 5,
      vaultRoot: null,
      log: (l) => logs.push(l),
    });
    await jest.advanceTimersByTimeAsync(20_000);
    expect(client.claimSubmission).not.toHaveBeenCalled();
    expect(logs.filter((l) => l.includes('No vault folder'))).toHaveLength(1); // warned once, not every tick
    stop();
  });

  it('never overlaps: a slow claim is not joined by a second concurrent tick', async () => {
    jest.useFakeTimers();
    let resolveClaim: ((v: ClaimedSubmission) => void) | undefined;
    const claimSubmission = jest.fn(
      () =>
        new Promise<ClaimedSubmission>((resolve) => {
          resolveClaim = resolve;
        }),
    );
    const client = fakeClient({ claimSubmission });
    const stop = startDeliveryPoller({
      client,
      deviceToken: 'device-token',
      pollIntervalSeconds: 5,
      vaultRoot: root,
      log: () => {},
    });
    await jest.advanceTimersByTimeAsync(0);
    expect(claimSubmission).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(20_000);
    expect(claimSubmission).toHaveBeenCalledTimes(1);
    resolveClaim?.({ ready: false, reason: 'NOTHING_PENDING' });
    await jest.advanceTimersByTimeAsync(5_000);
    expect(claimSubmission).toHaveBeenCalledTimes(2);
    stop();
  });

  it('a record the vault refuses is failed with a fixed code — never a field value or a path', async () => {
    await ensureVaultLayout(root);
    const bad = { ...record(), consentRefId: '../escape' } as VaultSubmissionRecord;
    const client = fakeClient({
      claimSubmission: jest
        .fn()
        .mockResolvedValueOnce(READY(bad))
        .mockResolvedValue({ ready: false, reason: 'NOTHING_PENDING' }),
    });
    const stop = startDeliveryPoller({
      client,
      deviceToken: 'device-token',
      pollIntervalSeconds: 60,
      vaultRoot: root,
      log: () => {},
    });
    await waitUntil(() => (client.failSubmission as jest.Mock).mock.calls.length > 0);
    const [deviceToken, deliveryId, reason] = (client.failSubmission as jest.Mock).mock.calls[0];
    expect(deviceToken).toBe('device-token');
    expect(deliveryId).toBe('delivery-1');
    expect(reason).toBe('VAULT_RECORD_REF');
    expect(client.ackSubmission).not.toHaveBeenCalled();
    stop();
  });

  it('stop() prevents any further ticks', async () => {
    jest.useFakeTimers();
    const client = fakeClient();
    const stop = startDeliveryPoller({
      client,
      deviceToken: 'device-token',
      pollIntervalSeconds: 5,
      vaultRoot: root,
      log: () => {},
    });
    await jest.advanceTimersByTimeAsync(0);
    const callsBeforeStop = (client.claimSubmission as jest.Mock).mock.calls.length;
    stop();
    await jest.advanceTimersByTimeAsync(30_000);
    expect((client.claimSubmission as jest.Mock).mock.calls.length).toBe(callsBeforeStop);
  });
});
