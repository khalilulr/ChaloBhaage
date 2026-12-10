import { Module } from '@nestjs/common';
import { ContractValidatorService } from './contract-validator.service';
import { ProcessedEventsService } from './processed-events.service';

@Module({
  providers: [ContractValidatorService, ProcessedEventsService],
  exports: [ContractValidatorService, ProcessedEventsService],
})
export class ContractsModule {}
