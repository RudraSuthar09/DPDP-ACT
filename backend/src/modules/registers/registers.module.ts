import { Module } from '@nestjs/common';
import { BreachModule } from '../breach/breach.module';
import { ConsentModule } from '../consent/consent.module';
import { DPRequestModule } from '../dprequest/dprequest.module';
import { GatewayModule } from '../gateway/gateway.module';
import { GrievanceModule } from '../grievance/grievance.module';
import { IdentityModule } from '../identity/identity.module';
import { InventoryModule } from '../inventory/inventory.module';
import { ProcessorsModule } from '../processors/processors.module';
import { RequestModule } from '../request/request.module';
import { RegisterDetailsModule } from './register-details.module';
import { RegisterRowsService } from './register-rows.service';
import {
  ConsentVaultController,
  RegistersController,
  RegistersGatewayController,
} from './registers.controller';
import { VaultPairingRepository } from './vault-pairing.repository';
import { VaultPairingService } from './vault-pairing.service';

/**
 * The six compliance registers (reference workbook layout): record views and
 * register fields for staff, the snapshot the Gateway turns into one
 * consolidated workbook per register in <vault>\01_Registers\<register>, and the vault
 * pairing that lets an authorised browser read a customer's submitted values
 * live from the Gateway. Composes the modules' exported services only (R2).
 * API process only.
 */
@Module({
  imports: [
    RegisterDetailsModule,
    ProcessorsModule,
    ConsentModule,
    InventoryModule,
    BreachModule,
    RequestModule,
    DPRequestModule,
    GrievanceModule,
    IdentityModule,
    GatewayModule,
  ],
  controllers: [RegistersController, ConsentVaultController, RegistersGatewayController],
  providers: [RegisterRowsService, VaultPairingService, VaultPairingRepository],
})
export class RegistersModule {}
