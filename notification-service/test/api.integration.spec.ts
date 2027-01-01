if (process.platform === 'win32' && !process.env.TESTCONTAINERS_RYUK_DISABLED) {
  process.env.TESTCONTAINERS_RYUK_DISABLED = 'true';
}

import { execFileSync } from 'node:child_process';
import * as crypto from 'node:crypto';
import { createServer, Server } from 'node:http';
import * as path from 'node:path';
import { INestApplication, Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PostgreSqlContainer, StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { RabbitMQContainer, StartedRabbitMQContainer } from '@testcontainers/rabbitmq';
import { exportJWK, SignJWT } from 'jose';
import * as request from 'supertest';
import { configureApp } from '../src/app.setup';
import { validateEnv } from '../src/common/config/app.config';
import { NotificationWorkerService } from '../src/modules/notifications/notification-worker.service';
import { PrismaService } from '../src/prisma/prisma.service';

jest.setTimeout(180_000);

describe('Notification HTTP API, Guards, Health & Log Delivery Integration', () => {
  let pgContainer: StartedPostgreSqlContainer;
  let rmqContainer: StartedRabbitMQContainer;
  let jwksServer: Server;
  let app: INestApplication;
  let prisma: PrismaService;
  let workerService: NotificationWorkerService;

  let privateKey: crypto.KeyObject;
  const internalToken = 'api-integration-internal-token-12345';
  const originalEnv = { ...process.env };
  let dbUrl = '';
  let rmqUrl = '';
  let jwksUrl = '';

  async function signJwt(sub: string, subType: 'guest' | 'user', premium = false): Promise<string> {
    return new SignJWT({ sub_type: subType, premium })
      .setProtectedHeader({ alg: 'RS256', kid: 'test-kid' })
      .setSubject(sub)
      .setIssuedAt()
      .setExpirationTime('10m')
      .sign(privateKey);
  }

  beforeAll(async () => {
    const pair = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    privateKey = pair.privateKey;
    const jwk = await exportJWK(pair.publicKey);
    jwk.kid = 'test-kid';
    jwk.alg = 'RS256';
    jwk.use = 'sig';

    jwksServer = createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ keys: [jwk] }));
    });
    await new Promise<void>((resolve) => jwksServer.listen(0, '127.0.0.1', resolve));
    const addr = jwksServer.address();
    const jwksPort = typeof addr === 'object' && addr ? addr.port : 0;
    jwksUrl = `http://127.0.0.1:${jwksPort}/.well-known/jwks.json`;

    console.log('[api-integration] Starting PostgreSQL and RabbitMQ containers...');
    [pgContainer, rmqContainer] = await Promise.all([
      new PostgreSqlContainer('postgres:16-alpine')
        .withStartupTimeout(120_000)
        .start()
        .then((c) => {
          console.log('[api-integration] PostgreSQL container started');
          return c;
        }),
      new RabbitMQContainer('rabbitmq:3-management-alpine')
        .withStartupTimeout(120_000)
        .start()
        .then((c) => {
          console.log('[api-integration] RabbitMQ container started');
          return c;
        }),
    ]);

    const baseUri = pgContainer.getConnectionUri();
    dbUrl = `${baseUri}${baseUri.includes('?') ? '&' : '?'}pool_timeout=30`;
    rmqUrl = rmqContainer.getAmqpUrl();

    const serviceRoot = path.resolve(__dirname, '..');
    const prismaCli = path.join(serviceRoot, 'node_modules/prisma/build/index.js');
    console.log('[api-integration] Running prisma migrate deploy...');
    execFileSync(process.execPath, [prismaCli, 'migrate', 'deploy'], {
      cwd: serviceRoot,
      env: { ...process.env, DATABASE_URL: dbUrl },
      stdio: 'pipe',
    });

    process.env.NODE_ENV = 'test';
    process.env.PUSH_MODE = 'log';
    process.env.DATABASE_URL = dbUrl;
    process.env.DB_POOL_MAX = '20';
    process.env.RABBITMQ_URL = rmqUrl;
    process.env.IDENTITY_JWKS_URL = jwksUrl;
    process.env.JWKS_COOLDOWN_MS = '1000';
    process.env.INTERNAL_API_TOKEN = internalToken;
    process.env.TEMPLATES_CONFIG_PATH = path.resolve(serviceRoot, 'config/templates.json');
    process.env.DISABLE_WORKERS = 'true';
    process.env.DISABLE_RABBITMQ = 'true';

    // Set env vars first, then dynamically load AppModule
    const { AppModule } = await import('../src/app.module');
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();

    prisma = moduleRef.get(PrismaService);
    workerService = moduleRef.get(NotificationWorkerService);
  });

  afterAll(async () => {
    await app?.close();
    await new Promise<void>((resolve) => jwksServer?.close(() => resolve()));
    await Promise.all([pgContainer?.stop(), rmqContainer?.stop()]);
    process.env = originalEnv;
  });

  beforeEach(async () => {
    await prisma.$executeRawUnsafe(
      `TRUNCATE TABLE "device_tokens", "notification_prefs", "notifications", "outbox", "processed_events" RESTART IDENTITY CASCADE`,
    );
  });

  it('health/live, health/ready, and metrics respond with expected status', async () => {
    const live = await request(app.getHttpServer()).get('/health/live').expect(200);
    expect(live.body.data).toEqual({ status: 'ok', service: 'notification-service' });

    const ready = await request(app.getHttpServer()).get('/health/ready').expect(200);
    expect(ready.body.data.details.postgres.status).toBe('up');
    expect(ready.body.data.details.rabbitmq.status).toBe('up');

    const metrics = await request(app.getHttpServer()).get('/metrics').expect(200);
    expect(metrics.text).toContain('notification_deliveries_total');
  });

  it('rejects unauthenticated requests and invalid DTOs with standard error envelope', async () => {
    const unauth = await request(app.getHttpServer())
      .post('/v1/devices')
      .send({ platform: 'android', token: 'valid_token_123456' })
      .expect(401);
    expect(unauth.body.data).toBeNull();
    expect(unauth.body.error.code).toBe('UNAUTHENTICATED');

    const userJwt = await signJwt('usr_val', 'user');

    const badPlatform = await request(app.getHttpServer())
      .post('/v1/devices')
      .set('Authorization', `Bearer ${userJwt}`)
      .send({ platform: 'web', token: 'valid_token_123456' })
      .expect(422);
    expect(badPlatform.body.error.code).toBe('VALIDATION_FAILED');

    const shortToken = await request(app.getHttpServer())
      .post('/v1/devices')
      .set('Authorization', `Bearer ${userJwt}`)
      .send({ platform: 'ios', token: 'short' })
      .expect(422);
    expect(shortToken.body.error.code).toBe('VALIDATION_FAILED');

    const badChars = await request(app.getHttpServer())
      .post('/v1/devices')
      .set('Authorization', `Bearer ${userJwt}`)
      .send({ platform: 'ios', token: 'token with spaces!!' })
      .expect(422);
    expect(badChars.body.error.code).toBe('VALIDATION_FAILED');

    const badPref = await request(app.getHttpServer())
      .put('/v1/notification-prefs')
      .set('Authorization', `Bearer ${userJwt}`)
      .send({ push_enabled: 'yes' })
      .expect(422);
    expect(badPref.body.error.code).toBe('VALIDATION_FAILED');
  });

  it('guests can register tokens and manage notification prefs', async () => {
    const guestJwt = await signJwt('gst_api_1', 'guest');
    const token = 'guest_fcm_token_abcdef_1234';

    const reg = await request(app.getHttpServer())
      .post('/v1/devices')
      .set('Authorization', `Bearer ${guestJwt}`)
      .send({ platform: 'android', token })
      .expect(201);

    expect(reg.body.data).toMatchObject({
      subject_id: 'gst_api_1',
      platform: 'android',
      token_masked: '***1234',
      registered: true,
    });
    expect(JSON.stringify(reg.body)).not.toContain(token);

    const getInitial = await request(app.getHttpServer())
      .get('/v1/notification-prefs')
      .set('Authorization', `Bearer ${guestJwt}`)
      .expect(200);
    expect(getInitial.body.data).toEqual({ subject_id: 'gst_api_1', push_enabled: true });

    const putPref = await request(app.getHttpServer())
      .put('/v1/notification-prefs')
      .set('Authorization', `Bearer ${guestJwt}`)
      .send({ push_enabled: false })
      .expect(200);
    expect(putPref.body.data).toEqual({ subject_id: 'gst_api_1', push_enabled: false });

    const getUpdated = await request(app.getHttpServer())
      .get('/v1/notification-prefs')
      .set('Authorization', `Bearer ${guestJwt}`)
      .expect(200);
    expect(getUpdated.body.data).toEqual({ subject_id: 'gst_api_1', push_enabled: false });
  });

  it('token re-registration moves it between subjects and re-enables it', async () => {
    const jwtA = await signJwt('usr_move_a', 'user');
    const jwtB = await signJwt('usr_move_b', 'user');
    const sharedToken = 'shared_device_token_move_5555';

    await request(app.getHttpServer())
      .post('/v1/devices')
      .set('Authorization', `Bearer ${jwtA}`)
      .send({ platform: 'android', token: sharedToken })
      .expect(201);

    await prisma.deviceToken.update({
      where: { token: sharedToken },
      data: { disabled_at: new Date() },
    });

    await request(app.getHttpServer())
      .post('/v1/devices')
      .set('Authorization', `Bearer ${jwtB}`)
      .send({ platform: 'ios', token: sharedToken })
      .expect(201);

    const row = await prisma.deviceToken.findUniqueOrThrow({ where: { token: sharedToken } });
    expect(row.subject_id).toBe('usr_move_b');
    expect(row.platform).toBe('ios');
    expect(row.disabled_at).toBeNull();
  });

  it('delete by non-owner returns 204 and changes nothing; owner delete is repeatable 204', async () => {
    const ownerJwt = await signJwt('usr_del_owner', 'user');
    const otherJwt = await signJwt('usr_del_other', 'user');
    const token = 'owner_device_token_delete_7777';

    await request(app.getHttpServer())
      .post('/v1/devices')
      .set('Authorization', `Bearer ${ownerJwt}`)
      .send({ platform: 'ios', token })
      .expect(201);

    // Non-owner delete returns 204 without deleting
    await request(app.getHttpServer())
      .delete(`/v1/devices/${token}`)
      .set('Authorization', `Bearer ${otherJwt}`)
      .expect(204);
    expect(await prisma.deviceToken.count({ where: { token } })).toBe(1);

    // Owner delete returns 204 and is repeatable
    await request(app.getHttpServer())
      .delete(`/v1/devices/${token}`)
      .set('Authorization', `Bearer ${ownerJwt}`)
      .expect(204);
    expect(await prisma.deviceToken.count({ where: { token } })).toBe(0);

    await request(app.getHttpServer())
      .delete(`/v1/devices/${token}`)
      .set('Authorization', `Bearer ${ownerJwt}`)
      .expect(204);
  });

  it('admin role matrix enforces super_admin for POST /admin/notifications/test', async () => {
    // 1. Missing/invalid internal token -> 401
    const noToken = await request(app.getHttpServer())
      .post('/admin/notifications/test')
      .send({ subject_id: 'usr_1', title: 'Hi', body: 'There' })
      .expect(401);
    expect(noToken.body.error.code).toBe('UNAUTHENTICATED');

    // 2. Missing admin role headers -> 403 ADMIN_ROLE_REQUIRED
    const missingAdmin = await request(app.getHttpServer())
      .post('/admin/notifications/test')
      .set('X-Internal-Token', internalToken)
      .send({ subject_id: 'usr_1', title: 'Hi', body: 'There' })
      .expect(403);
    expect(missingAdmin.body.error.code).toBe('ADMIN_ROLE_REQUIRED');

    // 3. support role -> 403 ADMIN_ROLE_REQUIRED
    const supportRole = await request(app.getHttpServer())
      .post('/admin/notifications/test')
      .set('X-Internal-Token', internalToken)
      .set('X-Admin-Id', 'adm_support')
      .set('X-Admin-Role', 'support')
      .send({ subject_id: 'usr_1', title: 'Hi', body: 'There' })
      .expect(403);
    expect(supportRole.body.error.code).toBe('ADMIN_ROLE_REQUIRED');

    // 4. super_admin validation failure -> 422
    const invalidBody = await request(app.getHttpServer())
      .post('/admin/notifications/test')
      .set('X-Internal-Token', internalToken)
      .set('X-Admin-Id', 'adm_super')
      .set('X-Admin-Role', 'super_admin')
      .send({ subject_id: 'usr_1', title: '', body: 'x'.repeat(501) })
      .expect(422);
    expect(invalidBody.body.error.code).toBe('VALIDATION_FAILED');
  });

  it('admin test notification is delivered by worker through LogProvider and logs contain no full tokens', async () => {
    const capturedLogs: string[] = [];
    const logSpy = jest.spyOn(Logger.prototype, 'log').mockImplementation((msg: unknown) => {
      capturedLogs.push(typeof msg === 'string' ? msg : JSON.stringify(msg));
    });
    const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation((msg: unknown) => {
      capturedLogs.push(typeof msg === 'string' ? msg : JSON.stringify(msg));
    });
    const errSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation((msg: unknown) => {
      capturedLogs.push(typeof msg === 'string' ? msg : JSON.stringify(msg));
    });

    try {
      const secretDeviceToken = 'fcm_live_secret_token_never_logged_9876';
      const userJwt = await signJwt('usr_adm_target', 'user');

      await request(app.getHttpServer())
        .post('/v1/devices')
        .set('Authorization', `Bearer ${userJwt}`)
        .send({ platform: 'android', token: secretDeviceToken })
        .expect(201);

      const adminRes = await request(app.getHttpServer())
        .post('/admin/notifications/test')
        .set('X-Internal-Token', internalToken)
        .set('X-Admin-Id', 'adm_super_1')
        .set('X-Admin-Role', 'super_admin')
        .send({
          subject_id: 'usr_adm_target',
          title: 'Admin Smoke Title',
          body: 'Admin Smoke Body',
        })
        .expect(201);

      expect(adminRes.body.data).toMatchObject({
        subject_id: 'usr_adm_target',
        kind: 'admin_test',
        state: 'queued',
      });
      expect(JSON.stringify(adminRes.body)).not.toContain(secretDeviceToken);

      const processed = await workerService.processBatch();
      expect(processed).toBe(1);

      const row = await prisma.notification.findFirstOrThrow({
        where: { subject_id: 'usr_adm_target', kind: 'admin_test' },
      });
      expect(row.state).toBe('sent');
      expect(row.attempts).toBe(1);

      const combinedLogs = capturedLogs.join('\n');
      expect(combinedLogs).toContain('***9876');
      expect(combinedLogs).toContain('Admin Smoke Title');
      expect(combinedLogs).toContain('Admin Smoke Body');
      expect(combinedLogs).not.toContain(secretDeviceToken);
    } finally {
      logSpy.mockRestore();
      warnSpy.mockRestore();
      errSpy.mockRestore();
    }
  });

  it('startup fails in fcm mode without a service account', async () => {
    const savedEnv = { ...process.env };
    const validServiceAccountJson = JSON.stringify({
      project_id: 'chalobhaage-prod',
      client_email: 'fcm@chalobhaage-prod.iam.gserviceaccount.com',
      private_key:
        '-----BEGIN PRIVATE KEY-----\nMIIBVwIBADANBgkqhkiG9w0BAQEFAASCAT8wggE7AgEAAkEA\n-----END PRIVATE KEY-----\n',
    });

    try {
      const fcmMissingEnv: Record<string, unknown> = {
        NODE_ENV: 'production',
        PUSH_MODE: 'fcm',
        PORT: '3010',
        DATABASE_URL:
          'postgresql://notif:strong-prod-db-password-1234@127.0.0.1:5439/notification_db',
        RABBITMQ_URL: 'amqp://notif:strong-prod-rmq-password-1234@127.0.0.1:5675',
        IDENTITY_JWKS_URL: jwksUrl,
        INTERNAL_API_TOKEN: internalToken,
      };
      expect(() => validateEnv({ ...fcmMissingEnv })).toThrow(
        'Missing required env var when PUSH_MODE=fcm: FCM_SERVICE_ACCOUNT_JSON',
      );

      // Negative control on validateEnv with valid service account JSON
      expect(() =>
        validateEnv({ ...fcmMissingEnv, FCM_SERVICE_ACCOUNT_JSON: validServiceAccountJson }),
      ).not.toThrow();

      // Isolated AppModule load without FCM_SERVICE_ACCOUNT_JSON must reject with exact error
      process.env = {
        ...savedEnv,
        NODE_ENV: 'production',
        PUSH_MODE: 'fcm',
        PORT: '3010',
        DATABASE_URL:
          'postgresql://notif:strong-prod-db-password-1234@127.0.0.1:5439/notification_db',
        RABBITMQ_URL: 'amqp://notif:strong-prod-rmq-password-1234@127.0.0.1:5675',
        IDENTITY_JWKS_URL: jwksUrl,
        INTERNAL_API_TOKEN: internalToken,
        TEMPLATES_CONFIG_PATH: path.resolve(__dirname, '../config/templates.json'),
        SKIP_DB_CONNECT: 'true',
        DISABLE_RABBITMQ: 'true',
        DISABLE_WORKERS: 'true',
      };
      delete process.env.FCM_SERVICE_ACCOUNT_JSON;

      await expect(
        jest.isolateModulesAsync(async () => {
          const { Test: IsolatedTest } = await import('@nestjs/testing');
          const { AppModule } = await import('../src/app.module');
          const mod = await IsolatedTest.createTestingModule({ imports: [AppModule] }).compile();
          await mod.close();
        }),
      ).rejects.toThrow('Missing required env var when PUSH_MODE=fcm: FCM_SERVICE_ACCOUNT_JSON');

      // Negative control: isolated AppModule load with valid FCM_SERVICE_ACCOUNT_JSON succeeds
      process.env.FCM_SERVICE_ACCOUNT_JSON = validServiceAccountJson;
      await expect(
        jest.isolateModulesAsync(async () => {
          const { Test: IsolatedTest } = await import('@nestjs/testing');
          const { AppModule } = await import('../src/app.module');
          const mod = await IsolatedTest.createTestingModule({ imports: [AppModule] }).compile();
          await mod.close();
        }),
      ).resolves.toBeUndefined();
    } finally {
      process.env = savedEnv;
    }
  });
});
