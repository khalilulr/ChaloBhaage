import { Module } from '@nestjs/common';
import { ContractValidatorService } from './contract-validator.service';
import { EventConsumerService } from './event-consumer.service';
import { OutboxRelayService } from './outbox-relay.service';
import { ProcessedEventsService } from './processed-events.service';
import { SubjectPurgeService } from './subject-purge.service';
import { SubscriptionEventsHandler } from './subscription-events.handler';

@Module({
  providers: [
    ContractValidatorService,
    ProcessedEventsService,
    SubjectPurgeService,
    SubscriptionEventsHandler,
    EventConsumerService,
    OutboxRelayService,
  ],
  exports: [
    ContractValidatorService,
    ProcessedEventsService,
    SubjectPurgeService,
    SubscriptionEventsHandler,
    EventConsumerService,
    OutboxRelayService,
  ],
})
export class EventsModule {}
