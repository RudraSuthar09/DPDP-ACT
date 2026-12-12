import type { Pool, PoolClient } from 'pg';
import {
  A_MARKER,
  B_MARKER,
  asTenant,
  getAppPool,
  makeFixture,
  seedTenant,
  type TenantFixture,
} from './harness';
import { RegisterDetailsRepository } from '../../src/modules/registers/register-details.repository';
import { VaultPairingRepository } from '../../src/modules/registers/vault-pairing.repository';
import { ProcessorsRepository } from '../../src/modules/processors/processors.repository';
import type { TenantDatabaseService } from '../../src/database/database.service';

/**
 * Migration 1737006100000 against a REAL PostgreSQL through the REAL
 * repository SQL: register_record_details (append-only versions),
 * third_party_processors (per-tenant Vendor IDs, soft remove) and
 * gateway_vault_pairings (single-use, device-bound nonces) — each isolated by
 * RLS, with the tenant-binding trigger refusing another tenant's device.
 */
describe('registers — register details, processors, vault pairings isolation', () => {
  let pool: Pool;
  const A: TenantFixture = makeFixture(A_MARKER);
  const B: TenantFixture = makeFixture(B_MARKER);
  let deviceA: string;
  let deviceB: string;
  let userA: string;

  const db = (tenantId: string) =>
    ({
      withTenant: <T>(fn: (c: PoolClient) => Promise<T>) => asTenant(pool, tenantId, fn),
    }) as unknown as TenantDatabaseService;

  async function device(tenantId: string): Promise<string> {
    return asTenant(pool, tenantId, async (c) => {
      const { rows } = await c.query<{ id: string }>(
        `INSERT INTO gateway_devices (public_key, platform, agent_version, display_name) VALUES ('PK', 'windows', '0.1.0', 'GW') RETURNING id`,
      );
      return rows[0]!.id;
    });
  }

  beforeAll(async () => {
    pool = getAppPool();
    await seedTenant(pool, A);
    await seedTenant(pool, B);
    deviceA = await device(A.id);
    deviceB = await device(B.id);
    userA = await asTenant(pool, A.id, async (c) => {
      const { rows } = await c.query<{ id: string }>(
        `INSERT INTO users (tenant_id, email, full_name, password_hash, role)
         VALUES ($1, $2, 'Reg Owner', 'scrypt$32768$8$1$c2FsdA==$aGFzaA==', 'owner') RETURNING id`,
        [A.id, `reg-${A.id.slice(0, 8)}@a.example`],
      );
      return rows[0]!.id;
    });
  });
  afterAll(async () => {
    await pool?.end();
  });

  it('register details: versions append, current = highest, tenant B sees nothing', async () => {
    const repoA = new RegisterDetailsRepository(db(A.id));
    const repoB = new RegisterDetailsRepository(db(B.id));
    const recordId = 'BR-TEST-1';
    const v1 = await repoA.append({
      register: 'breach',
      recordId,
      fields: { 'Business Unit': `${A_MARKER} BU` },
      reason: null,
      createdBy: null,
    });
    const v2 = await repoA.append({
      register: 'breach',
      recordId,
      fields: { 'Business Unit': 'Ops' },
      reason: 'edit',
      createdBy: null,
    });
    expect([v1.version, v2.version]).toEqual([1, 2]);
    expect((await repoA.current('breach', recordId))?.fields).toEqual({ 'Business Unit': 'Ops' });
    expect((await repoA.currentAll('breach')).get(recordId)?.version).toBe(2);

    expect(await repoB.current('breach', recordId)).toBeNull();
    expect((await repoB.currentAll('breach')).size).toBe(0);
    // B writing the same record id starts its OWN history at version 1.
    expect(
      (
        await repoB.append({
          register: 'breach',
          recordId,
          fields: {},
          reason: null,
          createdBy: null,
        })
      ).version,
    ).toBe(1);
    expect((await repoA.current('breach', recordId))?.version).toBe(2);
  });

  it('register details are append-only: the app role cannot UPDATE a version', async () => {
    await expect(
      asTenant(pool, A.id, (c) =>
        c.query(`UPDATE register_record_details SET fields = '{}'::jsonb`),
      ),
    ).rejects.toThrow(/permission denied/i);
    await expect(
      asTenant(pool, A.id, (c) => c.query(`DELETE FROM register_record_details`)),
    ).rejects.toThrow(/permission denied/i);
  });

  it('processors: Vendor numbers are per tenant; B cannot read or remove A’s processor', async () => {
    const repoA = new ProcessorsRepository(db(A.id));
    const repoB = new ProcessorsRepository(db(B.id));
    const a1 = await repoA.create(null);
    const a2 = await repoA.create(null);
    const b1 = await repoB.create(null);
    expect(a2.vendor_no).toBe(a1.vendor_no + 1);
    expect(b1.vendor_no).toBe(1);
    expect(await repoB.find(a1.id)).toBeNull();
    expect((await repoB.list(true)).map((r) => r.id)).toEqual([b1.id]);
    expect(await repoB.remove(a1.id, 'cross-tenant attempt', userA)).toBeNull();
    expect((await repoA.find(a1.id))?.status).toBe('active');
    await expect(
      asTenant(pool, A.id, (c) => c.query(`DELETE FROM third_party_processors`)),
    ).rejects.toThrow(/permission denied/i);
  });

  it('vault pairings: single-use, bound to device, invisible to another tenant', async () => {
    const repoA = new VaultPairingRepository(db(A.id));
    const repoB = new VaultPairingRepository(db(B.id));
    const expiresAt = new Date(Date.now() + 60_000);
    await repoA.create({
      userId: userA,
      deviceId: deviceA,
      scope: 'record',
      register: null,
      consentRefId: 'CR-ABCDEFGH',
      nonceHash: `h-a-1-${A.id}`,
      expiresAt,
    });

    expect(await repoB.consume(`h-a-1-${A.id}`, deviceA)).toBeNull(); // other tenant
    expect(await repoA.consume(`h-a-1-${A.id}`, deviceB)).toBeNull(); // other device
    expect(await repoA.consume(`h-a-1-${A.id}`, deviceA)).toMatchObject({
      scope: 'record',
      consent_ref_id: 'CR-ABCDEFGH',
    });
    expect(await repoA.consume(`h-a-1-${A.id}`, deviceA)).toBeNull(); // single use

    await repoA.create({
      userId: userA,
      deviceId: deviceA,
      scope: 'names',
      register: null,
      consentRefId: null,
      nonceHash: `h-a-2-${A.id}`,
      expiresAt: new Date(Date.now() - 1000),
    });
    expect(await repoA.consume(`h-a-2-${A.id}`, deviceA)).toBeNull(); // expired
  });

  it('register workbook nonces: carry their register, single-use, device- and tenant-bound', async () => {
    const repoA = new VaultPairingRepository(db(A.id));
    const repoB = new VaultPairingRepository(db(B.id));
    const expiresAt = new Date(Date.now() + 60_000);
    await repoA.create({
      userId: userA,
      deviceId: deviceA,
      scope: 'register-write',
      register: 'breach',
      consentRefId: null,
      nonceHash: `h-r-1-${A.id}`,
      expiresAt,
    });
    expect(await repoB.consume(`h-r-1-${A.id}`, deviceA)).toBeNull(); // other tenant
    expect(await repoA.consume(`h-r-1-${A.id}`, deviceB)).toBeNull(); // other device
    expect(await repoA.consume(`h-r-1-${A.id}`, deviceA)).toMatchObject({
      scope: 'register-write',
      register: 'breach',
    });
    expect(await repoA.consume(`h-r-1-${A.id}`, deviceA)).toBeNull(); // single use

    // A register scope must name its register; a consent scope must not.
    await expect(
      repoA.create({
        userId: userA,
        deviceId: deviceA,
        scope: 'register-read',
        register: null,
        consentRefId: null,
        nonceHash: `h-r-2-${A.id}`,
        expiresAt,
      }),
    ).rejects.toThrow(/check constraint/i);
    await expect(
      repoA.create({
        userId: userA,
        deviceId: deviceA,
        scope: 'names',
        register: 'consent',
        consentRefId: null,
        nonceHash: `h-r-3-${A.id}`,
        expiresAt,
      }),
    ).rejects.toThrow(/check constraint/i);
    await expect(
      repoA.create({
        userId: userA,
        deviceId: deviceA,
        scope: 'register-read',
        register: 'payroll',
        consentRefId: null,
        nonceHash: `h-r-4-${A.id}`,
        expiresAt,
      }),
    ).rejects.toThrow(/check constraint/i);
  });

  it('processors: an imported Vendor ID is unique per tenant only, never shared across tenants', async () => {
    const repoA = new ProcessorsRepository(db(A.id));
    const repoB = new ProcessorsRepository(db(B.id));
    const a = await repoA.create(null, { vendorCode: 'ACME-01' });
    const b = await repoB.create(null, { vendorCode: 'ACME-01' });
    expect(a.vendor_code).toBe('ACME-01');
    expect(b.vendor_code).toBe('ACME-01');
    await expect(repoA.create(null, { vendorCode: 'acme-01' })).rejects.toThrow(/duplicate key/i);
    expect((await repoB.list(true)).some((r) => r.id === a.id)).toBe(false);
    // An imported VND-number is used as the number when it is free ...
    const n = await repoA.create(null, { vendorNo: 900 });
    expect(n.vendor_no).toBe(900);
    expect(n.vendor_code).toBeNull();
    // ... and a taken one falls back to the next number (never a clash).
    const again = await repoA.create(null, { vendorNo: 900 });
    expect(again.vendor_no).toBe(901);
    await expect(repoA.create(null, { vendorCode: 'bad code!' })).rejects.toThrow(
      /check constraint/i,
    );
  });

  it("vault pairings: the trigger refuses another tenant's device", async () => {
    await expect(
      new VaultPairingRepository(db(A.id)).create({
        userId: userA,
        deviceId: deviceB,
        scope: 'names',
        register: null,
        consentRefId: null,
        nonceHash: `h-x-${A.id}`,
        expiresAt: new Date(Date.now() + 60_000),
      }),
    ).rejects.toThrow(/does not belong to this tenant|foreign key/i);
  });
});
