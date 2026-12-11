import { Module } from '@nestjs/common';
import { ContractsModule } from '../events/contracts.module';
import { InternalProgressionController } from './internal-progression.controller';
import { ProgressionController } from './progression.controller';
import { ProgressionService } from './progression.service';

@Module({
  imports: [ContractsModule],
  controllers: [ProgressionController, InternalProgressionController],
  providers: [ProgressionService],
  exports: [ProgressionService],
})
export class ProgressionModule {}
