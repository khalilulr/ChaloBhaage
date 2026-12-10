import { Module } from '@nestjs/common';
import { StorageModule } from '../storage/storage.module';
import { ContractValidatorService } from './contract-validator.service';
import { EventConsumerService } from './event-consumer.service';
import { OutboxRelayService } from './outbox-relay.service';
import { ProcessedEventsService } from './processed-events.service';
import { ShareEventsHandler } from './share-events.handler';
import { SubjectPurgeService } from './subject-purge.service';

@Module({
  imports: [StorageModule],
  providers: [
    ContractValidatorService,
    ProcessedEventsService,
    OutboxRelayService,
    SubjectPurgeService,
    ShareEventsHandler,
    EventConsumerService,
  ],
  exports: [
    ContractValidatorService,
    ProcessedEventsService,
    OutboxRelayService,
    SubjectPurgeService,
    ShareEventsHandler,
  ],
})
export class EventsModule {}
