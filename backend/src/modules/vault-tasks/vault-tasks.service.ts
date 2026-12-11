import { Injectable, Logger } from '@nestjs/common';
import type { VaultTask, VaultTaskKind, VaultTaskResult, VaultTaskStatus } from '@dpdp/shared';
import { VaultTasksRepository, type VaultTaskRow } from './vault-tasks.repository';

/** A task as the staff screens show it. */
export interface VaultTaskView {
  id: string;
  kind: VaultTask['kind'];
  purposeId: string | null;
  requestReference: string | null;
  status: VaultTaskRow['status'];
  holdReason: string | null;
  retainUntil: string | null;
  result: VaultTaskRow['result'];
  attempts: number;
  lastError: string | null;
  createdAt: string;
  completedAt: string | null;
}

/**
 * The withdrawal & erasure task loop: the platform queues, the business's own
 * Gateway acts on its local vault and reports back. Every row carries only
 * pseudonymous ids (the subject key) — the platform never learns what was in
 * the records the Gateway erased or held.
 */
@Injectable()
export class VaultTasksService {
  private readonly logger = new Logger(VaultTasksService.name);

  constructor(private readonly repo: VaultTasksRepository) {}

  /** A CONSENT purpose was withdrawn centrally. Idempotent per consent event. */
  async queueWithdrawal(input: {
    subjectRef: string;
    purposeId: string;
    consentEventId: string;
    createdBy: string | null;
  }): Promise<boolean> {
    const row = await this.repo.create({
      kind: 'WITHDRAWAL',
      subjectRef: input.subjectRef,
      purposeId: input.purposeId,
      consentEventId: input.consentEventId,
      requestTicketId: null,
      requestReference: null,
      reason: 'Consent withdrawn.',
      createdBy: input.createdBy,
    });
    if (row) this.logger.log(`Vault withdrawal task queued (task=${row.id}).`);
    return row !== null;
  }

  /** An erasure request (or a staff action) for one person, all purposes.
   *  Idempotent per rights request. */
  async queueErasure(input: {
    subjectRef: string;
    requestTicketId: string | null;
    requestReference: string | null;
    reason: string | null;
    createdBy: string | null;
  }): Promise<VaultTaskView | null> {
    const row = await this.repo.create({
      kind: 'ERASURE',
      subjectRef: input.subjectRef,
      purposeId: null,
      consentEventId: null,
      requestTicketId: input.requestTicketId,
      requestReference: input.requestReference,
      reason: input.reason,
      createdBy: input.createdBy,
    });
    if (row) this.logger.log(`Vault erasure task queued (task=${row.id}).`);
    return row ? toView(row) : null;
  }

  async listForSubject(subjectRef: string): Promise<VaultTaskView[]> {
    return (await this.repo.listForSubject(subjectRef)).map(toView);
  }

  // --- device side ------------------------------------------------------------

  /** Finished withdrawal/erasure tasks — pseudonymous ids, dates and outcomes
   *  only — for the Consent Register's "Deletion Completed/Date" columns. */
  async listFinished(): Promise<
    Array<{
      kind: VaultTaskKind;
      subjectRef: string;
      purposeId: string | null;
      status: VaultTaskStatus;
      completedAt: string | null;
      holdReason: string | null;
      retainUntil: string | null;
    }>
  > {
    const rows = await this.repo.listFinished();
    return rows.map((r) => ({
      kind: r.kind,
      subjectRef: r.subject_ref,
      purposeId: r.purpose_id,
      status: r.status,
      completedAt: r.completed_at ? r.completed_at.toISOString() : null,
      holdReason: r.hold_reason,
      retainUntil: r.retain_until,
    }));
  }

  async claim(deviceId: string): Promise<{ ready: false } | { ready: true; task: VaultTask }> {
    const row = await this.repo.claimNext(deviceId);
    if (!row) return { ready: false };
    return {
      ready: true,
      task: {
        id: row.id,
        kind: row.kind,
        subjectKey: row.subject_ref,
        purposeId: row.purpose_id,
        consentEventId: row.consent_event_id,
        requestReference: row.request_reference,
        requestedAt: row.created_at.toISOString(),
      },
    };
  }

  async complete(
    taskId: string,
    deviceId: string,
    result: VaultTaskResult,
  ): Promise<VaultTaskView | null> {
    const row = await this.repo.complete(taskId, deviceId, result);
    if (row) this.logger.log(`Vault task ${row.status} (task=${taskId}).`);
    return row ? toView(row) : null;
  }

  async fail(taskId: string, deviceId: string, error: string): Promise<boolean> {
    const row = await this.repo.fail(taskId, deviceId, error);
    if (row) this.logger.warn(`Vault task failed, will retry (task=${taskId}): ${error}`);
    return row !== null;
  }
}

export function toView(row: VaultTaskRow): VaultTaskView {
  return {
    id: row.id,
    kind: row.kind,
    purposeId: row.purpose_id,
    requestReference: row.request_reference,
    status: row.status,
    holdReason: row.hold_reason,
    retainUntil: row.retain_until,
    result: row.result,
    attempts: row.attempt_count,
    lastError: row.last_error,
    createdAt: row.created_at.toISOString(),
    completedAt: row.completed_at?.toISOString() ?? null,
  };
}
