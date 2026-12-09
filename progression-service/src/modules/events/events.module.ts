import { Module } from '@nestjs/common';
import { LevelsModule } from '../levels/levels.module';
import { ContractsModule } from './contracts.module';
import { EventConsumerService } from './event-consumer.service';
import { OutboxRelayService } from './outbox-relay.service';
import { ProgressionEventsHandler } from './progression-events.handler';

@Module({
  imports: [ContractsModule, LevelsModule],
  providers: [ProgressionEventsHandler, EventConsumerService, OutboxRelayService],
  exports: [ContractsModule, ProgressionEventsHandler, EventConsumerService, OutboxRelayService],
})
export class EventsModule {}
