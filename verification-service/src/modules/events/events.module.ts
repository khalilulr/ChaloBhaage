import { Module } from '@nestjs/common';
import { AssessmentsModule } from '../assessments/assessments.module';
import { EventConsumerService } from './event-consumer.service';
import { EventsSharedModule } from './events-shared.module';
import { VerificationEventsHandler } from './events.handler';

@Module({
  imports: [EventsSharedModule, AssessmentsModule],
  providers: [VerificationEventsHandler, EventConsumerService],
  exports: [EventsSharedModule, VerificationEventsHandler, EventConsumerService],
})
export class EventsModule {}
