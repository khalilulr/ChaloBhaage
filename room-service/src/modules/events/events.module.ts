import { Global, Module } from '@nestjs/common';
import { ContractValidatorService } from './contract-validator.service';
import { EventConsumerService } from './event-consumer.service';
import { OutboxRelayService } from './outbox-relay.service';
import { ProcessedEventsService } from './processed-events.service';
import { RoomEventsHandler } from './room-events.handler';
import { SubjectPurgeService } from './subject-purge.service';

@Global()
@Module({
  providers: [
    ContractValidatorService,
    ProcessedEventsService,
    SubjectPurgeService,
    RoomEventsHandler,
    OutboxRelayService,
    EventConsumerService,
  ],
  exports: [
    ContractValidatorService,
    ProcessedEventsService,
    SubjectPurgeService,
    RoomEventsHandler,
    OutboxRelayService,
    EventConsumerService,
  ],
})
export class EventsModule {}
