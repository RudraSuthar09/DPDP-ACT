import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import { PROCESSOR_STATUSES } from '@dpdp/shared';
import { TenantGuard } from '../../tenancy/tenant.guard';
import { Roles } from '../identity/rbac/roles.decorator';
import { Audited } from '../audit/audited.decorator';
import { ProcessorsService } from './processors.service';

const PROCESSOR_EDITORS = ['owner', 'dpo', 'compliance_officer'] as const;

/** Third Party Processor Register — every write audited (S5). */
@Controller('processors')
@UseGuards(TenantGuard)
export class ProcessorsController {
  constructor(private readonly processors: ProcessorsService) {}

  @Get()
  async list(@Query('includeRemoved') includeRemoved?: string) {
    return { processors: await this.processors.list(includeRemoved === 'true') };
  }

  @Get(':id')
  async get(@Param('id') id: string) {
    return { processor: await this.processors.get(id) };
  }

  @Post()
  @Roles(...PROCESSOR_EDITORS)
  @Audited('processor.created')
  @HttpCode(HttpStatus.CREATED)
  async create(@Body() body: unknown) {
    return { processor: await this.processors.create(fieldsOf(body)) };
  }

  /** POST /processors/import {rows:[{row, values}], mode:'skip'|'update'} — rows the
   *  Gateway parsed from an Excel file; validated again here. */
  @Post('import')
  @Roles(...PROCESSOR_EDITORS)
  @Audited('processor.imported')
  @HttpCode(HttpStatus.OK)
  async import(@Body() body: unknown) {
    const raw = (body ?? {}) as { rows?: unknown; mode?: unknown };
    const mode = raw.mode === 'update' ? 'update' : 'skip';
    return { result: await this.processors.importRows(raw.rows, mode) };
  }

  @Put(':id')
  @Roles(...PROCESSOR_EDITORS)
  @Audited('processor.updated')
  async update(@Param('id') id: string, @Body() body: unknown) {
    return { processor: await this.processors.update(id, fieldsOf(body), reasonOf(body)) };
  }

  /** Activate / deactivate (operational status). */
  @Post(':id/status')
  @Roles(...PROCESSOR_EDITORS)
  @Audited('processor.status_changed')
  @HttpCode(HttpStatus.OK)
  async setStatus(@Param('id') id: string, @Body() body: unknown) {
    const status = (body as { status?: unknown } | null)?.status;
    if (typeof status !== 'string' || !(PROCESSOR_STATUSES as readonly string[]).includes(status)) {
      throw new BadRequestException(`status must be one of: ${PROCESSOR_STATUSES.join(', ')}.`);
    }
    return {
      processor: await this.processors.setStatus(
        id,
        status as (typeof PROCESSOR_STATUSES)[number],
        reasonOf(body),
      ),
    };
  }

  @Post(':id/remove')
  @Roles(...PROCESSOR_EDITORS)
  @Audited('processor.removed')
  @HttpCode(HttpStatus.OK)
  async remove(@Param('id') id: string, @Body() body: unknown) {
    const reason = reasonOf(body);
    if (!reason || reason.length < 3) {
      throw new BadRequestException(
        'A reason (at least 3 characters) is required to remove a processor.',
      );
    }
    return { processor: await this.processors.remove(id, reason) };
  }
}

function fieldsOf(body: unknown): unknown {
  if (!body || typeof body !== 'object') throw new BadRequestException('Body must be an object.');
  return (body as { fields?: unknown }).fields;
}

function reasonOf(body: unknown): string | null {
  const r = (body as { reason?: unknown } | null)?.reason;
  if (r === undefined || r === null) return null;
  if (typeof r !== 'string' || r.length > 500)
    throw new BadRequestException('reason must be text (max 500).');
  return r.trim() || null;
}
