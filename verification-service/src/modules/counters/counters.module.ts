import { Module } from '@nestjs/common';
import { AssessmentsModule } from '../assessments/assessments.module';
import { EventsSharedModule } from '../events/events-shared.module';
import { AdminUsersController } from './admin-users.controller';
import { CountersService } from './counters.service';
import { InternalVerificationController } from './internal-verification.controller';
import { MeLevelAccessController } from './me-level-access.controller';

@Module({
  imports: [EventsSharedModule, AssessmentsModule],
  controllers: [MeLevelAccessController, InternalVerificationController, AdminUsersController],
  providers: [CountersService],
  exports: [CountersService],
})
export class CountersModule {}
