import { Module } from '@nestjs/common';
import { AssessmentsModule } from '../assessments/assessments.module';
import { CountersModule } from '../counters/counters.module';
import { EventsSharedModule } from '../events/events-shared.module';
import { ReviewsService } from './reviews.service';

@Module({
  imports: [EventsSharedModule, CountersModule, AssessmentsModule],
  providers: [ReviewsService],
  exports: [ReviewsService],
})
export class ReviewsModule {}
