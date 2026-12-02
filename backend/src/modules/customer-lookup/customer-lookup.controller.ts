import {
  BadRequestException,
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Post,
  UseGuards,
} from '@nestjs/common';
import { TenantGuard } from '../../tenancy/tenant.guard';
import { TenantContextService } from '../../tenancy/tenant-context.service';
import { Roles } from '../identity/rbac/roles.decorator';
import { Audited } from '../audit/audited.decorator';
import { AuditContextService } from '../audit/audit-context.service';
import {
  CustomerRecordsService,
  LOOKUP_KEYS,
  type LookupKey,
} from '../consent/customer-records.service';
import { DPRequestService } from '../dprequest/dprequest.service';
import { VaultTasksService } from '../vault-tasks/vault-tasks.service';

const LOOKUP_ROLES = ['owner', 'dpo', 'compliance_officer'] as const;

/**
 * Customer Detail Lookup (Phase 3): find one person by consent reference,
 * subject key, local reference (folio / client code) or contact, and see their
 * consent history, purpose statuses, rights requests, vault receipts/files and
 * withdrawal/erasure tasks — metadata only; values stay in the local vault.
 *
 * POST, not GET: the lookup value (possibly a phone number) must never land
 * in a URL or access log, and looking a person up is itself an audited act.
 * The audit entry records HOW the lookup was made and the pseudonymous keys
 * it matched — never the value typed.
 */
@Controller('consent/lookup')
@UseGuards(TenantGuard)
export class CustomerLookupController {
  constructor(
    private readonly records: CustomerRecordsService,
    private readonly requests: DPRequestService,
    private readonly vaultTasks: VaultTasksService,
    private readonly audit: AuditContextService,
    private readonly tenantContext: TenantContextService,
  ) {}

  @Post()
  @Roles(...LOOKUP_ROLES)
  @Audited('consent.customer.looked_up')
  @HttpCode(HttpStatus.OK)
  async lookup(@Body() body: unknown) {
    const { by, value } = parseLookup(body);
    const subjectKeys = await this.records.resolve(by, value);
    const matches = [];
    for (const key of subjectKeys) {
      matches.push({
        ...(await this.records.recordsFor(key)),
        requests: await this.requests.requestsForSubject(key),
        vaultTasks: await this.vaultTasks.listForSubject(key),
      });
    }
    this.audit.annotate({
      targetType: 'consent_subject',
      targetId: subjectKeys[0] ?? 'none',
      reason: `Customer lookup by ${by}`,
      afterState: { by, matches: subjectKeys.length, subjectKeys },
    });
    return { matches };
  }

  /** Staff ask the Gateway to erase a person's vault records (e.g. a request
   *  made at the front desk). Records required for service / by law are held. */
  @Post('erasure')
  @Roles(...LOOKUP_ROLES)
  @Audited('vault.task.erasure_requested')
  @HttpCode(HttpStatus.CREATED)
  async requestErasure(@Body() body: unknown) {
    const obj = asObject(body);
    const subjectKey = typeof obj['subjectKey'] === 'string' ? obj['subjectKey'].toLowerCase() : '';
    if (!/^[0-9a-f]{64}$/.test(subjectKey))
      throw new BadRequestException('subjectKey must be a 64-character subject key.');
    const reason = typeof obj['reason'] === 'string' ? obj['reason'].trim().slice(0, 500) : '';
    if (reason.length < 3) throw new BadRequestException('Give a short reason for the erasure.');
    if (!(await this.records.hasVaultRecords(subjectKey))) {
      throw new NotFoundException(
        'No form submission is recorded for this person, so the vault holds nothing to erase.',
      );
    }
    const task = await this.vaultTasks.queueErasure({
      subjectRef: subjectKey,
      requestTicketId: null,
      requestReference: null,
      reason,
      createdBy: this.tenantContext.getOrThrow().userId ?? null,
    });
    this.audit.annotate({
      targetType: 'consent_subject',
      targetId: subjectKey,
      reason,
      afterState: { vaultTaskId: task?.id ?? null, kind: 'ERASURE' },
    });
    return { task };
  }
}

function asObject(body: unknown): Record<string, unknown> {
  return typeof body === 'object' && body !== null && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : {};
}

function parseLookup(body: unknown): { by: LookupKey; value: string } {
  const obj = asObject(body);
  const by = obj['by'];
  const value = obj['value'];
  if (typeof by !== 'string' || !(LOOKUP_KEYS as readonly string[]).includes(by)) {
    throw new BadRequestException(`by must be one of: ${LOOKUP_KEYS.join(', ')}.`);
  }
  if (typeof value !== 'string') throw new BadRequestException('value is required.');
  return { by: by as LookupKey, value };
}
