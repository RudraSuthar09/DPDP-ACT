import { Injectable, NotFoundException } from '@nestjs/common';
import {
  currentRegisterFields,
  formatVendorId,
  PROCESSOR_STATUSES,
  type ThirdPartyProcessor,
} from '@dpdp/shared';
import { AuditContextService } from '../audit/audit-context.service';
import { TenantContextService } from '../../tenancy/tenant-context.service';
import { RegisterDetailsService } from '../registers/register-details.service';
import { ProcessorsRepository, type ProcessorRow } from './processors.repository';

/**
 * Third Party Processor Register. A processor is an identity (Vendor ID
 * VND-001, VND-002… per tenant) plus its register fields (21 reference
 * columns; Risk Rating was removed 2026-12-11 and survives only in a record's
 * earlier versions), which are
 * versioned in register_record_details like every register's own fields.
 * Never hard-deleted: "remove" is a tombstone with a reason.
 *
 * Separate from Data Inventory → Vendors (the systems/vendors linked to
 * inventory entries); this is the processor register of the reference workbook.
 */
@Injectable()
export class ProcessorsService {
  constructor(
    private readonly repo: ProcessorsRepository,
    private readonly details: RegisterDetailsService,
    private readonly audit: AuditContextService,
    private readonly tenantContext: TenantContextService,
  ) {}

  async list(includeRemoved = false): Promise<ThirdPartyProcessor[]> {
    const [rows, values] = [
      await this.repo.list(includeRemoved),
      await this.details.all('processors'),
    ];
    return rows.map((r) => toProcessor(r, values.get(r.id) ?? {}, 0));
  }

  async get(id: string): Promise<ThirdPartyProcessor> {
    const row = await this.requireRow(id);
    const d = await this.details.get('processors', id);
    return toProcessor(row, d.values, d.version);
  }

  async create(fields: unknown): Promise<ThirdPartyProcessor> {
    const ctx = this.tenantContext.getOrThrow();
    let row: ProcessorRow;
    try {
      row = await this.repo.create(ctx.userId);
    } catch (err) {
      if ((err as { code?: string }).code !== '23505') throw err;
      row = await this.repo.create(ctx.userId);
    }
    // Validates (Processor Name required) — a failure rolls back the whole
    // request, so no processor without fields is ever left behind.
    const d = await this.details.save('processors', row.id, fields, 'Processor added.');
    this.audit.annotate({
      targetType: 'third_party_processor',
      targetId: row.id,
      reason: `Processor ${formatVendorId(row.vendor_no)} added.`,
      beforeState: null,
      afterState: { vendorId: formatVendorId(row.vendor_no), fields: d.values },
    });
    return toProcessor(row, d.values, d.version);
  }

  async update(id: string, fields: unknown, reason: string | null): Promise<ThirdPartyProcessor> {
    const row = await this.requireRow(id);
    if (row.status !== 'active') throw new NotFoundException('This processor has been removed.');
    const d = await this.details.save('processors', id, fields, reason ?? 'Processor updated.');
    await this.repo.touch(id);
    return toProcessor(row, d.values, d.version);
  }

  /**
   * Activate / deactivate: the operational "Status" field, changed on its own
   * (every other current field is kept as it is). A new version, audited with
   * the before/after status. Deactivating keeps the record and its history.
   */
  async setStatus(
    id: string,
    status: (typeof PROCESSOR_STATUSES)[number],
    reason: string | null,
  ): Promise<ThirdPartyProcessor> {
    const row = await this.requireRow(id);
    if (row.status !== 'active') throw new NotFoundException('This processor has been removed.');
    const current = await this.details.get('processors', id);
    const before = current.values['Status'] ?? null;
    const d = await this.details.save(
      'processors',
      id,
      { ...currentRegisterFields('processors', current.values), Status: status },
      reason ?? `Processor marked ${status}.`,
    );
    await this.repo.touch(id);
    this.audit.annotate({
      targetType: 'third_party_processor',
      targetId: id,
      reason: reason ?? `Processor ${formatVendorId(row.vendor_no)} marked ${status}.`,
      beforeState: { status: before },
      afterState: { status },
    });
    return toProcessor(row, d.values, d.version);
  }

  async remove(id: string, reason: string): Promise<ThirdPartyProcessor> {
    const ctx = this.tenantContext.getOrThrow();
    const removed = await this.repo.remove(id, reason, ctx.userId);
    if (!removed) throw new NotFoundException('Processor not found or already removed.');
    const d = await this.details.get('processors', id);
    this.audit.annotate({
      targetType: 'third_party_processor',
      targetId: id,
      reason,
      beforeState: { status: 'active' },
      afterState: { status: 'removed' },
    });
    return toProcessor(removed, d.values, d.version);
  }

  private async requireRow(id: string): Promise<ProcessorRow> {
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new NotFoundException('Processor not found.');
    const row = await this.repo.find(id);
    if (!row) throw new NotFoundException('Processor not found.');
    return row;
  }
}

function toProcessor(
  row: ProcessorRow,
  values: Record<string, string>,
  version: number,
): ThirdPartyProcessor {
  return {
    id: row.id,
    vendorId: formatVendorId(row.vendor_no),
    status: row.status,
    values,
    version,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at?.toISOString() ?? null,
  };
}
