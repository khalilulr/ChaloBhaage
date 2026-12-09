import { Module } from '@nestjs/common';
import { ContractValidatorService } from './contract-validator.service';
import { OutboxRelayService } from './outbox-relay.service';
import { OutboxRepository } from './outbox.repository';
import { ProcessedEventsRepository } from './processed-events.repository';

@Module({
  providers: [
    ContractValidatorService,
    ProcessedEventsRepository,
    OutboxRepository,
    OutboxRelayService,
  ],
  exports: [
    ContractValidatorService,
    ProcessedEventsRepository,
    OutboxRepository,
    OutboxRelayService,
  ],
})
export class EventsSharedModule {}
