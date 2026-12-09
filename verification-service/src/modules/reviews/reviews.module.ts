import { Module } from '@nestjs/common';
import { AssessmentsModule } from '../assessments/assessments.module';
import { CountersModule } from '../counters/counters.module';
import { EventsSharedModule } from '../events/events-shared.module';
import { AdminReviewsController } from './admin-reviews.controller';
import { ReviewsService } from './reviews.service';

@Module({
  imports: [EventsSharedModule, CountersModule, AssessmentsModule],
  controllers: [AdminReviewsController],
  providers: [ReviewsService],
  exports: [ReviewsService],
})
export class ReviewsModule {}
