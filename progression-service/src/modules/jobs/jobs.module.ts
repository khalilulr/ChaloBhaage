import { Module } from '@nestjs/common';
import { LevelsModule } from '../levels/levels.module';
import { SkipRecoveryJob } from './skip-recovery.job';

@Module({
  imports: [LevelsModule],
  providers: [SkipRecoveryJob],
  exports: [SkipRecoveryJob],
})
export class JobsModule {}
