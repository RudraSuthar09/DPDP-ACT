import { Injectable } from '@nestjs/common';
import type { VaultTaskKind, VaultTaskResult, VaultTaskStatus } from '@dpdp/shared';
import { TenantDatabaseService } from '../../database/database.service';

export interface VaultTaskRow {
  id: string;
  kind: VaultTaskKind;
  subject_ref: string;
  purpose_id: string | null;
  consent_event_id: string | null;
  request_ticket_id: string | null;
  request_reference: string | null;
  reason: string | null;
  status: VaultTaskStatus;
  hold_reason: string | null;
  retain_until: string | null;
  result: Omit<VaultTaskResult, 'status' | 'holdReason' | 'retainUntil'> | null;
  claimed_by_device_id: string | null;
  claimed_at: Date | null;
  attempt_count: number;
  last_error: string | null;
  completed_at: Date | null;
  created_at: Date;
}

const COLS =
  'id, kind, subject_ref, purpose_id, consent_event_id, request_ticket_id, request_reference, reason, status, ' +
  "hold_reason, to_char(retain_until, 'YYYY-MM-DD') AS retain_until, result, claimed_by_device_id, claimed_at, " +
  'attempt_count, last_error, completed_at, created_at';

/** A claim older than this is treated as abandoned (the Gateway crashed or
 *  went offline mid-task) and the task is offered again. */
const STALE_CLAIM_MINUTES = 5;

/** `vault_tasks` — see the migration header. Tenant-scoped by RLS. */
@Injectable()
export class VaultTasksRepository {
  constructor(private readonly db: TenantDatabaseService) {}

  /** Inserts a task; a duplicate (same request ticket or same consent event)
   *  is ignored and null returned, so queueing is idempotent. */
  create(input: {
    kind: VaultTaskKind;
    subjectRef: string;
    purposeId: string | null;
    consentEventId: string | null;
    requestTicketId: string | null;
    requestReference: string | null;
    reason: string | null;
    createdBy: string | null;
  }): Promise<VaultTaskRow | null> {
    return this.db.withTenant(async (client) => {
      const { rows } = await client.query<VaultTaskRow>(
        `INSERT INTO vault_tasks (kind, subject_ref, purpose_id, consent_event_id, request_ticket_id, request_reference, reason, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT DO NOTHING
         RETURNING ${COLS}`,
        [
          input.kind,
          input.subjectRef,
          input.purposeId,
          input.consentEventId,
          input.requestTicketId,
          input.requestReference,
          input.reason,
          input.createdBy,
        ],
      );
      return rows[0] ?? null;
    });
  }

  /** Atomically claims the oldest open task (or an abandoned claim). */
  claimNext(deviceId: string): Promise<VaultTaskRow | null> {
    return this.db.withTenant(async (client) => {
      const { rows } = await client.query<VaultTaskRow>(
        `UPDATE vault_tasks
            SET claimed_by_device_id = $1, claimed_at = now(), attempt_count = attempt_count + 1
          WHERE id = (
            SELECT id FROM vault_tasks
             WHERE status = 'PENDING'
               AND (claimed_at IS NULL OR claimed_at < now() - interval '${STALE_CLAIM_MINUTES} minutes')
             ORDER BY created_at
             LIMIT 1
             FOR UPDATE SKIP LOCKED)
          RETURNING ${COLS}`,
        [deviceId],
      );
      return rows[0] ?? null;
    });
  }

  /** Records the Gateway's outcome. Only the device holding the claim may. */
  complete(id: string, deviceId: string, result: VaultTaskResult): Promise<VaultTaskRow | null> {
    return this.db.withTenant(async (client) => {
      const { rows } = await client.query<VaultTaskRow>(
        `UPDATE vault_tasks
            SET status = $3, hold_reason = $4, retain_until = $5::date, result = $6::jsonb,
                completed_at = now(), last_error = NULL
          WHERE id = $1 AND claimed_by_device_id = $2 AND status = 'PENDING'
          RETURNING ${COLS}`,
        [
          id,
          deviceId,
          result.status,
          result.holdReason,
          result.retainUntil,
          JSON.stringify({
            recordsMatched: result.recordsMatched,
            purposesErased: result.purposesErased,
            purposesHeld: result.purposesHeld,
            filesRemoved: result.filesRemoved,
          }),
        ],
      );
      return rows[0] ?? null;
    });
  }

  /** Releases the claim so the task is retried on the next poll. */
  fail(id: string, deviceId: string, error: string): Promise<VaultTaskRow | null> {
    return this.db.withTenant(async (client) => {
      const { rows } = await client.query<VaultTaskRow>(
        `UPDATE vault_tasks
            SET claimed_at = NULL, claimed_by_device_id = NULL, last_error = $3
          WHERE id = $1 AND claimed_by_device_id = $2 AND status = 'PENDING'
          RETURNING ${COLS}`,
        [id, deviceId, error],
      );
      return rows[0] ?? null;
    });
  }

  listForSubject(subjectRef: string): Promise<VaultTaskRow[]> {
    return this.db.withTenant(async (client) => {
      const { rows } = await client.query<VaultTaskRow>(
        `SELECT ${COLS} FROM vault_tasks WHERE subject_ref = $1 ORDER BY created_at DESC LIMIT 100`,
        [subjectRef],
      );
      return rows;
    });
  }

  /** Every task that has finished (for the Consent Register's deletion columns). */
  listFinished(): Promise<VaultTaskRow[]> {
    return this.db.withTenant(async (client) => {
      const { rows } = await client.query<VaultTaskRow>(
        `SELECT ${COLS} FROM vault_tasks WHERE status <> 'PENDING' ORDER BY completed_at`,
      );
      return rows;
    });
  }
}
