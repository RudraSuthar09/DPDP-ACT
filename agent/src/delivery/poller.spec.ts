import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { VaultSubmissionRecord } from '@dpdp/shared';
import type { ClaimedSubmission, GatewayControlPlaneClient } from '../enrollment';
import * as XLSX from 'xlsx';
import { randomBytes } from 'node:crypto';
import { backupKeyFrom, setBackupKey } from '../vault/backup-crypto';
import { workbookPath } from '../vault/consent-workbook';
import { ensureVaultLayout } from '../vault/vault-store';
import { writeVaultSubmission } from '../vault/vault-submission';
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
    // Acknowledged only once the answers are in Consent_Register.xlsx.
    expect(existsSync(workbookPath(root))).toBe(true);
    const wb = XLSX.read(readFileSync(workbookPath(root)));
    const subs = XLSX.utils.sheet_to_json<Record<string, string>>(wb.Sheets['Submissions']!);
    expect(subs.map((r) => r['Consent ID'])).toEqual(['CR-ABCD2345']);
    stop();
  });

  it('stop() (service stop / software update) waits for the in-flight delivery to finish its vault write and ack', async () => {
    await ensureVaultLayout(root);
    let releaseClaim!: () => void;
    const claimGate = new Promise<void>((resolve) => {
      releaseClaim = resolve;
    });
    const client = fakeClient({
      claimSubmission: jest
        .fn()
        .mockImplementationOnce(async () => {
          await claimGate;
          return READY();
        })
        .mockResolvedValue({ ready: false, reason: 'NOTHING_PENDING' }),
    });
    const stop = startDeliveryPoller({
      client,
      deviceToken: 't',
      pollIntervalSeconds: 60,
      vaultRoot: root,
      log: () => {},
    });
    await waitUntil(() => (client.claimSubmission as jest.Mock).mock.calls.length > 0);
    let drained = false;
    const done = stop().then(() => {
      drained = true;
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(drained).toBe(false); // still writing
    releaseClaim();
    await done;
    expect(client.ackSubmission).toHaveBeenCalledWith('t', 'delivery-1');
    expect(existsSync(workbookPath(root))).toBe(true);
    // Stopped: no further tick is scheduled.
    const calls = (client.claimSubmission as jest.Mock).mock.calls.length;
    await new Promise((r) => setTimeout(r, 100));
    expect((client.claimSubmission as jest.Mock).mock.calls.length).toBe(calls);
    // Idle stop resolves at once.
    await expect(stop()).resolves.toBeUndefined();
  });

  (process.platform === 'win32' ? it : it.skip)(
    'while Consent_Register.xlsx is open in another program NOTHING is claimed (no attempt used); it resumes when closed',
    async () => {
      await writeVaultSubmission(root, record('CR-ABCD2346'));
      const ps = spawn(
        'powershell.exe',
        [
          '-NoProfile',
          '-Command',
          `$f=[System.IO.File]::Open('${workbookPath(root).replace(/'/g, "''")}','Open','ReadWrite','None'); Write-Output locked; Start-Sleep -Seconds 30; $f.Close()`,
        ],
        { stdio: ['ignore', 'pipe', 'inherit'] },
      );
      await new Promise<void>((resolve) =>
        ps.stdout!.on('data', (b: Buffer) => b.toString().includes('locked') && resolve()),
      );
      const logs: string[] = [];
      const client = fakeClient({
        claimSubmission: jest
          .fn()
          .mockResolvedValueOnce(READY())
          .mockResolvedValue({ ready: false, reason: 'NOTHING_PENDING' }),
      });
      const stop = startDeliveryPoller({
        client,
        deviceToken: 't',
        pollIntervalSeconds: 2,
        vaultRoot: root,
        log: (l) => logs.push(l),
      });
      try {
        await waitUntil(() => logs.some((l) => l.includes('is open in another program')));
        expect(client.claimSubmission).not.toHaveBeenCalled();
        expect(client.claimVaultTask).not.toHaveBeenCalled();
        expect(client.failSubmission).not.toHaveBeenCalled();
      } finally {
        ps.kill();
        await new Promise((r) => ps.on('exit', r));
      }
      await waitUntil(() => (client.ackSubmission as jest.Mock).mock.calls.length > 0, 10_000);
      expect(logs.some((l) => l.includes('available again'))).toBe(true);
      stop();
    },
    40_000,
  );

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

  it('no vault backup key: claims nothing (no submission or task can be acknowledged)', async () => {
    jest.useFakeTimers();
    const client = fakeClient();
    const logs: string[] = [];
    setBackupKey(null);
    try {
      const stop = startDeliveryPoller({
        client,
        deviceToken: 't',
        pollIntervalSeconds: 5,
        vaultRoot: root,
        log: (l) => logs.push(l),
      });
      await jest.advanceTimersByTimeAsync(20_000);
      expect(client.claimSubmission).not.toHaveBeenCalled();
      expect(client.claimVaultTask).not.toHaveBeenCalled();
      expect(logs.filter((l) => l.includes('backup key is not available'))).toHaveLength(1);
      stop();
    } finally {
      setBackupKey(backupKeyFrom(randomBytes(32)));
    }
  });

  it('never overlaps: a slow claim is not joined by a second concurrent tick', async () => {
    // setImmediate stays real so the workbook lock check's real file I/O can complete.
    jest.useFakeTimers({ doNotFake: ['setImmediate'] });
    // Spins the real event loop (Date is faked, so count turns, not time).
    const flushIo = async (until: () => boolean) => {
      for (let i = 0; i < 20000 && !until(); i += 1) await new Promise((r) => setImmediate(r));
    };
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
    const calls = () => claimSubmission.mock.calls.length;
    await jest.advanceTimersByTimeAsync(0);
    await flushIo(() => calls() >= 1);
    expect(claimSubmission).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(20_000);
    await flushIo(() => calls() >= 2); // must time out: no second, overlapping tick
    expect(claimSubmission).toHaveBeenCalledTimes(1);
    resolveClaim?.({ ready: false, reason: 'NOTHING_PENDING' });
    // Let the rest of the tick (vault tasks) settle and the next tick be scheduled.
    for (let i = 0; i < 50; i += 1) await new Promise((r) => setImmediate(r));
    await jest.advanceTimersByTimeAsync(5_000);
    await flushIo(() => calls() >= 2);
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
