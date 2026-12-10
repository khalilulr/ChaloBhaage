import { Module } from '@nestjs/common';
import { IdentityClientService } from './identity-client.service';
import { RoomsController } from './rooms.controller';
import { RoomsService } from './rooms.service';

@Module({
  controllers: [RoomsController],
  providers: [RoomsService, IdentityClientService],
  exports: [RoomsService],
})
export class RoomsModule {}
