import { Module } from '@nestjs/common';
import { RoomsModule } from '../rooms/rooms.module';
import { RoomsGateway } from './rooms.gateway';
import { RoomsWsService } from './rooms-ws.service';

@Module({
  imports: [RoomsModule],
  providers: [RoomsGateway, RoomsWsService],
  exports: [RoomsWsService],
})
export class WsModule {}
