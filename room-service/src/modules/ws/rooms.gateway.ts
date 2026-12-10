import { OnGatewayConnection, WebSocketGateway } from '@nestjs/websockets';
import * as http from 'http';
import { WebSocket } from 'ws';
import { RoomsWsService } from './rooms-ws.service';

@WebSocketGateway({ path: '/rooms' })
export class RoomsGateway implements OnGatewayConnection {
  constructor(private readonly roomsWsService: RoomsWsService) {}

  handleConnection(client: WebSocket, req: http.IncomingMessage): void {
    void this.roomsWsService.handleConnection(client, req);
  }
}
