import { Module } from '@nestjs/common';
import { ContractsModule } from '../events/contracts.module';
import { AccessCacheService } from './access-cache.service';
import { LevelsService } from './levels.service';

@Module({
  imports: [ContractsModule],
  providers: [AccessCacheService, LevelsService],
  exports: [AccessCacheService, LevelsService],
})
export class LevelsModule {}
