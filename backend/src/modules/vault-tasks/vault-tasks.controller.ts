import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Req,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { TenantGuard } from '../../tenancy/tenant.guard';
import type { RequestWithGatewayDevice } from '../../tenancy/gateway-device.middleware';
import { AllowGatewayDevice } from '../identity/rbac/roles.decorator';
import { Audited } from '../audit/audited.decorator';
import { VaultTasksService } from './vault-tasks.service';
import { parseTaskError, parseTaskResult, requireTaskId } from './vault-tasks.dto';

/**
 * Device-facing routes for the withdrawal & erasure task loop — reached only
 * by an enrolled Gateway with its device token (the same credential as the
 * submission delivery routes), tenant-scoped by that token's verified claim.
 */
@Controller('gateway/vault-tasks')
export class VaultTasksController {
  constructor(private readonly tasks: VaultTasksService) {}

  @Post('claim')
  @UseGuards(TenantGuard)
  @AllowGatewayDevice()
  @HttpCode(HttpStatus.OK)
  async claim(@Req() req: RequestWithGatewayDevice) {
    return this.tasks.claim(requireDevice(req));
  }

  @Post(':id/complete')
  @UseGuards(TenantGuard)
  @AllowGatewayDevice()
  @Audited('vault.task.completed')
  @HttpCode(HttpStatus.OK)
  async complete(
    @Req() req: RequestWithGatewayDevice,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const task = await this.tasks.complete(
      requireTaskId(id),
      requireDevice(req),
      parseTaskResult(body),
    );
    return { ok: task !== null };
  }

  @Post(':id/fail')
  @UseGuards(TenantGuard)
  @AllowGatewayDevice()
  @HttpCode(HttpStatus.OK)
  async fail(@Req() req: RequestWithGatewayDevice, @Param('id') id: string, @Body() body: unknown) {
    return {
      ok: await this.tasks.fail(requireTaskId(id), requireDevice(req), parseTaskError(body)),
    };
  }
}

function requireDevice(req: RequestWithGatewayDevice): string {
  if (!req.gatewayDeviceId) throw new UnauthorizedException('A valid device token is required.');
  return req.gatewayDeviceId;
}
