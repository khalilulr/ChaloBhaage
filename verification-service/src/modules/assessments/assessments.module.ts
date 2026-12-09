import { Module } from '@nestjs/common';
import { EventsSharedModule } from '../events/events-shared.module';
import { ActivityAssessmentService } from './activity-assessment.service';
import { AssessmentRepository } from './assessment.repository';
import { TrackClientService } from './track-client.service';

@Module({
  imports: [EventsSharedModule],
  providers: [AssessmentRepository, TrackClientService, ActivityAssessmentService],
  exports: [AssessmentRepository, TrackClientService, ActivityAssessmentService],
})
export class AssessmentsModule {}
