import { Global, Module } from '@nestjs/common';
import { RabbitMQService } from './rabbitmq.service';
import { OutboxService } from './outbox.service';
import { OutboxRelayService } from './outbox-relay.service';

@Global()
@Module({
  providers: [RabbitMQService, OutboxService, OutboxRelayService],
  exports: [RabbitMQService, OutboxService, OutboxRelayService],
})
export class OutboxModule {}
