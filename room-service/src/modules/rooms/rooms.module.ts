import { Module } from '@nestjs/common';
import { ActivityClientService } from './activity-client.service';
import { IdentityClientService } from './identity-client.service';
import { AdminRoomsController, InternalRoomsController } from './internal-rooms.controller';
import { RoomsController } from './rooms.controller';
import { RoomsService } from './rooms.service';

@Module({
  controllers: [RoomsController, InternalRoomsController, AdminRoomsController],
  providers: [RoomsService, IdentityClientService, ActivityClientService],
  exports: [RoomsService, ActivityClientService],
})
export class RoomsModule {}
