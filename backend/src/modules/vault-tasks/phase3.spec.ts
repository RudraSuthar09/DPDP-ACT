import { BadRequestException } from '@nestjs/common';
import { BREACH_GATES } from '@dpdp/shared';
import { parseTaskError, parseTaskResult } from './vault-tasks.dto';
import { VaultTasksService } from './vault-tasks.service';
import { DeadlinePolicyService } from '../deadlines/deadline-policy.service';
import { dprPolicySeeds } from '../dprequest/dprequest-deadlines';
import { BREACH_POLICY_SEEDS } from '../breach/breach-deadlines';
import { DEFAULT_SLA_POLICIES } from '../request/request-sla-policy';
import { renderTemplate } from '../breach/breach-templates';

const DAY = 86400;
const HOUR = 3600;

describe('vault task results from the Gateway', () => {
  const ok = {
    status: 'COMPLETED',
    recordsMatched: 2,
    purposesErased: 2,
    purposesHeld: 0,
    filesRemoved: 1,
  };

  it('accepts a completed result and drops hold fields from it', () => {
    expect(parseTaskResult({ ...ok, holdReason: 'x', retainUntil: '2030-01-01' })).toEqual({
      ...ok,
      holdReason: null,
      retainUntil: null,
    });
  });

  it('a held result needs a reason; the date must be YYYY-MM-DD', () => {
    expect(() => parseTaskResult({ ...ok, status: 'HELD_BY_STATUTORY_LAW' })).toThrow(
      BadRequestException,
    );
    expect(
      parseTaskResult({
        ...ok,
        status: 'HELD_BY_STATUTORY_LAW',
        holdReason: 'GST law',
        retainUntil: 'soon',
      }),
    ).toMatchObject({
      status: 'HELD_BY_STATUTORY_LAW',
      holdReason: 'GST law',
      retainUntil: null,
    });
  });

  it('refuses PENDING or anything else as a reported status, and non-count numbers', () => {
    expect(() => parseTaskResult({ ...ok, status: 'PENDING' })).toThrow(BadRequestException);
    expect(() => parseTaskResult({ ...ok, filesRemoved: -1 })).toThrow(BadRequestException);
    expect(() => parseTaskResult({ ...ok, recordsMatched: 1.5 })).toThrow(BadRequestException);
  });

  it('a failure is a fixed code only — free text (which could carry a path) becomes TASK_FAILED', () => {
    expect(parseTaskError({ error: 'PERMISSION_DENIED' })).toBe('PERMISSION_DENIED');
    expect(parseTaskError({ error: 'EACCES: C:\\DPDP_Vault\\x' })).toBe('TASK_FAILED');
  });
});

describe('VaultTasksService hands the Gateway pseudonymous ids only', () => {
  it('claim maps the row to a task without reason, creator or any value', async () => {
    const row = {
      id: 't1',
      kind: 'ERASURE',
      subject_ref: 'a'.repeat(64),
      purpose_id: null,
      consent_event_id: null,
      request_ticket_id: 'tk',
      request_reference: 'DPR-1',
      reason: 'asked at desk',
      status: 'PENDING',
      hold_reason: null,
      retain_until: null,
      result: null,
      claimed_by_device_id: 'd',
      claimed_at: new Date(),
      attempt_count: 1,
      last_error: null,
      completed_at: null,
      created_at: new Date('2026-12-01T00:00:00Z'),
    };
    const svc = new VaultTasksService({ claimNext: async () => row } as never);
    await expect(svc.claim('d')).resolves.toEqual({
      ready: true,
      task: {
        id: 't1',
        kind: 'ERASURE',
        subjectKey: 'a'.repeat(64),
        purposeId: null,
        consentEventId: null,
        requestReference: 'DPR-1',
        requestedAt: '2026-12-01T00:00:00.000Z',
      },
    });
  });

  it('queueing twice for the same request is idempotent (the repository ignores the duplicate)', async () => {
    const svc = new VaultTasksService({ create: async () => null } as never);
    await expect(
      svc.queueErasure({
        subjectRef: 'a'.repeat(64),
        requestTicketId: 'tk',
        requestReference: null,
        reason: null,
        createdBy: null,
      }),
    ).resolves.toBeNull();
  });
});

describe('deadlines: 90-day rights and grievances, withdrawal stays 7 days', () => {
  it('rights seeds are 90 days, withdrawal 7', () => {
    const seeds = Object.fromEntries(
      dprPolicySeeds().map((s) => [s.policyKey, s.slaSeconds / DAY]),
    );
    expect(seeds).toEqual({
      'dprequest:access': 90,
      'dprequest:correction': 90,
      'dprequest:erasure': 90,
      'dprequest:nomination': 90,
      'dprequest:portability': 90,
      'dprequest:withdraw_consent': 7,
    });
  });

  it('the platform floor for grievances and requests is 90 days', () => {
    expect(DEFAULT_SLA_POLICIES.grievance.slaSeconds).toBe(90 * DAY);
    expect(DEFAULT_SLA_POLICIES.dprequest.slaSeconds).toBe(90 * DAY);
  });

  function policyService(current: { sla_seconds: number; created_by: string | null } | null) {
    const inserted: Array<{ policyKey: string; slaSeconds: number }> = [];
    const repo = {
      findEffective: async () => current,
      insertVersion: async (_c: unknown, input: { policyKey: string; slaSeconds: number }) => {
        inserted.push(input);
        return input;
      },
    };
    const db = { withTenant: (fn: (c: unknown) => unknown) => fn({}) };
    return {
      svc: new DeadlinePolicyService(db as never, repo as never, {} as never, {} as never),
      inserted,
    };
  }
  const erasureSeed = dprPolicySeeds().filter((s) => s.policyKey === 'dprequest:erasure');

  it('an untouched 30-day PLATFORM seed is upgraded to 90 days', async () => {
    const { svc, inserted } = policyService({ sla_seconds: 30 * DAY, created_by: null });
    await expect(svc.ensureSeeded('dprequest', erasureSeed)).resolves.toBe(1);
    expect(inserted).toEqual([
      expect.objectContaining({ policyKey: 'dprequest:erasure', slaSeconds: 90 * DAY }),
    ]);
  });

  it('a deadline a PERSON set is never overridden, even if it is 30 days', async () => {
    const { svc, inserted } = policyService({ sla_seconds: 30 * DAY, created_by: 'user-1' });
    await expect(svc.ensureSeeded('dprequest', erasureSeed)).resolves.toBe(0);
    expect(inserted).toEqual([]);
  });

  it('a platform seed at some other value is left alone too', async () => {
    const { svc, inserted } = policyService({ sla_seconds: 45 * DAY, created_by: null });
    await svc.ensureSeeded('dprequest', erasureSeed);
    expect(inserted).toEqual([]);
  });
});

describe('breach: immediate initial intimation before the 72-hour report', () => {
  it('the gate comes straight after acknowledge, and the detailed report keeps 72 hours', () => {
    expect(BREACH_GATES.slice(0, 3)).toEqual(['acknowledge', 'initial_intimation', 'assess']);
    const secs = Object.fromEntries(
      BREACH_POLICY_SEEDS.map((s) => [s.policyKey, s.slaSeconds / HOUR]),
    );
    expect(secs['breach:initial_intimation']).toBe(6);
    expect(secs['breach:notify_data_principals']).toBe(24);
    expect(secs['breach:notify_board']).toBe(72);
    // The old 72-hour Data Principal seed is upgraded, nothing else.
    expect(
      BREACH_POLICY_SEEDS.find((s) => s.policyKey === 'breach:notify_data_principals')!
        .supersedesSeconds,
    ).toEqual([72 * HOUR]);
  });

  it('the initial intimation template asks only for what is known now and promises the 72-hour report', () => {
    const t = renderTemplate('board_initial_intimation', {
      organisationName: 'Hill Inn',
      incident: {
        id: 'i',
        referenceCode: 'BR-1',
        title: 't',
        whatHappened: 'A laptop with the guest register was stolen.',
        discoveredAt: '2026-12-01T10:00:00.000Z',
        occurredAt: null,
        systemsAffected: ['Front-desk laptop'],
        estimatedAffectedCount: null,
        severity: 'high',
        currentGate: 'initial_intimation',
        status: 'open',
        closedAt: null,
        closureNote: null,
        createdAt: '2026-12-01T10:00:00.000Z',
      },
      categories: [],
      gateEvents: [],
    });
    expect(t.kind).toBe('board_initial_intimation');
    expect(t.body).toContain('rule 7(2)(a)');
    expect(t.body).toContain('A laptop with the guest register was stolen.');
    expect(t.body).toContain('within 72 hours, i.e. by 2026-12-04 10:00:00 UTC');
    expect(t.gaps).toHaveLength(2); // no categories, no estimate — said, not papered over
  });
});
