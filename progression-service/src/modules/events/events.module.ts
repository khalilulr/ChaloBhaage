import { Module } from '@nestjs/common';
import { LevelsModule } from '../levels/levels.module';
import { ProgressionModule } from '../progression/progression.module';
import { AccountMergeService } from './account-merge.service';
import { ContractsModule } from './contracts.module';
import { EventConsumerService } from './event-consumer.service';
import { OutboxRelayService } from './outbox-relay.service';
import { ProgressionEventsHandler } from './progression-events.handler';
import { SubjectPurgeService } from './subject-purge.service';

@Module({
  imports: [ContractsModule, LevelsModule, ProgressionModule],
  providers: [
    AccountMergeService,
    SubjectPurgeService,
    ProgressionEventsHandler,
    EventConsumerService,
    OutboxRelayService,
  ],
  exports: [
    ContractsModule,
    AccountMergeService,
    SubjectPurgeService,
    ProgressionEventsHandler,
    EventConsumerService,
    OutboxRelayService,
  ],
})
export class EventsModule {}
