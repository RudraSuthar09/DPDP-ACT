import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Req,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { TenantGuard } from '../../tenancy/tenant.guard';
import type { RequestWithGatewayDevice } from '../../tenancy/gateway-device.middleware';
import type { RequestWithGatewayEnrollment } from '../../tenancy/gateway-enrollment.middleware';
import { Roles, AllowGatewayDevice } from '../identity/rbac/roles.decorator';
import { Audited } from '../audit/audited.decorator';
import { CapabilityGuard } from '../capability/capability.guard';
import { RequireCapability } from '../capability/capability.decorator';
import { GatewayService } from './gateway.service';
import {
  parseCreateEnrollment,
  parseCreatePairing,
  parseHeartbeat,
  parseRedeemPairing,
  parseRefreshSession,
  parseRevokeReason,
  parseSetEndpoint,
  parseSetInstallation,
} from './gateway.dto';

const MANAGE = ['owner', 'dpo', 'compliance_officer'] as const;

/**
 * The Gateway CONTROL PLANE (Phase 3C). Two kinds of caller, never mixed:
 *
 *   STAFF (browser, normal access-token + RBAC): issue an enrolment code, create
 *   a pairing nonce for a source+device, list/revoke devices.
 *
 *   DEVICE (an enrolled Gateway, outbound HTTPS): enrol (with an enrolment code),
 *   heartbeat, redeem a pairing → session, refresh a session, de-enrol. These
 *   carry a `x-gateway-enrollment-code` or `x-gateway-device-token` header (NOT a
 *   human JWT); the tenancy middleware establishes their context.
 *
 * THERE IS NO RAW-DATA ROUTE HERE, AND THERE MUST NEVER BE ONE. This controller
 * moves ids, hashes and metadata only — no /source/read, no /rows, no /data. The
 * data plane (browser ↔ Gateway, direct) is a separate, later capability and
 * never routes customer values through this central API (I1).
 */
@Controller('gateway')
export class GatewayController {
  constructor(private readonly gateway: GatewayService) {}

  // --- staff ---------------------------------------------------------------

  @Post('enrollments')
  @UseGuards(TenantGuard, CapabilityGuard)
  @RequireCapability('enterpriseGateway')
  @Roles(...MANAGE)
  @Audited('gateway.enrollment.created')
  @HttpCode(HttpStatus.CREATED)
  async createEnrollment(@Body() body: unknown) {
    const { label } = parseCreateEnrollment(body);
    return this.gateway.createEnrollment(label);
  }

  @Get('devices')
  @UseGuards(TenantGuard, CapabilityGuard)
  @RequireCapability('enterpriseGateway')
  @Roles(...MANAGE)
  async listDevices() {
    return { devices: await this.gateway.listDevices() };
  }

  @Post('pairings')
  @UseGuards(TenantGuard, CapabilityGuard)
  @RequireCapability('enterpriseGateway')
  @Roles(...MANAGE)
  @Audited('gateway.pairing.created')
  @HttpCode(HttpStatus.OK)
  async createPairing(@Body() body: unknown) {
    const { sourceId, deviceId } = parseCreatePairing(body);
    return this.gateway.createPairing(sourceId, deviceId);
  }

  @Post('devices/:id/revoke')
  @UseGuards(TenantGuard, CapabilityGuard)
  @RequireCapability('enterpriseGateway')
  @Roles(...MANAGE)
  @Audited('gateway.device.revoked')
  @HttpCode(HttpStatus.OK)
  async revokeDevice(@Param('id') id: string, @Body() body: unknown) {
    const { reason } = parseRevokeReason(body);
    return this.gateway.revokeDevice(id, reason);
  }

  /**
   * Phase 3G-2.5: the tenant's one active Gateway (or null) — what the browser
   * loads on every visit to "reconnect" without re-pairing. A plain metadata
   * read; the browser separately calls the returned endpoint's own /health.
   */
  @Get('devices/active')
  @UseGuards(TenantGuard, CapabilityGuard)
  @RequireCapability('enterpriseGateway')
  @Roles(...MANAGE)
  async getActiveDevice() {
    return { device: await this.gateway.getActiveDevice() };
  }

  /**
   * Phase 3G-2.5: set/clear the browser-facing endpoint for the active,
   * already-enrolled Gateway. Config only (a URL) — never a credential, never
   * the security identity (unaffected: still the device key + token).
   */
  @Patch('devices/:id/endpoint')
  @UseGuards(TenantGuard, CapabilityGuard)
  @RequireCapability('enterpriseGateway')
  @Roles(...MANAGE)
  @Audited('gateway.device.endpoint_set')
  async setEndpoint(@Param('id') id: string, @Body() body: unknown) {
    const { endpoint } = parseSetEndpoint(body);
    return this.gateway.setEndpoint(id, endpoint);
  }

  /**
   * Locked architecture §5/§11: link (or clear) the Installation this already-
   * enrolled Gateway runs inside. Config only — the device's security identity
   * (public key / device token) is entirely unaffected. Linking to a
   * `client_server` (Enterprise) installation is capability-gated inside
   * GatewayService (data-dependent on the target installation).
   */
  @Patch('devices/:id/installation')
  @UseGuards(TenantGuard)
  @Roles(...MANAGE)
  @Audited('gateway.device.installation_set')
  async setInstallation(@Param('id') id: string, @Body() body: unknown) {
    const { installationId } = parseSetInstallation(body);
    return this.gateway.setInstallation(id, installationId);
  }

  // --- device-facing -------------------------------------------------------

  @Post('enroll')
  @UseGuards(TenantGuard)
  @AllowGatewayDevice()
  @Audited('gateway.device.enrolled')
  @HttpCode(HttpStatus.CREATED)
  async enroll(@Req() req: RequestWithGatewayEnrollment, @Body() body: unknown) {
    if (!req.gatewayEnrollmentId)
      throw new UnauthorizedException('A valid enrolment code is required.');
    return this.gateway.enroll(req.gatewayEnrollmentId, body);
  }

  @Post('heartbeat')
  @UseGuards(TenantGuard)
  @AllowGatewayDevice()
  @Audited('gateway.device.heartbeat')
  @HttpCode(HttpStatus.OK)
  async heartbeat(@Req() req: RequestWithGatewayDevice, @Body() body: unknown) {
    const deviceId = requireDevice(req);
    const { agentVersion, localEndpoint, vault } = parseHeartbeat(body);
    return this.gateway.heartbeat(deviceId, agentVersion, localEndpoint, vault);
  }

  @Post('pair/redeem')
  @UseGuards(TenantGuard)
  @AllowGatewayDevice()
  @Audited('gateway.pairing.redeemed')
  @HttpCode(HttpStatus.OK)
  async redeemPairing(@Req() req: RequestWithGatewayDevice, @Body() body: unknown) {
    const deviceId = requireDevice(req);
    const { nonce, sourceId } = parseRedeemPairing(body);
    return this.gateway.redeemPairing(deviceId, nonce, sourceId);
  }

  @Post('session/refresh')
  @UseGuards(TenantGuard)
  @AllowGatewayDevice()
  @Audited('gateway.session.refreshed')
  @HttpCode(HttpStatus.OK)
  async refreshSession(@Req() req: RequestWithGatewayDevice, @Body() body: unknown) {
    const deviceId = requireDevice(req);
    const { sessionToken } = parseRefreshSession(body);
    return this.gateway.refreshSession(deviceId, sessionToken);
  }

  @Post('deenroll')
  @UseGuards(TenantGuard)
  @AllowGatewayDevice()
  @Audited('gateway.device.deenrolled')
  @HttpCode(HttpStatus.OK)
  async deenroll(@Req() req: RequestWithGatewayDevice) {
    return this.gateway.deenroll(requireDevice(req));
  }
}

function requireDevice(req: RequestWithGatewayDevice): string {
  if (!req.gatewayDeviceId) throw new UnauthorizedException('A valid device token is required.');
  return req.gatewayDeviceId;
}
