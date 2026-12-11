/**
 * Register record views, register fields, and the live vault read.
 *
 * The customer's submitted values never come from the DPDP API: the browser
 * asks DPDP for a single-use nonce (POST /consent/vault/pairing — role-checked
 * and audited), then sends it straight to the tenant's own Gateway, which
 * redeems it and answers from the local vault. Nothing is cached here beyond
 * the component that shows it.
 */
import type {
  RegisterColumn,
  RegisterKey,
  RegisterRecordDetails,
  RegisterSnapshotRow,
  VaultNamesView,
  VaultRecordView,
} from '@dpdp/shared';
import { registerWorkbookPath } from '@dpdp/shared';
import { apiFetch, ApiError } from './api';

export interface RegisterRecordResponse {
  register: RegisterKey;
  recordId: string;
  columns: RegisterColumn[];
  rows: RegisterSnapshotRow[];
  details: RegisterRecordDetails;
}

export function getRegisterRecord(register: RegisterKey, recordId: string) {
  return apiFetch<RegisterRecordResponse>(
    `/registers/${register}/records/${encodeURIComponent(recordId)}`,
  );
}

export function saveRegisterDetails(
  register: RegisterKey,
  recordId: string,
  fields: Record<string, string>,
  reason?: string,
) {
  return apiFetch<{ details: RegisterRecordDetails }>(
    `/registers/${register}/records/${encodeURIComponent(recordId)}/details`,
    { method: 'PUT', body: { fields, reason } },
  );
}

/** Where the Gateway writes each register's consolidated workbook. */
export function workbookLocation(key: RegisterKey): string {
  return `<vault folder>\\${registerWorkbookPath(key)}`;
}

export type VaultReadFailure =
  'NO_GATEWAY' | 'NOT_CONNECTED' | 'UNREACHABLE' | 'NOT_ALLOWED' | 'NOT_IN_VAULT' | 'FAILED';

export class VaultReadError extends Error {
  constructor(
    public readonly code: VaultReadFailure,
    message: string,
  ) {
    super(message);
    this.name = 'VaultReadError';
  }
}

async function gatewayCall<T>(
  path: '/vault/record' | '/vault/names',
  pairingBody: Record<string, string>,
): Promise<T> {
  let device: { id: string; endpoint: string | null; status: string } | null;
  try {
    device = (
      await apiFetch<{ device: { id: string; endpoint: string | null; status: string } | null }>(
        '/gateway/devices/active',
      )
    ).device;
  } catch {
    device = null;
  }
  if (!device || device.status !== 'active') {
    throw new VaultReadError('NO_GATEWAY', 'No DPDP Gateway is connected to this workspace.');
  }
  if (!device.endpoint) {
    throw new VaultReadError(
      'NOT_CONNECTED',
      'The Gateway has not reported its local address yet. Make sure the DPDP Gateway service is running.',
    );
  }

  let nonce: string;
  try {
    nonce = (
      await apiFetch<{ nonce: string }>('/consent/vault/pairing', {
        method: 'POST',
        body: { deviceId: device.id, ...pairingBody },
      })
    ).nonce;
  } catch (err) {
    throw new VaultReadError(
      'NOT_ALLOWED',
      err instanceof ApiError ? err.message : 'You are not allowed to view vault details.',
    );
  }

  const res = await fetch(`${device.endpoint.replace(/\/+$/, '')}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ nonce }),
  }).catch(() => null);
  if (!res) {
    throw new VaultReadError(
      'UNREACHABLE',
      'This browser could not reach the Gateway. Customer details are read from the local vault, so open DPDP on the computer (or network) where the DPDP Gateway is installed.',
    );
  }
  const json = (await res.json().catch(() => ({}))) as { error?: string; message?: string };
  if (!res.ok) {
    if (json.error === 'NOT_IN_VAULT') {
      throw new VaultReadError(
        'NOT_IN_VAULT',
        'This record is not in the vault yet — the Gateway writes it shortly after the customer submits.',
      );
    }
    if (res.status === 404 || json.error === 'NOT_FOUND') {
      throw new VaultReadError(
        'FAILED',
        'This Gateway version cannot show vault details yet. Update the DPDP Gateway on the vault computer.',
      );
    }
    throw new VaultReadError(
      'FAILED',
      json.message ?? `The Gateway refused the request (${json.error ?? res.status}).`,
    );
  }
  return json as T;
}

/** One consent record's submitted values and files, read live from the vault. */
export async function readVaultRecord(consentRefId: string): Promise<VaultRecordView> {
  return (await gatewayCall<{ record: VaultRecordView }>('/vault/record', { consentRefId })).record;
}

/** Customer names for the register table, read live from the vault. */
export async function readVaultNames(): Promise<VaultNamesView> {
  return gatewayCall<VaultNamesView>('/vault/names', { scope: 'names' });
}

export function fileHref(contentType: string | null, base64: string): string {
  return `data:${contentType || 'application/octet-stream'};base64,${base64}`;
}

export function formatDate(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
}
