import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import {
  currentRegisterFields,
  formatVendorId,
  PROCESSOR_STATUSES,
  VENDOR_CODE_RE,
  validateRegisterFields,
  type ProcessorImportResult,
  type ThirdPartyProcessor,
} from '@dpdp/shared';
import { AuditContextService } from '../audit/audit-context.service';
import { TenantContextService } from '../../tenancy/tenant-context.service';
import { RegisterDetailsService } from '../registers/register-details.service';
import { ProcessorsRepository, type ProcessorRow } from './processors.repository';

/**
 * Third Party Processor Register. A processor is an identity (Vendor ID
 * VND-001, VND-002… per tenant, or the Vendor ID an Excel import brought)
 * plus its register fields (the 21 columns after Vendor ID — Risk Rating is
 * recorded by the business, never calculated or required), which are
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
    const { row, values, version } = await this.insert(fields, null, 'Processor added.');
    this.audit.annotate({
      targetType: 'third_party_processor',
      targetId: row.id,
      reason: `Processor ${vendorIdOf(row)} added.`,
      beforeState: null,
      afterState: { vendorId: vendorIdOf(row), fields: values },
    });
    return toProcessor(row, values, version);
  }

  /**
   * Bulk import of processor rows parsed by the Gateway from an Excel file
   * (the browser relays them; the platform validates them again here).
   * Duplicates are found by Vendor ID: skipped by default, or their fields
   * updated as a new version when `mode` is 'update'. A removed processor is
   * never revived or changed. Retrying the same file adds nothing twice.
   */
  async importRows(input: unknown, mode: 'skip' | 'update'): Promise<ProcessorImportResult> {
    if (!Array.isArray(input) || input.length === 0) {
      throw new BadRequestException('rows must be a non-empty list.');
    }
    if (input.length > 5000) throw new BadRequestException('At most 5000 rows per import.');
    const existing = new Map(
      (await this.repo.list(true)).map((r) => [vendorIdOf(r).toLowerCase(), r]),
    );
    const result: ProcessorImportResult = { added: 0, updated: 0, skipped: 0, rejected: [] };
    const seen = new Set<string>();
    for (const [i, item] of input.entries()) {
      const raw = (item ?? {}) as { row?: unknown; values?: unknown };
      const rowNo = typeof raw.row === 'number' && Number.isInteger(raw.row) ? raw.row : i + 1;
      const values = { ...((raw.values ?? {}) as Record<string, unknown>) };
      const vendorId = typeof values['Vendor ID'] === 'string' ? values['Vendor ID'].trim() : '';
      delete values['Vendor ID'];
      if (!vendorId) {
        result.rejected.push({ row: rowNo, problem: 'Vendor ID is required to import a row.' });
        continue;
      }
      if (!VENDOR_CODE_RE.test(vendorId)) {
        result.rejected.push({ row: rowNo, problem: `Vendor ID "${vendorId}" is not valid.` });
        continue;
      }
      const key = vendorId.toLowerCase();
      if (seen.has(key)) {
        result.rejected.push({ row: rowNo, problem: `Vendor ID ${vendorId} appears twice.` });
        continue;
      }
      seen.add(key);
      const checked = validateRegisterFields('processors', values);
      if (!checked.ok) {
        result.rejected.push({ row: rowNo, problem: checked.problem });
        continue;
      }
      const found = existing.get(key);
      if (found) {
        if (mode !== 'update' || found.status !== 'active') {
          result.skipped += 1;
          continue;
        }
        await this.details.save('processors', found.id, checked.values, 'Updated by Excel import.');
        await this.repo.touch(found.id);
        result.updated += 1;
        continue;
      }
      const { row } = await this.insert(checked.values, vendorId, 'Added by Excel import.');
      existing.set(vendorIdOf(row).toLowerCase(), row);
      result.added += 1;
    }
    this.audit.annotate({
      targetType: 'third_party_processor_register',
      targetId: 'processors',
      reason: `Excel import: ${result.added} added, ${result.updated} updated, ${result.skipped} skipped, ${result.rejected.length} rejected.`,
      beforeState: null,
      afterState: {
        mode,
        added: result.added,
        updated: result.updated,
        skipped: result.skipped,
        rejected: result.rejected.length,
      },
    });
    return result;
  }

  /** New identity + its first field version (validation failure rolls back the request). */
  private async insert(
    fields: unknown,
    vendorId: string | null,
    reason: string,
  ): Promise<{ row: ProcessorRow; values: Record<string, string>; version: number }> {
    const ctx = this.tenantContext.getOrThrow();
    const asNumber = vendorId ? /^VND-(\d{1,6})$/i.exec(vendorId) : null;
    const opts =
      vendorId && asNumber && formatVendorId(Number(asNumber[1])) === vendorId.toUpperCase()
        ? { vendorNo: Number(asNumber[1]) }
        : vendorId
          ? { vendorCode: vendorId }
          : {};
    let row: ProcessorRow;
    try {
      row = await this.repo.create(ctx.userId, opts);
    } catch (err) {
      if ((err as { code?: string }).code !== '23505') throw err;
      row = await this.repo.create(ctx.userId, opts);
    }
    const d = await this.details.save('processors', row.id, fields, reason);
    return { row, values: d.values, version: d.version };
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
      reason: reason ?? `Processor ${vendorIdOf(row)} marked ${status}.`,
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

function vendorIdOf(row: ProcessorRow): string {
  return row.vendor_code ?? formatVendorId(row.vendor_no);
}

function toProcessor(
  row: ProcessorRow,
  values: Record<string, string>,
  version: number,
): ThirdPartyProcessor {
  return {
    id: row.id,
    vendorId: vendorIdOf(row),
    status: row.status,
    values,
    version,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at?.toISOString() ?? null,
  };
}
