import { BadRequestException } from '@nestjs/common';
import {
  GATEWAY_AGENT_PLATFORMS,
  GATEWAY_LOOPBACK_HOST,
  GATEWAY_VAULT_PROBLEMS,
  type GatewayAgentPlatform,
  type GatewayVaultProblem,
  type GatewayVaultReport,
} from '@dpdp/shared';

/**
 * Request parsing for the Gateway control plane — hand-written and total, same
 * style as the other module DTOs. The security-critical rule here: the enrolment
 * request accepts ONLY a PUBLIC key and non-secret device metadata, and REJECTS
 * anything that looks like a private key or a credential. A private key must
 * never leave the Enterprise machine, so the backend refuses to even receive one.
 */

/** Field names that must never appear on a request into the control plane —
 *  a private key, or any credential. Refused at the edge, on every DTO. */
const FORBIDDEN_SECRET_FIELDS = [
  'privateKey',
  'private_key',
  'privatekey',
  'secretKey',
  'secret_key',
  'secret',
  'password',
  'passphrase',
  'credential',
  'credentials',
  'connectionString',
  'connection_string',
  'dsn',
  'token',
];

function rejectSecretFields(obj: Record<string, unknown>): void {
  for (const field of FORBIDDEN_SECRET_FIELDS) {
    if (field in obj) {
      throw new BadRequestException(
        `The Gateway control plane never accepts "${field}". A private key/credential must ` +
          'remain on the Enterprise machine and is never sent to the platform.',
      );
    }
  }
}

export interface EnrollDeviceInput {
  publicKey: string;
  platform: GatewayAgentPlatform;
  agentVersion: string;
  displayName: string;
  deviceRef: string | null;
}

export function parseEnrollDevice(body: unknown): EnrollDeviceInput {
  const obj = asObject(body);
  rejectSecretFields(obj);
  const platform = obj['platform'];
  if (
    typeof platform !== 'string' ||
    !(GATEWAY_AGENT_PLATFORMS as readonly string[]).includes(platform)
  ) {
    throw new BadRequestException(
      `platform must be one of: ${GATEWAY_AGENT_PLATFORMS.join(', ')}.`,
    );
  }
  const publicKey = requireString(obj, 'publicKey', { min: 40, max: 8192 });
  // A public key only. If it smells like a private key, refuse it outright.
  if (/PRIVATE KEY/i.test(publicKey)) {
    throw new BadRequestException(
      'publicKey must be a PUBLIC key — a private key must never be sent.',
    );
  }
  return {
    publicKey,
    platform: platform as GatewayAgentPlatform,
    agentVersion: requireString(obj, 'agentVersion', { min: 1, max: 64 }),
    displayName: requireString(obj, 'displayName', { min: 1, max: 200 }),
    deviceRef: optionalStringOrNull(obj, 'deviceRef', { max: 200 }),
  };
}

/** Staff creates a one-time enrolment code (optionally labelled). */
export function parseCreateEnrollment(body: unknown): { label: string | null } {
  if (body === undefined || body === null) return { label: null };
  const obj = asObject(body);
  rejectSecretFields(obj);
  return { label: optionalStringOrNull(obj, 'label', { max: 200 }) };
}

/** Staff creates a pairing nonce for a specific source + enrolled device. */
export function parseCreatePairing(body: unknown): { sourceId: string; deviceId: string } {
  const obj = asObject(body);
  rejectSecretFields(obj);
  return {
    sourceId: requireUuid(obj, 'sourceId'),
    deviceId: requireUuid(obj, 'deviceId'),
  };
}

/** Device redeems a pairing nonce for a source. */
export function parseRedeemPairing(body: unknown): { nonce: string; sourceId: string } {
  const obj = asObject(body);
  rejectSecretFields(obj);
  return {
    nonce: requireString(obj, 'nonce', { min: 16, max: 512 }),
    sourceId: requireUuid(obj, 'sourceId'),
  };
}

/** Device refreshes a session. */
export function parseRefreshSession(body: unknown): { sessionToken: string } {
  const obj = asObject(body);
  rejectSecretFields(obj);
  // sessionToken is the one legitimately-present opaque credential on this route;
  // it is checked by shape only and never logged.
  const value = obj['sessionToken'];
  if (typeof value !== 'string' || value.trim().length < 16 || value.trim().length > 512) {
    throw new BadRequestException('sessionToken must be an opaque token string.');
  }
  return { sessionToken: value.trim() };
}

/** Heartbeat carries only the agent version (liveness metadata). */
/**
 * Heartbeat. `localEndpoint` (optional) is the Gateway's own local listener,
 * self-reported so the dashboard needs no manually entered address for a
 * Gateway on the user's own computer. Accepted ONLY as http:// on the
 * loopback host the installed Gateway binds (GATEWAY_LOOPBACK_HOST) with an
 * explicit port and nothing else: a device credential can therefore never
 * point browsers at a network address. Network (Enterprise LAN) endpoints
 * remain staff-configured via PATCH /gateway/devices/:id/endpoint.
 */
export function parseHeartbeat(body: unknown): {
  agentVersion: string;
  localEndpoint: string | null;
  vault: GatewayVaultReport | null;
} {
  const obj = asObject(body);
  rejectSecretFields(obj);
  const agentVersion = requireString(obj, 'agentVersion', { min: 1, max: 64 });
  // The vault report is informational: one that does not validate is dropped
  // (nothing stored), never allowed to fail the heartbeat — a heartbeat
  // failure is what makes a Gateway look offline.
  let vault: GatewayVaultReport | null;
  try {
    vault = parseVaultReport(obj['vault']);
  } catch {
    vault = null;
  }
  const raw = obj['localEndpoint'];
  if (raw === undefined || raw === null) return { agentVersion, localEndpoint: null, vault };
  if (typeof raw !== 'string' || raw.length > 64)
    throw new BadRequestException('localEndpoint must be a short string.');
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new BadRequestException('localEndpoint must be a valid URL.');
  }
  if (
    url.protocol !== 'http:' ||
    url.hostname !== GATEWAY_LOOPBACK_HOST ||
    !url.port ||
    url.username ||
    url.password ||
    (url.pathname !== '/' && url.pathname !== '') ||
    url.search ||
    url.hash
  ) {
    throw new BadRequestException(
      'localEndpoint must be http://<loopback host>:<port> with nothing else.',
    );
  }
  return { agentVersion, localEndpoint: url.origin, vault };
}

/**
 * The optional compliance-vault report (agent 0.2.1+). Absent -> null (older
 * agents). Present but malformed -> 400, never silently half-stored.
 */
/** Any C0 control character (U+0000-U+001F): never part of a folder path. */
function hasControlCharacter(value: string): boolean {
  for (let i = 0; i < value.length; i++) if (value.charCodeAt(i) < 0x20) return true;
  return false;
}

export function parseVaultReport(raw: unknown): GatewayVaultReport | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw))
    throw new BadRequestException('vault must be an object.');
  const v = raw as Record<string, unknown>;
  if (typeof v['configured'] !== 'boolean')
    throw new BadRequestException('vault.configured must be true or false.');
  const ready = v['ready'];
  if (ready !== null && ready !== undefined && typeof ready !== 'boolean')
    throw new BadRequestException('vault.ready must be true, false or null.');
  const location = v['location'];
  if (
    location !== null &&
    location !== undefined &&
    (typeof location !== 'string' || location.length > 400 || hasControlCharacter(location))
  )
    throw new BadRequestException('vault.location must be a folder path (max 400 characters).');
  const problem = v['problem'];
  if (
    problem !== null &&
    problem !== undefined &&
    !(GATEWAY_VAULT_PROBLEMS as readonly unknown[]).includes(problem)
  )
    throw new BadRequestException(
      `vault.problem must be one of: ${GATEWAY_VAULT_PROBLEMS.join(', ')}.`,
    );
  return {
    configured: v['configured'] as boolean,
    ready: typeof ready === 'boolean' ? ready : null,
    location: typeof location === 'string' && location.trim() ? location.trim() : null,
    problem: (problem as GatewayVaultProblem | undefined) ?? null,
  };
}

export function parseRevokeReason(body: unknown): { reason: string | null } {
  if (body === undefined || body === null) return { reason: null };
  const obj = asObject(body);
  rejectSecretFields(obj);
  return { reason: optionalStringOrNull(obj, 'reason', { max: 1000 }) };
}

/**
 * Phase 3G-2.5: the browser-facing Gateway endpoint — a plain http(s) URL, NOT
 * a credential and NOT the security identity (that remains the enrolled device
 * key/token, entirely unaffected by this value). `null` clears it. Rejects
 * anything that isn't a clean http(s) URL, including embedded userinfo
 * (`https://user:pass@host`), which would smuggle a credential into a field
 * that must never carry one.
 */
export function parseSetEndpoint(body: unknown): { endpoint: string | null } {
  const obj = asObject(body);
  rejectSecretFields(obj);
  const value = obj['endpoint'];
  if (value === null) return { endpoint: null };
  if (typeof value !== 'string')
    throw new BadRequestException('endpoint must be a string or null.');
  const trimmed = value.trim();
  if (trimmed.length === 0) return { endpoint: null };
  if (trimmed.length > 2048) throw new BadRequestException('endpoint is too long.');

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new BadRequestException(
      'endpoint must be a valid URL, e.g. http://<gateway-host>:<port>.',
    );
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new BadRequestException('endpoint must use http:// or https://.');
  }
  if (url.username || url.password) {
    throw new BadRequestException('endpoint must not contain a username/password.');
  }
  return { endpoint: trimmed };
}

/**
 * Locked architecture §5/§11: link (or clear) the browser-facing Gateway's
 * Installation. `installationId: null` clears the link — same null-clears
 * convention as parseSetEndpoint.
 */
export function parseSetInstallation(body: unknown): { installationId: string | null } {
  const obj = asObject(body);
  rejectSecretFields(obj);
  const value = obj['installationId'];
  if (value === null || value === undefined) return { installationId: null };
  return { installationId: requireUuid(obj, 'installationId') };
}

// --- helpers (same shape as data-source.dto) --------------------------------

function asObject(body: unknown): Record<string, unknown> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new BadRequestException('Request body must be a JSON object.');
  }
  return body as Record<string, unknown>;
}

function requireString(
  obj: Record<string, unknown>,
  field: string,
  opts: { min?: number; max?: number } = {},
): string {
  const value = obj[field];
  if (typeof value !== 'string')
    throw new BadRequestException(`${field} is required and must be a string.`);
  const trimmed = value.trim();
  if (opts.min !== undefined && trimmed.length < opts.min)
    throw new BadRequestException(`${field} must be at least ${opts.min} character(s).`);
  if (opts.max !== undefined && trimmed.length > opts.max)
    throw new BadRequestException(`${field} must be at most ${opts.max} character(s).`);
  return trimmed;
}

function requireUuid(obj: Record<string, unknown>, field: string): string {
  const value = obj[field];
  if (
    typeof value !== 'string' ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value.trim())
  ) {
    throw new BadRequestException(`${field} must be a UUID.`);
  }
  return value.trim();
}

function optionalStringOrNull(
  obj: Record<string, unknown>,
  field: string,
  opts: { max?: number } = {},
): string | null {
  const value = obj[field];
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') throw new BadRequestException(`${field} must be a string.`);
  const trimmed = value.trim();
  if (opts.max !== undefined && trimmed.length > opts.max)
    throw new BadRequestException(`${field} must be at most ${opts.max} character(s).`);
  return trimmed || null;
}
