import { Module } from '@nestjs/common';
import { AssessmentsModule } from '../assessments/assessments.module';
import { CountersModule } from '../counters/counters.module';
import { EventsSharedModule } from '../events/events-shared.module';
import { AdminAppealsController } from './admin-appeals.controller';
import { AppealsController } from './appeals.controller';
import { AppealsService } from './appeals.service';

@Module({
  imports: [EventsSharedModule, CountersModule, AssessmentsModule],
  controllers: [AppealsController, AdminAppealsController],
  providers: [AppealsService],
  exports: [AppealsService],
})
export class AppealsModule {}
