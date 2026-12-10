import { Module } from '@nestjs/common';
import { RoomsGateway } from './rooms.gateway';
import { RoomsWsService } from './rooms-ws.service';

@Module({
  providers: [RoomsGateway, RoomsWsService],
  exports: [RoomsWsService],
})
export class WsModule {}
