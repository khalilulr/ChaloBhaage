import { Module } from '@nestjs/common';
import { AssessmentsModule } from '../assessments/assessments.module';
import { CountersModule } from '../counters/counters.module';
import { EventsSharedModule } from '../events/events-shared.module';
import { AppealsService } from './appeals.service';

@Module({
  imports: [EventsSharedModule, CountersModule, AssessmentsModule],
  providers: [AppealsService],
  exports: [AppealsService],
})
export class AppealsModule {}
