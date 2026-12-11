import { Controller, Get, Param, UseGuards } from '@nestjs/common';
import { TenantGuard } from '../../tenancy/tenant.guard';
import { ConsentRegisterService } from './consent-register.service';

/**
 * The Consent Register list + one record's platform-held details (metadata
 * only). The customer's submitted values are not served here: the browser
 * reads them live from the tenant's own Gateway (see RegistersModule's
 * POST /consent/vault/pairing). Reads are never audited (GET).
 */
@Controller('consent/register')
@UseGuards(TenantGuard)
export class ConsentRegisterController {
  constructor(private readonly register: ConsentRegisterService) {}

  @Get()
  async list() {
    return { items: await this.register.list() };
  }

  @Get(':consentRefId')
  async get(@Param('consentRefId') consentRefId: string) {
    return { item: await this.register.get(consentRefId) };
  }
}
