import { Module } from '@nestjs/common';
import { NotificationsModule } from '../notifications/notifications.module';
import { AccountMergeService } from './account-merge.service';
import { ContractValidatorService } from './contract-validator.service';
import { EventConsumerService } from './event-consumer.service';
import { NotificationEventsHandler } from './notification-events.handler';
import { OutboxRelayService } from './outbox-relay.service';
import { ProcessedEventsService } from './processed-events.service';
import { SubjectPurgeService } from './subject-purge.service';

@Module({
  imports: [NotificationsModule],
  providers: [
    ContractValidatorService,
    ProcessedEventsService,
    AccountMergeService,
    SubjectPurgeService,
    NotificationEventsHandler,
    EventConsumerService,
    OutboxRelayService,
  ],
  exports: [
    ContractValidatorService,
    ProcessedEventsService,
    AccountMergeService,
    SubjectPurgeService,
    NotificationEventsHandler,
    EventConsumerService,
    OutboxRelayService,
  ],
})
export class EventsModule {}
