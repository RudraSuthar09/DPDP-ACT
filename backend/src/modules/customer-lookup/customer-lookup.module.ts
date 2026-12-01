import { Module } from '@nestjs/common';
import { ConsentModule } from '../consent/consent.module';
import { DPRequestModule } from '../dprequest/dprequest.module';
import { VaultTasksModule } from '../vault-tasks/vault-tasks.module';
import { CustomerLookupController } from './customer-lookup.controller';

/**
 * Customer Detail Lookup — composes the consent records, rights requests and
 * vault tasks through each module's own service (R2). Its own module so that
 * neither Consent nor DPR has to import the other in both directions.
 */
@Module({
  imports: [ConsentModule, DPRequestModule, VaultTasksModule],
  controllers: [CustomerLookupController],
})
export class CustomerLookupModule {}
