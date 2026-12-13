/**
 * Register workbooks read and changed directly in the business's local vault
 * through its own DPDP Gateway (all seven registers, one mechanism).
 *
 * Same pattern as the consent vault view (lib/registers.ts): the browser asks
 * DPDP for a single-use nonce (POST /registers/:register/vault/pairing —
 * role-checked, device-bound and audited), sends it straight to the Gateway's
 * local address, and the Gateway redeems it with its device token before it
 * answers. Register values travel browser <-> Gateway only; DPDP never
 * receives or stores them. Every call has a time limit, so the screen never
 * waits forever on a Gateway that went away.
 */
import type {
  ProcessorImportResult,
  RegisterFieldValues,
  RegisterImportMode,
  RegisterImportPreview,
  RegisterImportResult,
  RegisterKey,
  RegisterViewPage,
  RegisterViewRow,
} from '@dpdp/shared';
import { apiFetch, ApiError } from './api';
import {
  getActiveGatewayDevice,
  reportGatewayReachable,
  reportGatewayUnreachable,
} from './gateway-state';

export type RegisterTarget = RegisterKey | 'all';

/** What the status banner shows. */
export type VaultState =
  | 'NO_GATEWAY'
  | 'DISCONNECTED'
  | 'UNREACHABLE'
  | 'NOT_ALLOWED'
  | 'VAULT_UNAVAILABLE'
  | 'LOCKED'
  | 'TIMEOUT'
  | 'INVALID'
  | 'CHANGED'
  | 'FAILED';

export class RegisterVaultError extends Error {
  constructor(
    public readonly state: VaultState,
    message: string,
    public readonly problems: Array<{ row?: number; column: string; problem: string }> = [],
    public readonly code: string | null = null,
  ) {
    super(message);
    this.name = 'RegisterVaultError';
  }
}

interface ActiveDevice {
  id: string;
  endpoint: string | null;
  status: string;
}

/** The tenant's Gateway, from the app-wide connection state (looked up once, shared). */
async function activeDevice(): Promise<ActiveDevice & { endpoint: string }> {
  const device: ActiveDevice | null = await getActiveGatewayDevice();
  if (!device || device.status !== 'active') {
    throw new RegisterVaultError(
      'NO_GATEWAY',
      'No DPDP Gateway is connected to this workspace. The registers are kept in your local vault, so they can only be shown through your Gateway.',
    );
  }
  if (!device.endpoint) {
    throw new RegisterVaultError(
      'DISCONNECTED',
      'The Gateway is not reporting a local address. Make sure the DPDP Gateway service is running on the vault computer.',
    );
  }
  return device as ActiveDevice & { endpoint: string };
}

async function pairing(
  deviceId: string,
  register: RegisterTarget,
  access: 'read' | 'write',
): Promise<string> {
  try {
    return (
      await apiFetch<{ nonce: string }>(`/registers/${register}/vault/pairing`, {
        method: 'POST',
        body: { deviceId, access },
      })
    ).nonce;
  } catch (err) {
    throw new RegisterVaultError(
      'NOT_ALLOWED',
      err instanceof ApiError
        ? err.message
        : access === 'write'
          ? 'You are not allowed to change this register.'
          : 'You are not allowed to open this register.',
    );
  }
}

const GATEWAY_MESSAGES: Record<string, [VaultState, string]> = {
  VAULT_NOT_CONFIGURED: [
    'VAULT_UNAVAILABLE',
    'No vault folder is set on the Gateway. Choose the vault folder in the DPDP Gateway app.',
  ],
  VAULT_NOT_READY: ['VAULT_UNAVAILABLE', 'The vault folder is not available on the Gateway.'],
  REGISTER_WORKBOOK_LOCKED: [
    'LOCKED',
    'The workbook is open in Excel (or another program) on the vault computer. Close it there and try again — nothing was changed.',
  ],
  REGISTER_WORKBOOK_UNRECOVERABLE: [
    'FAILED',
    'The workbook could not be read and no backup could restore it. Nothing was changed. Check the vault folder on the Gateway computer.',
  ],
  INVALID_NONCE: ['NOT_ALLOWED', 'The access permission expired. Try again.'],
  CONTROL_PLANE_UNREACHABLE: [
    'DISCONNECTED',
    'The Gateway could not reach DPDP to confirm this request. Check its internet connection.',
  ],
  INVALID_VALUES: ['INVALID', 'Some values need correcting.'],
  DUPLICATE_RECORD: ['INVALID', 'A record with this ID is already in the register.'],
  ID_IMMUTABLE: ['INVALID', 'The ID of an existing record cannot be changed.'],
  IDENTITY_REQUIRED: ['INVALID', 'Fill in the fields that identify this record.'],
  REGISTER_FILE_UNREADABLE: ['INVALID', 'The file could not be read as an Excel workbook.'],
  NO_REGISTER_SHEETS: ['INVALID', 'No register worksheet was found in this file.'],
  IMPORT_EXPIRED: ['INVALID', 'This import preview has expired. Upload the file again.'],
  ROW_CHANGED: [
    'CHANGED',
    'This record was changed in the workbook since you opened it. Refresh and make your change again.',
  ],
};

async function gatewayPost<T>(
  path: string,
  register: RegisterTarget,
  access: 'read' | 'write',
  body: Record<string, unknown>,
  timeoutMs: number,
): Promise<T> {
  const device = await activeDevice();
  const nonce = await pairing(device.id, register, access);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res: Response | null = null;
  let timedOut = false;
  try {
    res = await fetch(`${device.endpoint.replace(/\/+$/, '')}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ nonce, register, ...body }),
      signal: controller.signal,
    });
  } catch {
    timedOut = controller.signal.aborted;
  } finally {
    clearTimeout(timer);
  }
  if (!res) {
    reportGatewayUnreachable();
    if (timedOut) {
      throw new RegisterVaultError(
        'TIMEOUT',
        'The Gateway did not answer in time. It may be busy or stopped — try again.',
      );
    }
    throw new RegisterVaultError(
      'UNREACHABLE',
      'This browser could not reach the Gateway. Registers are read from the local vault, so open DPDP on the computer (or network) where the DPDP Gateway is installed.',
    );
  }
  reportGatewayReachable();
  const json = (await res.json().catch(() => ({}))) as {
    error?: string;
    message?: string;
    problems?: Array<{ row?: number; column: string; problem: string }>;
  };
  if (!res.ok) {
    const code = json.error ?? null;
    if (res.status === 404 && (!code || code === 'NOT_FOUND')) {
      throw new RegisterVaultError(
        'FAILED',
        'This Gateway version cannot show register workbooks yet. Update the DPDP Gateway on the vault computer.',
        [],
        code,
      );
    }
    const known = code ? GATEWAY_MESSAGES[code] : undefined;
    throw new RegisterVaultError(
      known?.[0] ?? 'FAILED',
      json.message ?? known?.[1] ?? `The Gateway refused the request (${code ?? res.status}).`,
      json.problems ?? [],
      code,
    );
  }
  return json as T;
}

export interface RegisterQuery {
  search?: string;
  column?: string;
  value?: string;
  page?: number;
  pageSize?: number;
  rowKey?: string;
  /** Rebuild the workbook from DPDP first (after a change made in DPDP). */
  refresh?: boolean;
}

export function readRegister(key: RegisterKey, query: RegisterQuery): Promise<RegisterViewPage> {
  return gatewayPost<RegisterViewPage>(
    '/vault/registers/read',
    key,
    'read',
    { ...query },
    query.refresh ? 40_000 : 20_000,
  );
}

export function saveRegisterRow(
  key: RegisterKey,
  input:
    | { op: 'create'; values: RegisterFieldValues }
    | { op: 'update'; rowKey: string; expectedHash: string; values: RegisterFieldValues },
): Promise<{ row: RegisterViewRow; generatedId: string | null }> {
  return gatewayPost('/vault/registers/save', key, 'write', { ...input }, 30_000);
}

/** A template (empty, exact headings) or an export (current rows) as .xlsx. */
export async function downloadRegisterFile(
  target: RegisterTarget,
  kind: 'template' | 'export',
): Promise<string> {
  const file = await gatewayPost<{ fileName: string; contentBase64: string }>(
    '/vault/registers/file',
    target,
    'read',
    { kind },
    60_000,
  );
  const bytes = Uint8Array.from(atob(file.contentBase64), (c) => c.charCodeAt(0));
  const url = URL.createObjectURL(
    new Blob([bytes], {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    }),
  );
  const a = document.createElement('a');
  a.href = url;
  a.download = file.fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
  return file.fileName;
}

/** Upper limit the Gateway also enforces (bytes). */
export const MAX_IMPORT_FILE_BYTES = 10 * 1024 * 1024;

async function fileBase64(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

/** Step 1: the Gateway checks the file and keeps the checked rows in memory (15 min). */
export async function previewRegisterImport(
  target: RegisterTarget,
  file: File,
): Promise<RegisterImportPreview> {
  if (file.size > MAX_IMPORT_FILE_BYTES) {
    throw new RegisterVaultError('INVALID', 'The file is larger than 10 MB.');
  }
  if (!/\.xlsx$/i.test(file.name)) {
    throw new RegisterVaultError(
      'INVALID',
      'Choose an Excel workbook (.xlsx). Macro-enabled or older formats are not accepted.',
    );
  }
  return gatewayPost<RegisterImportPreview>(
    '/vault/registers/import',
    target,
    'write',
    { phase: 'preview', fileName: file.name, fileBase64: await fileBase64(file) },
    90_000,
  );
}

/** Step 2 (after confirmation): add the checked rows to the vault workbooks. */
export function commitRegisterImport(
  target: RegisterTarget,
  importId: string,
  mode: RegisterImportMode,
): Promise<RegisterImportResult> {
  return gatewayPost<RegisterImportResult>(
    '/vault/registers/import',
    target,
    'write',
    { phase: 'commit', importId, mode },
    120_000,
  );
}

/** Processors are kept by DPDP itself: the Gateway-checked rows go to the API. */
export async function importProcessorRows(
  rows: NonNullable<RegisterImportPreview['processorRows']>,
  mode: 'skip' | 'update',
): Promise<ProcessorImportResult> {
  return (
    await apiFetch<{ result: ProcessorImportResult }>('/processors/import', {
      method: 'POST',
      body: { rows: rows.map((r) => ({ row: r.row, values: r.values })), mode },
    })
  ).result;
}

/** Roles, mirroring the backend's pairing checks (the backend decides). */
const ADMIN_ROLES = ['owner', 'dpo', 'compliance_officer'];
export function canReadRegister(key: RegisterTarget, role: string | undefined): boolean {
  if (!role) return false;
  if (ADMIN_ROLES.includes(role)) return true;
  return role === 'grievance_officer' && (key === 'dpr' || key === 'grievance');
}
export function canWriteRegister(key: RegisterTarget, role: string | undefined): boolean {
  return canReadRegister(key, role);
}
