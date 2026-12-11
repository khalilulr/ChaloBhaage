import { Module } from '@nestjs/common';
import { ActivityClient } from './activity.client';
import { RoomClient } from './room.client';

@Module({
  providers: [ActivityClient, RoomClient],
  exports: [ActivityClient, RoomClient],
})
export class ClientsModule {}
