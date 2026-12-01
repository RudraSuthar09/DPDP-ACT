import { Module } from '@nestjs/common';
import { VaultTasksController } from './vault-tasks.controller';
import { VaultTasksRepository } from './vault-tasks.repository';
import { VaultTasksService } from './vault-tasks.service';

/**
 * The Gateway's withdrawal & erasure task queue (Phase 3). API-process only.
 * Imported by ConsentModule (a withdrawal queues a task) and DprequestModule
 * (a resolved erasure request queues one); its own device routes are served
 * through AppModule.
 */
@Module({
  controllers: [VaultTasksController],
  providers: [VaultTasksService, VaultTasksRepository],
  exports: [VaultTasksService],
})
export class VaultTasksModule {}
