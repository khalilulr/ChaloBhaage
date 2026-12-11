import { Module } from '@nestjs/common';
import { RoomJobsService } from './room-jobs.service';

@Module({
  providers: [RoomJobsService],
  exports: [RoomJobsService],
})
export class JobsModule {}
