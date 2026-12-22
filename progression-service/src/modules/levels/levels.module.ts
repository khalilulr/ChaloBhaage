import { Module } from '@nestjs/common';
import { ContractsModule } from '../events/contracts.module';
import { ProgressionModule } from '../progression/progression.module';
import { AccessCacheService } from './access-cache.service';
import { LevelsController } from './levels.controller';
import { LevelsService } from './levels.service';
import { SkipService } from './skip.service';
import { WalletClientModule } from './wallet-client.module';

@Module({
  imports: [ContractsModule, WalletClientModule, ProgressionModule],
  controllers: [LevelsController],
  providers: [AccessCacheService, LevelsService, SkipService],
  exports: [AccessCacheService, LevelsService, WalletClientModule, SkipService],
})
export class LevelsModule {}
