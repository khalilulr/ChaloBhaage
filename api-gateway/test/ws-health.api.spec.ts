import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import * as crypto from 'crypto';
import http, { IncomingMessage, Server, ServerResponse } from 'http';
import { AddressInfo } from 'net';
import * as jose from 'jose';
import request from 'supertest';
import WebSocket, { WebSocketServer } from 'ws';
import { AppModule } from '../src/app.module';
import { AllExceptionsFilter } from '../src/common/filters/all-exceptions.filter';
import { setupGatewaySwagger } from '../src/swagger/swagger.setup';

function startHttpStub(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ server: Server; url: string; port: number }> {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      resolve({
        server,
        url: `http://127.0.0.1:${addr.port}`,
        port: addr.port,
      });
    });
  });
}

function closeServer(server: Server): Promise<void> {
  server.closeAllConnections?.();
  return new Promise((resolve) => server.close(() => resolve()));
}

async function createSigner() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const exported = crypto
    .createPublicKey(publicKey)
    .export({ format: 'jwk' }) as jose.JWK;
  const jwk: jose.JWK = {
    kty: exported.kty,
    n: exported.n,
    e: exported.e,
    kid: 'kid-ws',
    alg: 'RS256',
    use: 'sig',
  };
  const signingKey = await jose.importPKCS8(privateKey, 'RS256');
  return {
    jwk,
    sign: (sub: string, subType: 'guest' | 'user' = 'user', premium = true) =>
      new jose.SignJWT({ sub, sub_type: subType, premium })
        .setProtectedHeader({ alg: 'RS256', kid: 'kid-ws', typ: 'JWT' })
        .setIssuedAt()
        .setExpirationTime('10m')
        .sign(signingKey),
  };
}

describe('WebSocket Proxy & Health Endpoints (Step 3)', () => {
  let jwksHealthy = true;
  let jwksServer: Server;
  let roomHttpServer: Server;
  let roomWss: WebSocketServer;
  let capturedWsHeaders: http.IncomingHttpHeaders[] = [];
  let identityHealthServer: Server;
  let closedPort: number;

  let signer: Awaited<ReturnType<typeof createSigner>>;
  let app: NestExpressApplication;
  let gatewayPort: number;

  beforeAll(async () => {
    signer = await createSigner();

    const jwks = await startHttpStub((_req, res) => {
      if (!jwksHealthy) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'down' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ keys: [signer.jwk] }));
    });
    jwksServer = jwks.server;

    const identityStub = await startHttpStub((req, res) => {
      if (req.url === '/health/ready') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok' }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    identityHealthServer = identityStub.server;

    const roomStub = await startHttpStub((req, res) => {
      if (req.url === '/health/ready') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok' }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    roomHttpServer = roomStub.server;

    roomWss = new WebSocketServer({ server: roomHttpServer });
    roomWss.on('connection', (ws, req) => {
      capturedWsHeaders.push(req.headers);
      ws.on('message', (data) => {
        ws.send(`echo:${data.toString()}`);
      });
    });

    const probe = await startHttpStub((_req, res) => res.end());
    closedPort = probe.port;
    await closeServer(probe.server);

    process.env.IDENTITY_JWKS_URL = `${jwks.url}/.well-known/jwks.json`;
    process.env.INTERNAL_API_TOKEN = 'test-internal-secret';
    process.env.REDIS_URL = '';
    process.env.IDENTITY_URL = identityStub.url;
    process.env.ROOM_URL = roomStub.url;
    process.env.ACTIVITY_URL = `http://127.0.0.1:${closedPort}`;
    process.env.VERIFICATION_URL = `http://127.0.0.1:${closedPort}`;
    process.env.WALLET_URL = `http://127.0.0.1:${closedPort}`;
    process.env.PROGRESSION_URL = `http://127.0.0.1:${closedPort}`;
    process.env.SHARE_URL = `http://127.0.0.1:${closedPort}`;
    process.env.SUBSCRIPTION_URL = `http://127.0.0.1:${closedPort}`;
    process.env.CONFIG_URL = `http://127.0.0.1:${closedPort}`;
    process.env.NOTIFICATION_URL = `http://127.0.0.1:${closedPort}`;

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication<NestExpressApplication>({
      bodyParser: false,
    });
    app.useGlobalFilters(new AllExceptionsFilter());
    setupGatewaySwagger(app);
    await app.listen(0, '127.0.0.1');
    gatewayPort = (app.getHttpServer().address() as AddressInfo).port;
  });

  afterAll(async () => {
    roomWss.close();
    await app.close();
    await Promise.all([
      closeServer(jwksServer),
      closeServer(roomHttpServer),
      closeServer(identityHealthServer),
    ]);
  });

  beforeEach(() => {
    jwksHealthy = true;
    capturedWsHeaders = [];
  });

  describe('WebSocket /rooms/*', () => {
    it('rejects WebSocket upgrade without token query param with 401', async () => {
      const status = await new Promise<number>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${gatewayPort}/rooms/rm_123`);
        ws.on('unexpected-response', (_req, res) => {
          resolve(res.statusCode ?? 0);
          ws.close();
        });
        ws.on('open', () => reject(new Error('Expected 401, got open')));
        ws.on('error', () => {
          // handled via unexpected-response
        });
      });

      expect(status).toBe(401);
    });

    it('rejects WebSocket upgrade with invalid token with 401', async () => {
      const status = await new Promise<number>((resolve, reject) => {
        const ws = new WebSocket(
          `ws://127.0.0.1:${gatewayPort}/rooms/rm_123?token=bad.jwt.value`,
        );
        ws.on('unexpected-response', (_req, res) => {
          resolve(res.statusCode ?? 0);
          ws.close();
        });
        ws.on('open', () => reject(new Error('Expected 401, got open')));
        ws.on('error', () => {
          // handled via unexpected-response
        });
      });

      expect(status).toBe(401);
    });

    it('rejects unlisted WebSocket paths with 404', async () => {
      const token = await signer.sign('usr_ws');
      const status = await new Promise<number>((resolve, reject) => {
        const ws = new WebSocket(
          `ws://127.0.0.1:${gatewayPort}/other/rm_123?token=${encodeURIComponent(token)}`,
        );
        ws.on('unexpected-response', (_req, res) => {
          resolve(res.statusCode ?? 0);
          ws.close();
        });
        ws.on('open', () => reject(new Error('Expected 404, got open')));
        ws.on('error', () => {
          // handled via unexpected-response
        });
      });

      expect(status).toBe(404);
    });

    it('proxies WebSocket /rooms/* with valid query token, enforces header hygiene, and relays frames', async () => {
      const token = await signer.sign('usr_ws_ok', 'user', true);

      const reply = await new Promise<string>((resolve, reject) => {
        const ws = new WebSocket(
          `ws://127.0.0.1:${gatewayPort}/rooms/rm_999?token=${encodeURIComponent(token)}`,
          {
            headers: {
              'X-User-Id': 'spoofed',
              'X-Internal-Token': 'spoofed-internal',
              'X-Admin-Role': 'admin',
            },
          },
        );
        ws.on('open', () => {
          ws.send('ping-race');
        });
        ws.on('message', (msg) => {
          resolve(msg.toString());
          ws.close();
        });
        ws.on('error', reject);
      });

      expect(reply).toBe('echo:ping-race');
      expect(capturedWsHeaders).toHaveLength(1);
      expect(capturedWsHeaders[0]['x-user-id']).toBe('usr_ws_ok');
      expect(capturedWsHeaders[0]['x-user-type']).toBe('user');
      expect(capturedWsHeaders[0]['x-user-premium']).toBe('true');
      expect(capturedWsHeaders[0]['x-trace-id']).toBeTruthy();
      expect(capturedWsHeaders[0]['x-internal-token']).toBeUndefined();
      expect(capturedWsHeaders[0]['x-admin-role']).toBeUndefined();
    });
  });

  describe('Health endpoints', () => {
    it('GET /health/live returns 200', async () => {
      const res = await request(app.getHttpServer()).get('/health/live');
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ data: { status: 'ok' }, error: null });
    });

    it('GET /health/ready returns 200 when JWKS is reachable and 503 when JWKS is down', async () => {
      const okRes = await request(app.getHttpServer()).get('/health/ready');
      expect(okRes.status).toBe(200);
      expect(okRes.body).toEqual({
        data: {
          status: 'ok',
          checks: {
            jwks: { status: 'up' },
            redis: { status: 'up', mode: 'memory' },
          },
        },
        error: null,
      });

      jwksHealthy = false;
      const failRes = await request(app.getHttpServer()).get('/health/ready');
      expect(failRes.status).toBe(503);
      expect(failRes.body.data).toBeNull();
      expect(failRes.body.error.code).toBe('SERVICE_UNAVAILABLE');
      expect(failRes.body.error.details.checks.jwks.status).toBe('down');
    });

    it('GET /health/services requires valid X-Internal-Token and checks every upstream /health/ready', async () => {
      const noToken = await request(app.getHttpServer()).get(
        '/health/services',
      );
      expect(noToken.status).toBe(401);
      expect(noToken.body.error.code).toBe('UNAUTHORIZED');

      const badToken = await request(app.getHttpServer())
        .get('/health/services')
        .set('X-Internal-Token', 'wrong-secret');
      expect(badToken.status).toBe(401);

      const okRes = await request(app.getHttpServer())
        .get('/health/services')
        .set('X-Internal-Token', 'test-internal-secret');
      expect(okRes.status).toBe(200);
      expect(okRes.body.error).toBeNull();
      expect(okRes.body.data.status).toBe('degraded');

      const services = okRes.body.data.services;
      expect(Object.keys(services).sort()).toEqual([
        'activity',
        'config',
        'identity',
        'notification',
        'progression',
        'room',
        'share',
        'subscription',
        'verification',
        'wallet',
      ]);
      expect(services.identity.status).toBe('up');
      expect(services.room.status).toBe('up');
      expect(services.activity.status).toBe('down');
    });
  });

  describe('Swagger / OpenAPI endpoints', () => {
    it('GET /docs and GET /docs-json return 200 without proxying upstream', async () => {
      const uiRes = await request(app.getHttpServer())
        .get('/docs')
        .redirects(1);
      expect(uiRes.status).toBe(200);
      expect(uiRes.text).toContain('Swagger UI');

      const jsonRes = await request(app.getHttpServer()).get('/docs-json');
      expect(jsonRes.status).toBe(200);
      expect(jsonRes.body.openapi).toMatch(/^3\./);
      expect(jsonRes.body.paths['/v1/config']).toBeDefined();
      expect(jsonRes.body.paths['/v1/auth/login']).toBeDefined();
      expect(jsonRes.body.paths['/admin-api/auth/login']).toBeUndefined();
      const tagNames = (jsonRes.body.tags ?? []).map(
        (t: { name: string }) => t.name,
      );
      expect(tagNames).not.toContain('Admin');
      expect(Object.keys(jsonRes.body.components?.schemas ?? {})).not.toEqual(
        expect.arrayContaining([expect.stringMatching(/^Admin_/)]),
      );
    });
  });
});
