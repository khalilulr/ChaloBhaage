import { Global, Module } from '@nestjs/common';
import { ContractValidatorService } from './contract-validator.service';
import { OutboxRelayService } from './outbox-relay.service';
import { OutboxService } from './outbox.service';

@Global()
@Module({
  providers: [OutboxService, OutboxRelayService, ContractValidatorService],
  exports: [OutboxService, OutboxRelayService, ContractValidatorService],
})
export class OutboxModule {}
