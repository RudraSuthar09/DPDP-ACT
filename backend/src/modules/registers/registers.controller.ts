import {
  BadRequestException,
  Body,
  ForbiddenException,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Put,
  Req,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { REGISTERS, isRegisterKey, type RegisterKey, type VaultViewScope } from '@dpdp/shared';
import { TenantGuard } from '../../tenancy/tenant.guard';
import { TenantContextService } from '../../tenancy/tenant-context.service';
import type { RequestWithGatewayDevice } from '../../tenancy/gateway-device.middleware';
import { AllowGatewayDevice, Roles } from '../identity/rbac/roles.decorator';
import { Audited } from '../audit/audited.decorator';
import { RegisterDetailsService } from './register-details.service';
import { RegisterRowsService } from './register-rows.service';
import { VaultPairingService } from './vault-pairing.service';

/** Who may edit register fields — per register, mirroring each module's own handlers. */
const EDITORS: Record<RegisterKey, readonly string[]> = {
  consent: ['owner', 'dpo', 'compliance_officer'],
  inventory: ['owner', 'dpo', 'compliance_officer'],
  breach: ['owner', 'dpo', 'compliance_officer'],
  dpr: ['owner', 'dpo', 'compliance_officer', 'grievance_officer'],
  grievance: ['owner', 'dpo', 'compliance_officer', 'grievance_officer'],
  processors: ['owner', 'dpo', 'compliance_officer'],
  checklist: ['owner', 'dpo', 'compliance_officer'],
};

/** Who may READ a register's workbook from the vault (role-gated like the module pages). */
function canReadRegister(key: RegisterKey | 'all', role: string): boolean {
  if (['owner', 'dpo', 'compliance_officer'].includes(role)) return true;
  return role === 'grievance_officer' && (key === 'dpr' || key === 'grievance');
}

/** Who may CHANGE a register's workbook (add record, edit, import). */
function canWriteRegister(key: RegisterKey | 'all', role: string): boolean {
  if (key === 'all') return ['owner', 'dpo', 'compliance_officer'].includes(role);
  return EDITORS[key].includes(role);
}

/** Who may open a customer's submitted values from the vault. */
const VAULT_VIEWERS = ['owner', 'dpo', 'compliance_officer'] as const;

/**
 * Staff surface of the six registers: one record's full register row
 * (all reference columns) and its editable register fields.
 */
@Controller('registers')
@UseGuards(TenantGuard)
export class RegistersController {
  constructor(
    private readonly rows: RegisterRowsService,
    private readonly details: RegisterDetailsService,
    private readonly tenantContext: TenantContextService,
    private readonly pairing: VaultPairingService,
  ) {}

  /**
   * POST /registers/:register/vault/pairing {deviceId, access}
   * One single-use nonce for one read (or one change) of a register workbook
   * held in the local vault. `register` may be "all" (complete template /
   * complete-workbook import / export of every register).
   */
  @Post(':register/vault/pairing')
  @Roles('owner', 'dpo', 'compliance_officer', 'grievance_officer')
  @Audited('register.vault_access.authorised')
  @HttpCode(HttpStatus.CREATED)
  async vaultPairing(@Param('register') register: string, @Body() body: unknown) {
    const key: RegisterKey | 'all' = register === 'all' ? 'all' : registerKey(register);
    const raw = (body ?? {}) as { deviceId?: unknown; access?: unknown };
    if (typeof raw.deviceId !== 'string' || !/^[0-9a-f-]{36}$/i.test(raw.deviceId)) {
      throw new BadRequestException('deviceId is required.');
    }
    const access = raw.access === 'write' ? 'write' : raw.access === 'read' ? 'read' : null;
    if (!access) throw new BadRequestException('access must be "read" or "write".');
    const role = this.tenantContext.getOrThrow().role;
    const allowed = access === 'write' ? canWriteRegister(key, role) : canReadRegister(key, role);
    if (!allowed) throw new ForbiddenException('Your role cannot open this register.');
    return this.pairing.create({
      deviceId: raw.deviceId,
      scope: { kind: 'register', register: key, access },
    });
  }

  @Get(':register/records/:recordId')
  async record(@Param('register') register: string, @Param('recordId') recordId: string) {
    const key = registerKey(register);
    const rows = await this.rows.rows(key, checkId(recordId));
    return {
      register: key,
      recordId,
      columns: REGISTERS[key].columns,
      rows,
      details: await this.details.get(key, recordId),
    };
  }

  @Put(':register/records/:recordId/details')
  @Roles('owner', 'dpo', 'compliance_officer', 'grievance_officer')
  @Audited('register.details.updated')
  async save(
    @Param('register') register: string,
    @Param('recordId') recordId: string,
    @Body() body: unknown,
  ) {
    const key = registerKey(register);
    if (key === 'processors') {
      throw new BadRequestException('Edit processors at /processors/:id.');
    }
    const role = this.tenantContext.getOrThrow().role;
    if (!EDITORS[key].includes(role)) {
      throw new ForbiddenException('Your role cannot edit this register.');
    }
    await this.rows.assertRecord(key, checkId(recordId));
    const raw = (body ?? {}) as { fields?: unknown; reason?: unknown };
    const reason = typeof raw.reason === 'string' ? raw.reason.trim().slice(0, 500) || null : null;
    return { details: await this.details.save(key, recordId, raw.fields, reason) };
  }
}

/** POST /consent/vault/pairing — staff authorise one live read of the vault. */
@Controller('consent/vault')
@UseGuards(TenantGuard)
export class ConsentVaultController {
  constructor(private readonly pairing: VaultPairingService) {}

  @Post('pairing')
  @Roles(...VAULT_VIEWERS)
  @Audited('consent.vault_view.authorised')
  @HttpCode(HttpStatus.CREATED)
  async create(@Body() body: unknown) {
    const raw = (body ?? {}) as { deviceId?: unknown; consentRefId?: unknown; scope?: unknown };
    if (typeof raw.deviceId !== 'string' || !/^[0-9a-f-]{36}$/i.test(raw.deviceId)) {
      throw new BadRequestException('deviceId is required.');
    }
    let scope: VaultViewScope;
    if (raw.scope === 'names') scope = { kind: 'names' };
    else if (typeof raw.consentRefId === 'string' && /^CR-[A-Z0-9]{8}$/.test(raw.consentRefId)) {
      scope = { kind: 'record', consentRefId: raw.consentRefId };
    } else
      throw new BadRequestException('consentRefId (CR-XXXXXXXX) or scope "names" is required.');
    return this.pairing.create({ deviceId: raw.deviceId, scope });
  }
}

/** Device-facing (enrolled Gateway, device token) — tenant-scoped by the token. */
@Controller('gateway')
export class RegistersGatewayController {
  constructor(
    private readonly rows: RegisterRowsService,
    private readonly pairing: VaultPairingService,
  ) {}

  /** Rows for the consolidated workbooks. No personal value from the vault
   *  is in here; the Gateway adds those locally. */
  @Get('registers/snapshot')
  @UseGuards(TenantGuard)
  @AllowGatewayDevice()
  async snapshot(@Req() req: RequestWithGatewayDevice) {
    requireDevice(req);
    return this.rows.snapshot();
  }

  @Post('vault/redeem')
  @UseGuards(TenantGuard)
  @AllowGatewayDevice()
  @Audited('consent.vault_view.redeemed')
  @HttpCode(HttpStatus.OK)
  async redeem(@Req() req: RequestWithGatewayDevice, @Body() body: unknown) {
    const nonce = (body as { nonce?: unknown } | null)?.nonce;
    return { scope: await this.pairing.redeem(requireDevice(req), nonce) };
  }
}

function registerKey(value: string): RegisterKey {
  if (!isRegisterKey(value)) throw new BadRequestException('Unknown register.');
  return value;
}

function checkId(id: string): string {
  if (!/^[A-Za-z0-9:-]{3,100}$/.test(id)) throw new BadRequestException('Invalid record id.');
  return id;
}

function requireDevice(req: RequestWithGatewayDevice): string {
  if (!req.gatewayDeviceId) throw new UnauthorizedException('A valid device token is required.');
  return req.gatewayDeviceId;
}
