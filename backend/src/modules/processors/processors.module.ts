import { Module } from '@nestjs/common';
import { RegisterDetailsModule } from '../registers/register-details.module';
import { ProcessorsController } from './processors.controller';
import { ProcessorsRepository } from './processors.repository';
import { ProcessorsService } from './processors.service';

/** Third Party Processor Register (reference workbook, 22 columns). API process only. */
@Module({
  imports: [RegisterDetailsModule],
  controllers: [ProcessorsController],
  providers: [ProcessorsService, ProcessorsRepository],
  exports: [ProcessorsService],
})
export class ProcessorsModule {}
