import { Global, Module } from '@nestjs/common';
import { ContractValidatorService } from './contract-validator.service';
import { OutboxRelayService } from './outbox-relay.service';
import { PrismaOutboxRepository } from './outbox.repository';

@Global()
@Module({
  providers: [PrismaOutboxRepository, OutboxRelayService, ContractValidatorService],
  exports: [PrismaOutboxRepository, OutboxRelayService, ContractValidatorService],
})
export class EventsModule {}
