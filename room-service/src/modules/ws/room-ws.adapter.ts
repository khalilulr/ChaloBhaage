import { INestApplicationContext } from '@nestjs/common';
import { WsAdapter } from '@nestjs/platform-ws';
import * as http from 'http';
import * as net from 'net';
import { parseRoomWsUrl } from '../../domain';

interface RegisteredWsServer {
  path: string;
  handleUpgrade(
    request: http.IncomingMessage,
    socket: net.Socket,
    head: Buffer,
    callback: (client: unknown) => void,
  ): void;
  emit(event: string, ...args: unknown[]): boolean;
}

const UNDERLYING_HTTP_SERVER_PORT = 0;

export class RoomWsAdapter extends WsAdapter {
  constructor(appOrHttpServer: INestApplicationContext) {
    super(appOrHttpServer);
  }

  override bindMessageHandlers(): void {
    // RoomsGateway handles raw JSON `{ type, ... }` frames directly on connection.
  }

  protected override ensureHttpServerExists(
    port: number,
    httpServer: http.Server = http.createServer(),
  ): http.Server {
    if (this.httpServersRegistry.has(port)) {
      return this.httpServersRegistry.get(port) as http.Server;
    }

    this.httpServersRegistry.set(port, httpServer);
    httpServer.on('upgrade', (request: http.IncomingMessage, socket: net.Socket, head: Buffer) => {
      try {
        const rawUrl = request.url ?? '/';
        const baseUrl = `ws://${request.headers.host ?? 'localhost'}/`;
        const pathname = new URL(rawUrl, baseUrl).pathname;
        const wsServers = (this.wsServersRegistry.get(port) ?? []) as RegisteredWsServer[];

        let delegated = false;
        for (const wsServer of wsServers) {
          const matchesRoomRoute = wsServer.path === '/rooms' && parseRoomWsUrl(rawUrl) !== null;
          if (pathname === wsServer.path || matchesRoomRoute) {
            wsServer.handleUpgrade(request, socket, head, (ws) => {
              wsServer.emit('connection', ws, request);
            });
            delegated = true;
            break;
          }
        }

        if (!delegated) {
          socket.destroy();
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Bad Request';
        socket.end(`HTTP/1.1 400\r\n${message}`);
      }
    });

    if (port !== UNDERLYING_HTTP_SERVER_PORT) {
      httpServer.listen(port);
    }
    return httpServer;
  }
}
