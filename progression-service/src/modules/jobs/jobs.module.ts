import { Module } from '@nestjs/common';
import { LevelsModule } from '../levels/levels.module';
import { ProgressionModule } from '../progression/progression.module';
import { AreaRankSnapshotJob } from './area-rank-snapshot.job';
import { SkipRecoveryJob } from './skip-recovery.job';
import { StreakCloseoutJob } from './streak-closeout.job';

@Module({
  imports: [LevelsModule, ProgressionModule],
  providers: [SkipRecoveryJob, AreaRankSnapshotJob, StreakCloseoutJob],
  exports: [SkipRecoveryJob, AreaRankSnapshotJob, StreakCloseoutJob],
})
export class JobsModule {}
