import { Module } from '@nestjs/common';
import { RoomsModule } from '../rooms/rooms.module';
import { RoomJobsService } from './room-jobs.service';

@Module({
  imports: [RoomsModule],
  providers: [RoomJobsService],
  exports: [RoomJobsService],
})
export class JobsModule {}
