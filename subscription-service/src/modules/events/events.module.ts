import { Module } from '@nestjs/common';
import { ContractValidatorService } from './contract-validator.service';
import { OutboxRelayService } from './outbox-relay.service';
import { ProcessedEventsService } from './processed-events.service';

@Module({
  providers: [ContractValidatorService, ProcessedEventsService, OutboxRelayService],
  exports: [ContractValidatorService, ProcessedEventsService, OutboxRelayService],
})
export class EventsModule {}
