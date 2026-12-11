import { Module } from '@nestjs/common';
import { IdentityClientService } from './identity-client.service';
import { InternalRoomsController } from './internal-rooms.controller';
import { RoomsController } from './rooms.controller';
import { RoomsService } from './rooms.service';

@Module({
  controllers: [RoomsController, InternalRoomsController],
  providers: [RoomsService, IdentityClientService],
  exports: [RoomsService],
})
export class RoomsModule {}
