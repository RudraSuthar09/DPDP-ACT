import { randomBytes, randomUUID } from 'node:crypto';
import type { ConfigService } from '@nestjs/config';
import type { VaultSubmissionRecord } from '@dpdp/shared';
import { SubmissionDeliveryCipher } from './submission-delivery-crypto';
import {
  SubmissionDeliveryService,
  enterpriseCopyFilename,
  vaultAad,
} from './submission-delivery.service';
import type {
  ClaimableFilter,
  SubmissionDeliveryRepository,
  SubmissionDeliveryRow,
} from './submission-delivery.repository';
import { parseClaimInput } from './submission-delivery.dto';

/**
 * The submission delivery queue, vault-only: a submission is staged as one
 * encrypted VaultSubmissionRecord and handed only to a Gateway that reports a
 * vault. In-memory fakes mirror the repository's SQL semantics (claimable
 * statuses, attempt counting + the 10-attempt cap, payload nulled on
 * delivery); the cipher is the real one.
 */

const DEVICE = '11111111-1111-4111-8111-111111111111';
const OTHER_DEVICE = '22222222-2222-4222-8222-222222222222';
const EMAIL = '44444444-4444-4444-8444-444444444444';
const PHONE = '55555555-5555-4555-8555-555555555555';

class FakeDeliveryRepo {
  rows: SubmissionDeliveryRow[] = [];
  async create(i: {
    submissionId: string;
    formId: string;
    ciphertext: Buffer;
    iv: Buffer;
    authTag: Buffer;
    payloadFormat?: 'central' | 'vault';
  }) {
    const row: SubmissionDeliveryRow = {
      id: randomUUID(),
      tenant_id: 't',
      submission_id: i.submissionId,
      form_id: i.formId,
      status: 'pending',
      payload_ciphertext: i.ciphertext,
      payload_iv: i.iv,
      payload_auth_tag: i.authTag,
      claimed_by_device_id: null,
      attempt_count: 0,
      claimed_at: null,
      delivered_at: null,
      failed_at: null,
      last_error: null,
      target_storage_root_id: null,
      payload_format: i.payloadFormat ?? 'central',
      created_at: new Date(Date.now() + this.rows.length),
      updated_at: new Date(),
    };
    this.rows.push(row);
    return row;
  }
  private claimable = (r: SubmissionDeliveryRow) => r.status === 'pending';
  async listClaimable(limit: number) {
    return this.rows
      .filter(this.claimable)
      .filter((r) => r.payload_format === 'vault')
      .slice(0, limit);
  }
  async listClaimableFor(limit: number, f: ClaimableFilter) {
    return this.rows
      .filter(this.claimable)
      .filter((r) => r.payload_format === 'vault' && f.vault)
      .slice(0, limit);
  }
  async claim(id: string, deviceId: string) {
    const r = this.rows.find((x) => x.id === id && this.claimable(x));
    if (!r) return null;
    Object.assign(r, {
      status: 'delivering',
      claimed_by_device_id: deviceId,
      attempt_count: r.attempt_count + 1,
    });
    return r;
  }
  async findClaimedByDevice(id: string, deviceId: string) {
    return (
      this.rows.find(
        (r) => r.id === id && r.claimed_by_device_id === deviceId && r.status === 'delivering',
      ) ?? null
    );
  }
  async markDelivered(id: string) {
    const r = this.rows.find((x) => x.id === id && x.status === 'delivering');
    if (!r) return null;
    Object.assign(r, {
      status: 'delivered',
      payload_ciphertext: null,
      payload_iv: null,
      payload_auth_tag: null,
    });
    return r;
  }
  async markFailed(id: string, error: string) {
    const r = this.rows.find((x) => x.id === id && x.status === 'delivering');
    if (!r) return null;
    Object.assign(r, { status: r.attempt_count >= 10 ? 'failed' : 'pending', last_error: error });
    return r;
  }
  async purgeExpiredFailedPayloads() {
    let n = 0;
    for (const r of this.rows) {
      if (
        r.status === 'failed' &&
        r.payload_ciphertext &&
        r.failed_at &&
        r.failed_at.getTime() < Date.now() - 30 * 86_400_000
      ) {
        Object.assign(r, { payload_ciphertext: null, payload_iv: null, payload_auth_tag: null });
        n += 1;
      }
    }
    return n;
  }
  async latestStatusForSubmissions(ids: string[]) {
    return this.rows.filter((r) => ids.includes(r.submission_id));
  }
}

const cipher = new SubmissionDeliveryCipher({
  get: () => randomBytes(32).toString('base64'),
} as unknown as ConfigService);

function setup() {
  const repo = new FakeDeliveryRepo();
  const svc = new SubmissionDeliveryService(
    repo as unknown as SubmissionDeliveryRepository,
    cipher,
  );
  return { repo, svc };
}

const record = (ref = 'CR-ABCD2345'): VaultSubmissionRecord =>
  ({
    format: 'dpdp-vault-submission',
    version: 1,
    consentRefId: ref,
    subjectKey: 'subject-ref',
    contact: 'asha@example.com',
    localReference: null,
    captureChannel: 'WEB_LINK',
    language: 'en',
    submittedAt: '2026-12-01T10:00:00.000Z',
    form: { id: 'form-1', name: 'Check-in' },
    businessName: 'Hill Inn',
    contacts: { dpo: null, grievanceOfficer: null },
    purposes: [],
  }) as unknown as VaultSubmissionRecord;

describe('vault delivery', () => {
  it('stages the record ENCRYPTED (no plaintext in the row)', async () => {
    const { repo, svc } = setup();
    expect(await svc.stageVaultRecord('sub-1', 'form-1', record())).toBe(true);
    expect(repo.rows).toHaveLength(1);
    expect(repo.rows[0]!.payload_format).toBe('vault');
    expect(repo.rows[0]!.payload_ciphertext!.toString('utf8')).not.toContain('asha@example.com');
  });

  it('a device that reports a vault receives the decrypted record; ack nulls the payload', async () => {
    const { repo, svc } = setup();
    await svc.stageVaultRecord('sub-1', 'form-1', record());
    const c = await svc.claim(DEVICE, { vault: true });
    expect(c).toMatchObject({
      ready: true,
      target: 'vault',
      record: { consentRefId: 'CR-ABCD2345', contact: 'asha@example.com' },
    });
    const id = (c as { deliveryId: string }).deliveryId;
    expect(await svc.ack(id, OTHER_DEVICE)).toBe(false); // only the claiming device
    expect(await svc.ack(id, DEVICE)).toBe(true);
    expect(repo.rows[0]).toMatchObject({
      status: 'delivered',
      payload_ciphertext: null,
      payload_iv: null,
      payload_auth_tag: null,
    });
    expect((await svc.latestStatuses(['sub-1'])).get('sub-1')).toEqual([
      { target: null, status: 'delivered', attemptCount: 1 },
    ]);
  });

  it('a device without a vault is never handed a record; it is told the vault is not configured', async () => {
    const { svc } = setup();
    expect(await svc.claim(DEVICE, { vault: false })).toEqual({
      ready: false,
      reason: 'NOTHING_PENDING',
    });
    await svc.stageVaultRecord('sub-1', 'form-1', record());
    expect(await svc.claim(DEVICE, { vault: false })).toEqual({
      ready: false,
      reason: 'NOT_CONFIGURED',
    });
    expect(await svc.claim(DEVICE)).toEqual({ ready: false, reason: 'NOT_CONFIGURED' }); // older agent, empty body
  });

  it('rows left over from the retired Central/Enterprise copy paths are never offered', async () => {
    const { repo, svc } = setup();
    await repo.create({
      submissionId: 'old',
      formId: 'f',
      ciphertext: Buffer.from('x'),
      iv: Buffer.alloc(12),
      authTag: Buffer.alloc(16),
    });
    expect(await svc.claim(DEVICE, { vault: true })).toEqual({
      ready: false,
      reason: 'NOTHING_PENDING',
    });
    expect(await svc.listPending()).toEqual([]);
  });

  it('a failed write goes back to pending and is re-offered with the same record', async () => {
    const { svc } = setup();
    await svc.stageVaultRecord('sub-1', 'form-1', record());
    const first = (await svc.claim(DEVICE, { vault: true })) as { deliveryId: string };
    expect(await svc.fail(first.deliveryId, DEVICE, 'VAULT_NOT_WRITABLE')).toBe(true);
    const again = await svc.claim(DEVICE, { vault: true });
    expect(again).toMatchObject({
      ready: true,
      deliveryId: first.deliveryId,
      record: { consentRefId: 'CR-ABCD2345' },
    });
  });

  it('a vault ciphertext is bound to its submission (AAD)', async () => {
    const { repo } = setup();
    const svc = new SubmissionDeliveryService(
      repo as unknown as SubmissionDeliveryRepository,
      cipher,
    );
    await svc.stageVaultRecord('sub-1', 'form-1', record());
    const row = repo.rows[0]!;
    expect(() =>
      cipher.decrypt(
        row.payload_ciphertext!,
        row.payload_iv!,
        row.payload_auth_tag!,
        vaultAad('sub-2'),
      ),
    ).toThrow();
    expect(() =>
      cipher.decrypt(row.payload_ciphertext!, row.payload_iv!, row.payload_auth_tag!, 'sub-1'),
    ).toThrow();
  });

  it('retention: a FAILED payload is nulled 30 days after it failed (on the next Gateway poll); newer ones are kept', async () => {
    const { repo, svc } = setup();
    await svc.stageVaultRecord('sub-old', 'form-1', record());
    await svc.stageVaultRecord('sub-new', 'form-1', record());
    const [old, recent] = repo.rows;
    Object.assign(old!, { status: 'failed', failed_at: new Date(Date.now() - 31 * 86_400_000) });
    Object.assign(recent!, { status: 'failed', failed_at: new Date(Date.now() - 2 * 86_400_000) });
    await svc.claim(DEVICE, { vault: true });
    expect(old).toMatchObject({
      status: 'failed',
      payload_ciphertext: null,
      payload_iv: null,
      payload_auth_tag: null,
    });
    expect(recent!.payload_ciphertext).not.toBeNull();
  });

  it('the claim body: only `vault: true` turns vault delivery on; anything else is ignored', () => {
    expect(parseClaimInput({ vault: true })).toEqual({ vault: true });
    expect(parseClaimInput({})).toEqual({ vault: false });
    expect(parseClaimInput({ vault: 'yes', central: true, storageRootIds: ['x'] })).toEqual({
      vault: false,
    });
    expect(parseClaimInput('nope')).toEqual({ vault: false });
  });
});

describe('enterpriseCopyFilename — unique per submission + field, stable across retries, Gateway-safe', () => {
  const sub = '33333333-3333-4333-8333-333333333333';
  it('a new submission never reuses an earlier name; the same submission+field always does', () => {
    const a = enterpriseCopyFilename({
      submissionId: sub,
      fieldId: EMAIL,
      label: 'Email',
      originalFilename: null,
    });
    expect(
      enterpriseCopyFilename({
        submissionId: sub,
        fieldId: EMAIL,
        label: 'Email',
        originalFilename: null,
      }),
    ).toBe(a);
    expect(
      enterpriseCopyFilename({
        submissionId: randomUUID(),
        fieldId: EMAIL,
        label: 'Email',
        originalFilename: null,
      }),
    ).not.toBe(a);
    expect(
      enterpriseCopyFilename({
        submissionId: sub,
        fieldId: PHONE,
        label: 'Email',
        originalFilename: null,
      }),
    ).not.toBe(a); // duplicate labels
  });
  it('no path characters, bounded length, unusual extensions dropped', () => {
    const n = enterpriseCopyFilename({
      submissionId: sub,
      fieldId: EMAIL,
      label: '../..\\x:y*'.repeat(30),
      originalFilename: 'a.b.c/evil.EXE',
    });
    expect(n).not.toMatch(/[\\/:*?"<>|]/);
    expect(n.length).toBeLessThanOrEqual(200);
    expect(
      enterpriseCopyFilename({
        submissionId: sub,
        fieldId: EMAIL,
        label: 'Doc',
        originalFilename: 'scan.tar.gz?x',
      }),
    ).toBe(`Doc - ${sub} - ${EMAIL}`);
  });
});
