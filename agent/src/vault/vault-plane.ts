/**
 * The VAULT VIEW plane: lets an authorised DPDP browser read and maintain,
 * live, what is kept in the local vault — customers' submitted values and
 * the seven register workbooks — without any of it being stored centrally (I1).
 *
 *   POST /vault/record            {nonce}  -> one consent record (VaultRecordView)
 *   POST /vault/names             {nonce}  -> customer names for the register table
 *   POST /vault/registers/read    {nonce, register, search?, column?, value?, page?, pageSize?, rowKey?, refresh?}
 *   POST /vault/registers/file    {nonce, register|'all', kind: 'template'|'export'}
 *   POST /vault/registers/save    {nonce, register, op, rowKey?, expectedHash?, values}
 *   POST /vault/registers/import  {nonce, register|'all', phase: 'preview', fileName, fileBase64}
 *                                 {nonce, register|'all', phase: 'commit', importId, mode}
 *
 * Every call carries a single-use nonce minted by DPDP for a signed-in,
 * role-checked user (audited there). This Gateway redeems it with its own
 * device token, and DPDP answers with the ONE scope it may serve: a record,
 * the names list, or one register (read or write). A nonce for register A
 * can never read or change register B; a read nonce can never write; a
 * nonce from another tenant is rejected by DPDP (device token = tenant).
 * Only the seven fixed register workbooks can be reached — never a path.
 *
 * Nothing returned or received here is logged or sent to DPDP.
 */
import { isRegisterKey, type RegisterKey, type VaultViewScope } from '@dpdp/shared';
import {
  RegisterError,
  commitRegisterImport,
  exportRegisters,
  previewRegisterImport,
  readRegisterPage,
  registerTemplate,
  saveRegisterEntry,
} from './register-store';
import { readVaultNames, readVaultRecordView } from './vault-view';

export const VAULT_PLANE_PATHS = new Set([
  '/vault/record',
  '/vault/names',
  '/vault/registers/read',
  '/vault/registers/file',
  '/vault/registers/save',
  '/vault/registers/import',
]);

/** Larger bodies for the two register routes that carry data. */
export const VAULT_PLANE_BODY_LIMITS: Record<string, number> = {
  '/vault/registers/save': 256 * 1024,
  '/vault/registers/import': 15 * 1024 * 1024,
};

export interface VaultPlaneOptions {
  vaultRoot: string | null;
  redeem: (nonce: string) => Promise<{ scope: VaultViewScope }>;
  /** Runs the register sync now (after a change made in DPDP); never throws. */
  syncRegistersNow?: () => Promise<void>;
  log?: (line: string) => void;
}

export interface VaultPlaneReply {
  status: number;
  json: unknown;
}

const REGISTER_ACCESS: Record<string, 'read' | 'write'> = {
  '/vault/registers/read': 'read',
  '/vault/registers/file': 'read',
  '/vault/registers/save': 'write',
  '/vault/registers/import': 'write',
};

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
  const body = (req.body ?? {}) as Record<string, unknown>;
  const nonce = body.nonce;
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
  if (req.path === '/vault/record') {
    if (scope.kind !== 'record') return { status: 403, json: { error: 'SCOPE_MISMATCH' } };
    const view = await readVaultRecordView(options.vaultRoot, scope.consentRefId);
    if (!view) {
      return {
        status: 404,
        json: {
          error: 'NOT_IN_VAULT',
          message: "This record is not in this Gateway's vault (yet).",
        },
      };
    }
    return { status: 200, json: { record: view } };
  }

  // --- registers ---
  const register = body.register;
  const target: RegisterKey | 'all' | null =
    register === 'all' ? 'all' : isRegisterKey(register) ? register : null;
  if (
    !target ||
    scope.kind !== 'register' ||
    scope.register !== target ||
    (REGISTER_ACCESS[req.path] === 'write' && scope.access !== 'write')
  ) {
    return {
      status: 403,
      json: { error: 'SCOPE_MISMATCH', message: 'This request is not allowed for this register.' },
    };
  }
  try {
    return await registerRoute(options, options.vaultRoot, req.path, target, body);
  } catch (err) {
    if (err instanceof RegisterError) {
      return {
        status: err.status,
        json: { error: err.code, message: err.message, problems: err.problems },
      };
    }
    options.log?.(
      `[Registers] ${req.path} failed: ${(err as NodeJS.ErrnoException).code ?? 'ERROR'}`,
    );
    return {
      status: 500,
      json: { error: 'REGISTER_FAILED', message: 'The Gateway could not complete this request.' },
    };
  }
}

async function registerRoute(
  options: VaultPlaneOptions,
  root: string,
  path: string,
  target: RegisterKey | 'all',
  body: Record<string, unknown>,
): Promise<VaultPlaneReply> {
  const str = (v: unknown, max = 500): string | undefined =>
    typeof v === 'string' ? v.slice(0, max) : undefined;
  const num = (v: unknown): number | undefined =>
    typeof v === 'number' && Number.isFinite(v) ? v : undefined;

  if (path === '/vault/registers/read') {
    if (target === 'all') return { status: 400, json: { error: 'BAD_REQUEST' } };
    if (body.refresh === true && options.syncRegistersNow) {
      await Promise.race([
        options.syncRegistersNow(),
        new Promise((resolve) => setTimeout(resolve, 20_000)),
      ]);
    }
    return {
      status: 200,
      json: await readRegisterPage(root, target, {
        search: str(body.search, 200),
        column: str(body.column, 100),
        value: str(body.value, 500),
        page: num(body.page),
        pageSize: num(body.pageSize),
        rowKey: str(body.rowKey, 100),
      }),
    };
  }

  if (path === '/vault/registers/file') {
    const file =
      body.kind === 'template'
        ? await registerTemplate(target)
        : body.kind === 'export'
          ? await exportRegisters(root, target)
          : null;
    if (!file) return { status: 400, json: { error: 'BAD_REQUEST' } };
    return {
      status: 200,
      json: { fileName: file.fileName, contentBase64: file.bytes.toString('base64') },
    };
  }

  if (path === '/vault/registers/save') {
    if (target === 'all') return { status: 400, json: { error: 'BAD_REQUEST' } };
    const op = body.op === 'update' ? 'update' : body.op === 'create' ? 'create' : null;
    const values = body.values;
    if (!op || !values || typeof values !== 'object' || Array.isArray(values)) {
      return { status: 400, json: { error: 'BAD_REQUEST' } };
    }
    const saved = await saveRegisterEntry(
      root,
      target,
      {
        op,
        rowKey: str(body.rowKey, 100),
        expectedHash: str(body.expectedHash, 100),
        values: values as Record<string, unknown>,
      },
      new Date(),
      options.log,
    );
    return { status: 200, json: saved };
  }

  // import
  if (body.phase === 'preview') {
    const fileName = (str(body.fileName, 200) ?? 'upload.xlsx').replace(/[\\/]/g, '_');
    const b64 = body.fileBase64;
    if (typeof b64 !== 'string' || b64.length === 0) {
      return { status: 400, json: { error: 'BAD_REQUEST' } };
    }
    const bytes = Buffer.from(b64, 'base64');
    return { status: 200, json: await previewRegisterImport(root, target, fileName, bytes) };
  }
  if (body.phase === 'commit') {
    const importId = str(body.importId, 64);
    if (!importId) return { status: 400, json: { error: 'BAD_REQUEST' } };
    const mode = body.mode === 'update' ? 'update' : body.mode === 'add' ? 'add' : 'skip';
    return {
      status: 200,
      json: await commitRegisterImport(root, importId, mode, target, new Date(), options.log),
    };
  }
  return { status: 400, json: { error: 'BAD_REQUEST' } };
}
