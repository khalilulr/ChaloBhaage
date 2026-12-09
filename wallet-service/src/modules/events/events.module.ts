import { Module } from '@nestjs/common';
import { HoldsModule } from '../holds/holds.module';
import { LedgerModule } from '../ledger/ledger.module';
import { AccountMergeService } from './account-merge.service';
import { ContractValidatorService } from './contract-validator.service';
import { EventConsumerService } from './event-consumer.service';
import { OutboxRelayService } from './outbox-relay.service';
import { ProcessedEventsService } from './processed-events.service';
import { SubjectPurgeService } from './subject-purge.service';
import { WalletEventsHandler } from './wallet-events.handler';

@Module({
  imports: [LedgerModule, HoldsModule],
  providers: [
    ContractValidatorService,
    ProcessedEventsService,
    AccountMergeService,
    SubjectPurgeService,
    WalletEventsHandler,
    EventConsumerService,
    OutboxRelayService,
  ],
  exports: [
    ContractValidatorService,
    ProcessedEventsService,
    AccountMergeService,
    SubjectPurgeService,
    WalletEventsHandler,
    EventConsumerService,
    OutboxRelayService,
  ],
})
export class EventsModule {}
