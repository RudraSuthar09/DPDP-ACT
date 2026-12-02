import { BadRequestException } from '@nestjs/common';

export interface FailDeliveryInput {
  /** A short, sanitized failure reason from the agent — never a field value,
   *  never a raw filesystem error message that might embed customer content
   *  (the agent is responsible for sanitizing before sending this). */
  error: string;
}

export function parseFailDeliveryInput(body: unknown): FailDeliveryInput {
  const obj = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
  const raw = obj['error'];
  const error =
    typeof raw === 'string' && raw.trim() ? raw.trim().slice(0, 2000) : 'Unknown delivery failure.';
  return { error };
}

/** What the claiming device can perform. Only vault delivery exists; an
 *  older agent's extra fields (central, storageRootIds) are ignored. */
export interface DeliveryClaimInput {
  /** The device has a local compliance vault configured. */
  vault: boolean;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseClaimInput(body: unknown): DeliveryClaimInput {
  const obj =
    typeof body === 'object' && body !== null && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : {};
  return { vault: obj['vault'] === true };
}

export function requireUuidParam(value: string, field = 'id'): string {
  if (!UUID_RE.test(value)) {
    throw new BadRequestException(`${field} must be a UUID.`);
  }
  return value;
}
