import { Injectable } from '@nestjs/common';
import { TenantDatabaseService } from '../../database/database.service';

export interface ProcessorRow {
  id: string;
  vendor_no: number;
  status: 'active' | 'removed';
  removed_reason: string | null;
  removed_at: Date | null;
  created_by: string | null;
  created_at: Date;
  updated_at: Date;
}

const COLS =
  'id, vendor_no, status, removed_reason, removed_at, created_by, created_at, updated_at';

/** `third_party_processors` — identities only; fields are versioned elsewhere. RLS-scoped. */
@Injectable()
export class ProcessorsRepository {
  constructor(private readonly db: TenantDatabaseService) {}

  list(includeRemoved: boolean): Promise<ProcessorRow[]> {
    return this.db.withTenant(async (client) => {
      const { rows } = await client.query<ProcessorRow>(
        `SELECT ${COLS} FROM third_party_processors
          WHERE $1::boolean OR status = 'active'
          ORDER BY vendor_no`,
        [includeRemoved],
      );
      return rows;
    });
  }

  find(id: string): Promise<ProcessorRow | null> {
    return this.db.withTenant(async (client) => {
      const { rows } = await client.query<ProcessorRow>(
        `SELECT ${COLS} FROM third_party_processors WHERE id = $1`,
        [id],
      );
      return rows[0] ?? null;
    });
  }

  /** Next Vendor ID number for this tenant (unique key guards a race). */
  create(createdBy: string | null): Promise<ProcessorRow> {
    return this.db.withTenant(async (client) => {
      const { rows } = await client.query<ProcessorRow>(
        `INSERT INTO third_party_processors (vendor_no, created_by)
         SELECT COALESCE(MAX(vendor_no), 0) + 1, $1 FROM third_party_processors
         RETURNING ${COLS}`,
        [createdBy],
      );
      return rows[0]!;
    });
  }

  touch(id: string): Promise<void> {
    return this.db.withTenant(async (client) => {
      await client.query(`UPDATE third_party_processors SET updated_at = now() WHERE id = $1`, [
        id,
      ]);
    });
  }

  remove(id: string, reason: string, removedBy: string): Promise<ProcessorRow | null> {
    return this.db.withTenant(async (client) => {
      const { rows } = await client.query<ProcessorRow>(
        `UPDATE third_party_processors
            SET status = 'removed', removed_reason = $2, removed_at = now(), removed_by = $3
          WHERE id = $1 AND status = 'active'
          RETURNING ${COLS}`,
        [id, reason, removedBy],
      );
      return rows[0] ?? null;
    });
  }
}
