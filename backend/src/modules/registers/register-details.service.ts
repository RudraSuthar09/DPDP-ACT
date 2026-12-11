import { BadRequestException, Injectable } from '@nestjs/common';
import {
  validateRegisterFields,
  type RegisterFieldValues,
  type RegisterKey,
  type RegisterRecordDetails,
} from '@dpdp/shared';
import { AuditContextService } from '../audit/audit-context.service';
import { TenantContextService } from '../../tenancy/tenant-context.service';
import { RegisterDetailsRepository, type RegisterDetailsRow } from './register-details.repository';

/**
 * The register fields a module does not model itself (source = 'manual' in
 * shared/src/registers.ts). Every save is a new append-only version carrying
 * actor, time and reason; before/after go to the S5 audit chain through the
 * route's @Audited annotation. Register metadata only — 'vault' columns
 * (personal values) are rejected by validateRegisterFields because they are
 * not editable fields.
 *
 * Record existence is checked by the caller (RegistersController /
 * ProcessorsService), which knows each register's own module.
 */
@Injectable()
export class RegisterDetailsService {
  constructor(
    private readonly repo: RegisterDetailsRepository,
    private readonly audit: AuditContextService,
    private readonly tenantContext: TenantContextService,
  ) {}

  async get(register: RegisterKey, recordId: string): Promise<RegisterRecordDetails> {
    return toDetails(register, recordId, await this.repo.current(register, recordId));
  }

  async all(register: RegisterKey): Promise<Map<string, RegisterFieldValues>> {
    const rows = await this.repo.currentAll(register);
    return new Map([...rows].map(([id, row]) => [id, row.fields ?? {}]));
  }

  /** Validates and appends a new version. Returns the new current details. */
  async save(
    register: RegisterKey,
    recordId: string,
    input: unknown,
    reason: string | null,
  ): Promise<RegisterRecordDetails> {
    const before = await this.repo.current(register, recordId);
    const checked = validateRegisterFields(register, input, before?.fields ?? {});
    if (!checked.ok) throw new BadRequestException(checked.problem);
    const ctx = this.tenantContext.getOrThrow();

    let row: RegisterDetailsRow;
    try {
      row = await this.repo.append({
        register,
        recordId,
        fields: checked.values,
        reason,
        createdBy: ctx.userId,
      });
    } catch (err) {
      // Concurrent save took the same version number: retry once.
      if ((err as { code?: string }).code !== '23505') throw err;
      row = await this.repo.append({
        register,
        recordId,
        fields: checked.values,
        reason,
        createdBy: ctx.userId,
      });
    }

    this.audit.annotate({
      targetType: `register_${register}`,
      targetId: recordId,
      reason: reason ?? `Register details updated (version ${row.version}).`,
      beforeState: { fields: before?.fields ?? {}, version: before?.version ?? 0 },
      afterState: { fields: row.fields, version: row.version },
    });
    return toDetails(register, recordId, row);
  }
}

function toDetails(
  register: RegisterKey,
  recordId: string,
  row: RegisterDetailsRow | null,
): RegisterRecordDetails {
  return {
    register,
    recordId,
    values: row?.fields ?? {},
    version: row?.version ?? 0,
    updatedAt: row?.created_at.toISOString() ?? null,
    updatedBy: row?.created_by ?? null,
  };
}
