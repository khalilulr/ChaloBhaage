import * as http from 'node:http';
import * as path from 'node:path';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';

describe('Health & Resilient Startup (unit)', () => {
  let app: INestApplication;
  const originalEnv = { ...process.env };

  beforeAll(async () => {
    // Bind and immediately close a server to guarantee an unreachable local port
    const closedServer = http.createServer();
    await new Promise<void>((r) => closedServer.listen(0, '127.0.0.1', r));
    const unreachablePort = (closedServer.address() as { port: number }).port;
    await new Promise<void>((r) => closedServer.close(() => r()));

    process.env.NODE_ENV = 'test';
    process.env.SKIP_DB_CONNECT = 'true';
    process.env.DISABLE_RABBITMQ = 'true';
    process.env.DATABASE_URL = 'postgresql://u:p@localhost:5432/db';
    process.env.RABBITMQ_URL = 'amqp://guest:guest@localhost:5672';
    process.env.IDENTITY_JWKS_URL = 'http://127.0.0.1:3001/.well-known/jwks.json';
    process.env.INTERNAL_API_TOKEN = 'health-unit-token';
    process.env.CONFIG_SERVICE_URL = `http://127.0.0.1:${unreachablePort}`;
    process.env.CONFIG_TIMEOUT_MS = '200';
    process.env.CONFIG_RETRY_INTERVAL_MS = '5000';
    process.env.CONFIG_FALLBACK_PATH = path.resolve(
      __dirname,
      '../../../config/progression-config.json',
    );
    process.env.VERIFICATION_URL = 'http://127.0.0.1:3003';
    process.env.WALLET_URL = 'http://127.0.0.1:3004';

    const { AppModule } = await import('../../app.module');
    const { configureApp } = await import('../../app.setup');
    const { PrismaService } = await import('../../prisma/prisma.service');

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(PrismaService)
      .useValue({
        $connect: async () => undefined,
        $disconnect: async () => undefined,
        $queryRaw: async () => [{ '?column?': 1 }],
      })
      .compile();

    app = moduleRef.createNestApplication({ logger: false });
    configureApp(app);
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
    process.env = originalEnv;
  });

  it('starts and serves /health/live even when config-service is unreachable at startup', async () => {
    const res = await request(app.getHttpServer()).get('/health/live').expect(200);
    expect(res.body.data).toEqual({ status: 'ok', service: 'progression-service' });
  });
});
