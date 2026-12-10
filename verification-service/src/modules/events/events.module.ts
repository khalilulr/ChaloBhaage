import { Module } from '@nestjs/common';
import { AssessmentsModule } from '../assessments/assessments.module';
import { EventConsumerService } from './event-consumer.service';
import { EventsSharedModule } from './events-shared.module';
import { VerificationEventsHandler } from './events.handler';
import { SubjectLifecycleService } from './subject-lifecycle.service';

@Module({
  imports: [EventsSharedModule, AssessmentsModule],
  providers: [SubjectLifecycleService, VerificationEventsHandler, EventConsumerService],
  exports: [
    EventsSharedModule,
    SubjectLifecycleService,
    VerificationEventsHandler,
    EventConsumerService,
  ],
})
export class EventsModule {}
