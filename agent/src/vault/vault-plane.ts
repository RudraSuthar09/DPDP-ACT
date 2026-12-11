/**
 * The VAULT VIEW plane: lets an authorised DPDP browser read, live, what a
 * customer submitted — the values and files kept in the local vault — without
 * any of it being stored centrally (I1).
 *
 *   POST /vault/record {nonce}  -> one consent record (VaultRecordView)
 *   POST /vault/names  {nonce}  -> customer names for the register table
 *
 * The nonce is minted by DPDP for a signed-in, role-checked user
 * (POST /consent/vault/pairing, audited) and is single-use: this Gateway
 * redeems it with its own device token, and DPDP answers with the ONE scope
 * it may serve. A nonce for record CR-A can never read CR-B; a nonce from
 * another tenant is rejected by DPDP (device token = tenant).
 *
 * Read-only. Nothing returned here is logged or sent to DPDP.
 */
import type { VaultViewScope } from '@dpdp/shared';
import { readVaultNames, readVaultRecordView } from './vault-view';

export const VAULT_PLANE_PATHS = new Set(['/vault/record', '/vault/names']);

export interface VaultPlaneOptions {
  vaultRoot: string | null;
  redeem: (nonce: string) => Promise<{ scope: VaultViewScope }>;
}

export interface VaultPlaneReply {
  status: number;
  json: unknown;
}

export async function handleVaultPlaneRequest(
  options: VaultPlaneOptions,
  req: { method: string; path: string; body: unknown },
): Promise<VaultPlaneReply> {
  if (req.method !== 'POST') return { status: 405, json: { error: 'METHOD_NOT_ALLOWED' } };
  if (!options.vaultRoot) {
    return {
      status: 409,
      json: { error: 'VAULT_NOT_CONFIGURED', message: 'No vault folder is set on this Gateway.' },
    };
  }
  const nonce = (req.body as { nonce?: unknown } | null)?.nonce;
  if (typeof nonce !== 'string' || nonce.length < 20 || nonce.length > 200) {
    return { status: 400, json: { error: 'BAD_REQUEST' } };
  }

  let scope: VaultViewScope;
  try {
    scope = (await options.redeem(nonce)).scope;
  } catch (err) {
    const status = (err as { status?: unknown }).status;
    return typeof status === 'number' && status >= 400 && status < 500
      ? {
          status: 403,
          json: {
            error: 'INVALID_NONCE',
            message: 'This view link has expired or was already used.',
          },
        }
      : {
          status: 502,
          json: {
            error: 'CONTROL_PLANE_UNREACHABLE',
            message: 'The Gateway could not reach DPDP to check this request.',
          },
        };
  }

  if (req.path === '/vault/names') {
    if (scope.kind !== 'names') return { status: 403, json: { error: 'SCOPE_MISMATCH' } };
    return { status: 200, json: await readVaultNames(options.vaultRoot) };
  }
  if (scope.kind !== 'record') return { status: 403, json: { error: 'SCOPE_MISMATCH' } };
  const view = await readVaultRecordView(options.vaultRoot, scope.consentRefId);
  if (!view) {
    return {
      status: 404,
      json: { error: 'NOT_IN_VAULT', message: "This record is not in this Gateway's vault (yet)." },
    };
  }
  return { status: 200, json: { record: view } };
}
