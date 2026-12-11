import { Injectable } from '@nestjs/common';
import type { RegisterFieldValues, RegisterKey } from '@dpdp/shared';
import { TenantDatabaseService } from '../../database/database.service';

export interface RegisterDetailsRow {
  register: RegisterKey;
  record_id: string;
  version: number;
  fields: RegisterFieldValues;
  reason: string | null;
  created_by: string | null;
  created_at: Date;
}

const COLS = 'register, record_id, version, fields, reason, created_by, created_at';

/**
 * `register_record_details` — append-only versions (no UPDATE grant). The
 * current values of a record are its highest version. Tenant-scoped by RLS.
 */
@Injectable()
export class RegisterDetailsRepository {
  constructor(private readonly db: TenantDatabaseService) {}

  current(register: RegisterKey, recordId: string): Promise<RegisterDetailsRow | null> {
    return this.db.withTenant(async (client) => {
      const { rows } = await client.query<RegisterDetailsRow>(
        `SELECT ${COLS} FROM register_record_details
          WHERE register = $1 AND record_id = $2
          ORDER BY version DESC LIMIT 1`,
        [register, recordId],
      );
      return rows[0] ?? null;
    });
  }

  /** Current version of every record of one register, keyed by record id. */
  currentAll(register: RegisterKey): Promise<Map<string, RegisterDetailsRow>> {
    return this.db.withTenant(async (client) => {
      const { rows } = await client.query<RegisterDetailsRow>(
        `SELECT DISTINCT ON (record_id) ${COLS} FROM register_record_details
          WHERE register = $1
          ORDER BY record_id, version DESC`,
        [register],
      );
      return new Map(rows.map((r) => [r.record_id, r]));
    });
  }

  /**
   * Appends the next version. The (tenant, register, record, version) unique
   * key makes two concurrent saves fail cleanly instead of both "winning";
   * the caller retries once with the fresh version number.
   */
  append(input: {
    register: RegisterKey;
    recordId: string;
    fields: RegisterFieldValues;
    reason: string | null;
    createdBy: string | null;
  }): Promise<RegisterDetailsRow> {
    return this.db.withTenant(async (client) => {
      const { rows } = await client.query<RegisterDetailsRow>(
        `INSERT INTO register_record_details (register, record_id, version, fields, reason, created_by)
         SELECT $1, $2, COALESCE(MAX(version), 0) + 1, $3::jsonb, $4, $5
           FROM register_record_details WHERE register = $1 AND record_id = $2
         RETURNING ${COLS}`,
        [
          input.register,
          input.recordId,
          JSON.stringify(input.fields),
          input.reason,
          input.createdBy,
        ],
      );
      return rows[0]!;
    });
  }
}
