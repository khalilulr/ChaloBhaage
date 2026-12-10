import { Module } from '@nestjs/common';
import { ContractsModule } from '../events/contracts.module';
import { AccessCacheService } from './access-cache.service';
import { LevelsController } from './levels.controller';
import { LevelsService } from './levels.service';
import { SkipService } from './skip.service';
import { WalletClient } from './wallet.client';

@Module({
  imports: [ContractsModule],
  controllers: [LevelsController],
  providers: [AccessCacheService, LevelsService, WalletClient, SkipService],
  exports: [AccessCacheService, LevelsService, WalletClient, SkipService],
})
export class LevelsModule {}
