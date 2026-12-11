import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import { GATEWAY_PAIRING_NONCE_TTL_SECONDS, type VaultViewScope } from '@dpdp/shared';
import { AuditContextService } from '../audit/audit-context.service';
import { TenantContextService } from '../../tenancy/tenant-context.service';
import { GatewayService } from '../gateway/gateway.service';
import { ConsentRegisterService } from '../consent/consent-register.service';
import { VaultPairingRepository } from './vault-pairing.repository';

/**
 * Authorises ONE browser read of the local vault through the tenant's own
 * Gateway: the customer's submitted values for one consent record, or the
 * list of customer names for the Consent Register table.
 *
 *   1. staff POST /consent/vault/pairing  -> single-use 60 s nonce (hash stored)
 *   2. browser POST {gateway}/vault/record|names {nonce}
 *   3. Gateway POST /gateway/vault/redeem {nonce} with its device token
 *      -> the scope it may serve (which consent reference)
 *
 * The values travel browser <-> Gateway only (I1 Mode-B style transit); the
 * platform records that the read was authorised (who, which record, when) in
 * the audit chain, never the values.
 */
@Injectable()
export class VaultPairingService {
  constructor(
    private readonly repo: VaultPairingRepository,
    private readonly gateway: GatewayService,
    private readonly consentRegister: ConsentRegisterService,
    private readonly audit: AuditContextService,
    private readonly tenantContext: TenantContextService,
  ) {}

  async create(input: {
    deviceId: string;
    scope: VaultViewScope;
  }): Promise<{ nonce: string; expiresAt: string; deviceId: string }> {
    const ctx = this.tenantContext.getOrThrow();
    const devices = await this.gateway.listDevices();
    const device = devices.find((d) => d.id === input.deviceId);
    if (!device || device.status !== 'active') {
      throw new ForbiddenException('No active Gateway with this id in your workspace.');
    }
    const consentRefId = input.scope.kind === 'record' ? input.scope.consentRefId : null;
    if (consentRefId && !(await this.consentRegister.exists(consentRefId))) {
      throw new NotFoundException('Consent record not found.');
    }
    const nonce = randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + GATEWAY_PAIRING_NONCE_TTL_SECONDS * 1000);
    const row = await this.repo.create({
      userId: ctx.userId,
      deviceId: device.id,
      scope: input.scope.kind,
      consentRefId,
      nonceHash: sha256(nonce),
      expiresAt,
    });
    this.audit.annotate({
      targetType: consentRefId ? 'consent_record' : 'consent_register',
      targetId: consentRefId ?? row.id,
      reason: consentRefId
        ? `Viewing the submitted details of ${consentRefId} from the local vault (Gateway ${device.id}).`
        : `Viewing customer names in the Consent Register from the local vault (Gateway ${device.id}).`,
      afterState: { scope: input.scope.kind, consentRefId, deviceId: device.id },
    });
    return { nonce, expiresAt: expiresAt.toISOString(), deviceId: device.id };
  }

  /** Device side: consume the nonce and tell the Gateway what it may serve. */
  async redeem(deviceId: string, nonce: unknown): Promise<VaultViewScope> {
    if (typeof nonce !== 'string' || nonce.length < 20 || nonce.length > 200) {
      throw new BadRequestException('INVALID_NONCE');
    }
    const row = await this.repo.consume(sha256(nonce), deviceId);
    if (!row) throw new UnauthorizedException('INVALID_NONCE');
    return row.scope === 'record'
      ? { kind: 'record', consentRefId: row.consent_ref_id! }
      : { kind: 'names' };
  }
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}
