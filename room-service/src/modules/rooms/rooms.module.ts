import { Module } from '@nestjs/common';
import { IdentityClientService } from './identity-client.service';
import { AdminRoomsController, InternalRoomsController } from './internal-rooms.controller';
import { RoomsController } from './rooms.controller';
import { RoomsService } from './rooms.service';

@Module({
  controllers: [RoomsController, InternalRoomsController, AdminRoomsController],
  providers: [RoomsService, IdentityClientService],
  exports: [RoomsService],
})
export class RoomsModule {}
