import { Global, Module } from '@nestjs/common';
import { OutboxRelayService } from './outbox-relay.service';
import { PrismaOutboxRepository } from './outbox.repository';

@Global()
@Module({
  providers: [PrismaOutboxRepository, OutboxRelayService],
  exports: [PrismaOutboxRepository, OutboxRelayService],
})
export class EventsModule {}
