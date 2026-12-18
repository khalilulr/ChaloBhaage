import { Module } from '@nestjs/common';
import { LevelsModule } from '../levels/levels.module';
import { ProgressionModule } from '../progression/progression.module';
import { AreaRankSnapshotJob } from './area-rank-snapshot.job';
import { SkipRecoveryJob } from './skip-recovery.job';

@Module({
  imports: [LevelsModule, ProgressionModule],
  providers: [SkipRecoveryJob, AreaRankSnapshotJob],
  exports: [SkipRecoveryJob, AreaRankSnapshotJob],
})
export class JobsModule {}
