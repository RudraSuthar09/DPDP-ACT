import { Injectable } from '@nestjs/common';
import { TenantDatabaseService } from '../../database/database.service';

export interface VaultPairingRow {
  id: string;
  tenant_id: string;
  user_id: string;
  device_id: string;
  scope: 'record' | 'names' | 'register-read' | 'register-write';
  register: string | null;
  consent_ref_id: string | null;
  expires_at: Date;
  consumed_at: Date | null;
}

const COLS =
  'id, tenant_id, user_id, device_id, scope, register, consent_ref_id, expires_at, consumed_at';

/** `gateway_vault_pairings` — hashes only; RLS-scoped. */
@Injectable()
export class VaultPairingRepository {
  constructor(private readonly db: TenantDatabaseService) {}

  create(input: {
    userId: string;
    deviceId: string;
    scope: VaultPairingRow['scope'];
    register: string | null;
    consentRefId: string | null;
    nonceHash: string;
    expiresAt: Date;
  }): Promise<VaultPairingRow> {
    return this.db.withTenant(async (client) => {
      const { rows } = await client.query<VaultPairingRow>(
        `INSERT INTO gateway_vault_pairings (user_id, device_id, scope, consent_ref_id, nonce_hash, expires_at, register)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING ${COLS}`,
        [
          input.userId,
          input.deviceId,
          input.scope,
          input.consentRefId,
          input.nonceHash,
          input.expiresAt,
          input.register,
        ],
      );
      return rows[0]!;
    });
  }

  /** Atomically consumes an unexpired, unconsumed nonce bound to this device. */
  consume(nonceHash: string, deviceId: string): Promise<VaultPairingRow | null> {
    return this.db.withTenant(async (client) => {
      const { rows } = await client.query<VaultPairingRow>(
        `UPDATE gateway_vault_pairings SET consumed_at = now()
          WHERE nonce_hash = $1 AND device_id = $2 AND consumed_at IS NULL AND expires_at > now()
          RETURNING ${COLS}`,
        [nonceHash, deviceId],
      );
      return rows[0] ?? null;
    });
  }
}
