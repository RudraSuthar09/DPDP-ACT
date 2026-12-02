import { BadRequestException } from '@nestjs/common';
import type { VaultTaskResult } from '@dpdp/shared';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function requireTaskId(value: string): string {
  if (!UUID_RE.test(value)) throw new BadRequestException('id must be a UUID.');
  return value;
}

function count(obj: Record<string, unknown>, key: string): number {
  const v = obj[key];
  if (!Number.isInteger(v) || (v as number) < 0 || (v as number) > 1_000_000) {
    throw new BadRequestException(`${key} must be a non-negative whole number.`);
  }
  return v as number;
}

/** The Gateway's report: a status, an optional hold reason/date, and counts. */
export function parseTaskResult(body: unknown): VaultTaskResult {
  const obj =
    typeof body === 'object' && body !== null && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : {};
  const status = obj['status'];
  if (status !== 'COMPLETED' && status !== 'HELD_BY_STATUTORY_LAW') {
    throw new BadRequestException('status must be COMPLETED or HELD_BY_STATUTORY_LAW.');
  }
  const holdRaw = obj['holdReason'];
  const holdReason =
    typeof holdRaw === 'string' && holdRaw.trim() ? holdRaw.trim().slice(0, 500) : null;
  const dateRaw = obj['retainUntil'];
  const retainUntil = typeof dateRaw === 'string' && DATE_RE.test(dateRaw) ? dateRaw : null;
  if (status === 'HELD_BY_STATUTORY_LAW' && !holdReason) {
    throw new BadRequestException('A held task needs a holdReason.');
  }
  return {
    status,
    holdReason: status === 'HELD_BY_STATUTORY_LAW' ? holdReason : null,
    retainUntil: status === 'HELD_BY_STATUTORY_LAW' ? retainUntil : null,
    recordsMatched: count(obj, 'recordsMatched'),
    purposesErased: count(obj, 'purposesErased'),
    purposesHeld: count(obj, 'purposesHeld'),
    filesRemoved: count(obj, 'filesRemoved'),
  };
}

/** A short fixed failure code from the Gateway — never free text with a path. */
export function parseTaskError(body: unknown): string {
  const obj = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
  const raw = obj['error'];
  return typeof raw === 'string' && /^[A-Z_]{3,40}$/.test(raw) ? raw : 'TASK_FAILED';
}
