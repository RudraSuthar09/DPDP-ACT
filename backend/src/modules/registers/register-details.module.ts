import { Module } from '@nestjs/common';
import { RegisterDetailsRepository } from './register-details.repository';
import { RegisterDetailsService } from './register-details.service';

/** The versioned register-fields store, shared by RegistersModule and ProcessorsModule. */
@Module({
  providers: [RegisterDetailsService, RegisterDetailsRepository],
  exports: [RegisterDetailsService],
})
export class RegisterDetailsModule {}
