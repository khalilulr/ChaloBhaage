import { Module } from '@nestjs/common';
import { ContractsModule } from '../events/contracts.module';
import { LevelsModule } from '../levels/levels.module';
import { AreaRanksService } from './area-ranks.service';
import { IdentityLookupService } from './identity-lookup.service';
import { InternalProgressionController } from './internal-progression.controller';
import { ProfileController } from './profile.controller';
import { ProgressionController } from './progression.controller';
import { ProgressionService } from './progression.service';
import { RankCacheService } from './rank-cache.service';

@Module({
  imports: [ContractsModule, LevelsModule],
  controllers: [ProgressionController, ProfileController, InternalProgressionController],
  providers: [ProgressionService, AreaRanksService, RankCacheService, IdentityLookupService],
  exports: [ProgressionService, AreaRanksService, RankCacheService, IdentityLookupService],
})
export class ProgressionModule {}
