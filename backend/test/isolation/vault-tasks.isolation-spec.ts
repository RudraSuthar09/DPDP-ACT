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
import { VaultTasksRepository } from '../../src/modules/vault-tasks/vault-tasks.repository';
import type { TenantDatabaseService } from '../../src/database/database.service';

/**
 * vault_tasks (1737006000000) against a REAL PostgreSQL through the REAL
 * repository SQL: tenant isolation (RLS), the atomic claim, only the claiming
 * device may report an outcome, idempotent queueing, and the table's own
 * CHECKs (a held task needs a reason; a withdrawal needs a purpose).
 */
describe('vault_tasks — withdrawal & erasure queue isolation', () => {
  let pool: Pool;
  const A: TenantFixture = makeFixture(A_MARKER);
  const B: TenantFixture = makeFixture(B_MARKER);
  let deviceA: string;
  let deviceA2: string;

  const repoFor = (tenantId: string) =>
    new VaultTasksRepository({
      withTenant: <T>(fn: (c: PoolClient) => Promise<T>) => asTenant(pool, tenantId, fn),
    } as unknown as TenantDatabaseService);

  async function device(tenantId: string): Promise<string> {
    return asTenant(pool, tenantId, async (c) => {
      const { rows } = await c.query<{ id: string }>(
        `INSERT INTO gateway_devices (public_key, platform, agent_version, display_name) VALUES ('PK', 'windows', '0.1.0', 'GW') RETURNING id`,
      );
      return rows[0]!.id;
    });
  }

  const subject = (ch: string) => ch.repeat(64);
  const erasure = (subjectRef: string, requestTicketId: string | null = null) => ({
    kind: 'ERASURE' as const,
    subjectRef,
    purposeId: null,
    consentEventId: null,
    requestTicketId,
    requestReference: null,
    reason: 'test',
    createdBy: null,
  });
  const result = {
    status: 'COMPLETED' as const,
    holdReason: null,
    retainUntil: null,
    recordsMatched: 1,
    purposesErased: 1,
    purposesHeld: 0,
    filesRemoved: 0,
  };

  beforeAll(async () => {
    pool = getAppPool();
    await seedTenant(pool, A);
    await seedTenant(pool, B);
    deviceA = await device(A.id);
    // One active Gateway per tenant: the "other device" is an id that never claimed.
    deviceA2 = '00000000-0000-4000-8000-0000000000d2';
  });
  afterAll(async () => {
    await pool?.end();
  });

  it("tenant B can neither see nor claim tenant A's task (RLS)", async () => {
    const created = await repoFor(A.id).create(erasure(subject('1')));
    expect(created).not.toBeNull();
    expect(await repoFor(B.id).listForSubject(subject('1'))).toEqual([]);
    const claimedByB = await repoFor(B.id).claimNext(deviceA);
    expect(claimedByB?.id ?? null).not.toBe(created!.id);
  });

  it('claim is atomic and only the claiming device can report the outcome', async () => {
    const created = (await repoFor(A.id).create(erasure(subject('2'))))!;
    // Drain anything earlier tests left, then race two claims for this one task.
    for (
      let r = await repoFor(A.id).claimNext(deviceA);
      r && r.id !== created.id;
      r = await repoFor(A.id).claimNext(deviceA)
    ) {
      await repoFor(A.id).complete(r.id, deviceA, result);
    }
    await repoFor(A.id).fail(created.id, deviceA, 'TEST_RESET');
    const [one, two] = await Promise.all([
      repoFor(A.id).claimNext(deviceA),
      repoFor(A.id).claimNext(deviceA),
    ]);
    expect([one, two].filter((r) => r?.id === created.id)).toHaveLength(1);
    expect(await repoFor(A.id).complete(created.id, deviceA2, result)).toBeNull();
    expect(await repoFor(A.id).complete(created.id, deviceA, result)).toMatchObject({
      status: 'COMPLETED',
      result: { purposesErased: 1 },
    });
    // Done is final: it is never claimed again.
    const again = await repoFor(A.id).claimNext(deviceA);
    expect(again?.id ?? null).not.toBe(created.id);
  });

  it('a failed attempt releases the claim so the task is retried', async () => {
    const created = (await repoFor(A.id).create(erasure(subject('3'))))!;
    let claimed = await repoFor(A.id).claimNext(deviceA);
    while (claimed && claimed.id !== created.id) {
      await repoFor(A.id).complete(claimed.id, deviceA, result);
      claimed = await repoFor(A.id).claimNext(deviceA);
    }
    expect(claimed?.id).toBe(created.id);
    expect(await repoFor(A.id).fail(created.id, deviceA, 'PERMISSION_DENIED')).toMatchObject({
      last_error: 'PERMISSION_DENIED',
      claimed_at: null,
    });
    expect((await repoFor(A.id).claimNext(deviceA))?.id).toBe(created.id);
  });

  it('queueing is idempotent per rights request', async () => {
    const ticket = '00000000-0000-4000-8000-000000000123';
    expect(await repoFor(A.id).create(erasure(subject('4'), ticket))).not.toBeNull();
    expect(await repoFor(A.id).create(erasure(subject('4'), ticket))).toBeNull();
  });

  it('the table refuses a held task without a reason and a withdrawal without a purpose', async () => {
    await expect(
      asTenant(pool, A.id, (c) =>
        c.query(
          `INSERT INTO vault_tasks (kind, subject_ref, status) VALUES ('ERASURE', $1, 'HELD_BY_STATUTORY_LAW')`,
          [subject('5')],
        ),
      ),
    ).rejects.toThrow(/check/i);
    await expect(
      asTenant(pool, A.id, (c) =>
        c.query(`INSERT INTO vault_tasks (kind, subject_ref) VALUES ('WITHDRAWAL', $1)`, [
          subject('6'),
        ]),
      ),
    ).rejects.toThrow(/check/i);
    await expect(
      asTenant(pool, A.id, (c) =>
        c.query(`INSERT INTO vault_tasks (kind, subject_ref) VALUES ('ERASURE', 'not-a-key')`),
      ),
    ).rejects.toThrow(/check/i);
  });
});
