import { Module } from '@nestjs/common';
import { AnnounceSchedulerService } from './announce-scheduler.service';

@Module({
  providers: [AnnounceSchedulerService],
  exports: [AnnounceSchedulerService],
})
export class JobsModule {}
