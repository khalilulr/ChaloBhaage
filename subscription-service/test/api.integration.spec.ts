if (process.platform === 'win32' && !process.env.TESTCONTAINERS_RYUK_DISABLED) {
  process.env.TESTCONTAINERS_RYUK_DISABLED = 'true';
}

import { execFileSync } from 'node:child_process';
import * as http from 'node:http';
import * as path from 'node:path';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PostgreSqlContainer, StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { exportJWK, generateKeyPair, KeyLike, SignJWT } from 'jose';
import * as request from 'supertest';
import { ErrorCode } from '../src/common/errors/error-codes';
import { MS_PER_DAY } from '../src/domain';
import type { SubscriptionJobsService } from '../src/modules/jobs/subscription-jobs.service';
import type { PrismaService } from '../src/prisma/prisma.service';

jest.setTimeout(150_000);

describe('Subscription Service HTTP API Integration (PostgreSQL + JWKS)', () => {
  let container: StartedPostgreSqlContainer;
  let jwksServer: http.Server;
  let privateKey: KeyLike;
  let app: INestApplication;
  let prisma: PrismaService;
  let jobsService: SubscriptionJobsService;

  const originalEnv = { ...process.env };
  const internalToken = 'integration-internal-token-123456';
  const webhookSecret = 'integration-webhook-secret-123456';

  async function signToken(
    sub: string,
    subType: 'guest' | 'user',
    premium = false,
  ): Promise<string> {
    return new SignJWT({ sub_type: subType, premium })
      .setProtectedHeader({ alg: 'RS256', kid: 'test-key-1' })
      .setSubject(sub)
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(privateKey);
  }

  beforeAll(async () => {
    const keyPair = await generateKeyPair('RS256');
    privateKey = keyPair.privateKey;
    const publicJwk = await exportJWK(keyPair.publicKey);
    publicJwk.kid = 'test-key-1';
    publicJwk.use = 'sig';
    publicJwk.alg = 'RS256';

    jwksServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ keys: [publicJwk] }));
    });
    await new Promise<void>((resolve) => jwksServer.listen(0, '127.0.0.1', resolve));
    const addr = jwksServer.address();
    const jwksPort = typeof addr === 'object' && addr ? addr.port : 0;

    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    const baseUri = container.getConnectionUri();
    const dbUrl = `${baseUri}${baseUri.includes('?') ? '&' : '?'}pool_timeout=30`;

    const serviceRoot = path.resolve(__dirname, '..');
    const prismaCli = path.join(serviceRoot, 'node_modules/prisma/build/index.js');
    execFileSync(process.execPath, [prismaCli, 'migrate', 'deploy'], {
      cwd: serviceRoot,
      env: { ...process.env, DATABASE_URL: dbUrl },
      stdio: 'pipe',
    });

    process.env.NODE_ENV = 'test';
    process.env.DATABASE_URL = dbUrl;
    process.env.DB_POOL_MAX = '20';
    process.env.RABBITMQ_URL = 'amqp://guest:guest@localhost:5672';
    process.env.IDENTITY_JWKS_URL = `http://127.0.0.1:${jwksPort}/.well-known/jwks.json`;
    process.env.INTERNAL_API_TOKEN = internalToken;
    process.env.WEBHOOK_SECRET = webhookSecret;
    process.env.STORE_MODE = 'fake';
    process.env.DISABLE_RABBITMQ = 'true';

    const { AppModule } = await import('../src/app.module');
    const { configureApp } = await import('../src/app.setup');
    const { PrismaService: PrismaSvc } = await import('../src/prisma/prisma.service');
    const { SubscriptionJobsService: JobsSvc } =
      await import('../src/modules/jobs/subscription-jobs.service');

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication({ logger: false });
    configureApp(app);
    await app.init();

    prisma = moduleRef.get(PrismaSvc);
    jobsService = moduleRef.get(JobsSvc);
  });

  afterAll(async () => {
    if (app) {
      await app.close();
    }
    if (jwksServer) {
      await new Promise<void>((resolve) => jwksServer.close(() => resolve()));
    }
    if (container) {
      await container.stop();
    }
    process.env = originalEnv;
  });

  beforeEach(async () => {
    await prisma.$executeRawUnsafe(
      'TRUNCATE TABLE "receipts", "subscriptions", "user_premium", "idempotency_keys", "outbox", "processed_events" CASCADE',
    );
  });

  it('refuses guests with ACCOUNT_REQUIRED (403) across all user endpoints', async () => {
    const guestJwt = await signToken('g_1', 'guest');

    const getRes = await request(app.getHttpServer())
      .get('/v1/subscription')
      .set('Authorization', `Bearer ${guestJwt}`)
      .expect(403);
    expect(getRes.body.error.code).toBe(ErrorCode.ACCOUNT_REQUIRED);

    const verifyRes = await request(app.getHttpServer())
      .post('/v1/subscription/verify')
      .set('Authorization', `Bearer ${guestJwt}`)
      .set('Idempotency-Key', 'g_k1')
      .send({ store: 'google', product_id: 'pro', purchase_token: 'fake:active:30' })
      .expect(403);
    expect(verifyRes.body.error.code).toBe(ErrorCode.ACCOUNT_REQUIRED);

    const restoreRes = await request(app.getHttpServer())
      .post('/v1/subscription/restore')
      .set('Authorization', `Bearer ${guestJwt}`)
      .send({})
      .expect(403);
    expect(restoreRes.body.error.code).toBe(ErrorCode.ACCOUNT_REQUIRED);
  });

  it('supports idempotent verify (missing key 422, replay 200, conflict 409) and invalid receipt 422', async () => {
    const user1Jwt = await signToken('u_1', 'user');

    const emptyView = await request(app.getHttpServer())
      .get('/v1/subscription')
      .set('Authorization', `Bearer ${user1Jwt}`)
      .expect(200);
    expect(emptyView.body.data).toEqual({
      premium: false,
      status: null,
      product_id: null,
      current_period_end: null,
      auto_renew: false,
    });

    const missingKey = await request(app.getHttpServer())
      .post('/v1/subscription/verify')
      .set('Authorization', `Bearer ${user1Jwt}`)
      .send({ store: 'google', product_id: 'pro', purchase_token: 'fake:active:30' })
      .expect(422);
    expect(missingKey.body.error.code).toBe(ErrorCode.IDEMPOTENCY_KEY_REQUIRED);

    const badReceipt = await request(app.getHttpServer())
      .post('/v1/subscription/verify')
      .set('Authorization', `Bearer ${user1Jwt}`)
      .set('Idempotency-Key', 'k_bad')
      .send({ store: 'google', product_id: 'pro', purchase_token: 'not-valid' })
      .expect(422);
    expect(badReceipt.body.error.code).toBe(ErrorCode.RECEIPT_INVALID);

    const appleRes = await request(app.getHttpServer())
      .post('/v1/subscription/verify')
      .set('Authorization', `Bearer ${user1Jwt}`)
      .set('Idempotency-Key', 'k_apple')
      .send({ store: 'apple', product_id: 'pro', purchase_token: 'fake:active:30' })
      .expect(501);
    expect(appleRes.body.error.code).toBe(ErrorCode.NOT_IMPLEMENTED);

    const verified1 = await request(app.getHttpServer())
      .post('/v1/subscription/verify')
      .set('Authorization', `Bearer ${user1Jwt}`)
      .set('Idempotency-Key', 'k_ok')
      .send({ store: 'google', product_id: 'pro', purchase_token: 'fake:active:30' })
      .expect(200);
    expect(verified1.body.data.premium).toBe(true);
    expect(verified1.body.data.replayed).toBe(false);

    const replayed = await request(app.getHttpServer())
      .post('/v1/subscription/verify')
      .set('Authorization', `Bearer ${user1Jwt}`)
      .set('Idempotency-Key', 'k_ok')
      .send({ store: 'google', product_id: 'pro', purchase_token: 'fake:active:30' })
      .expect(200);
    expect(replayed.body.data.replayed).toBe(true);
    expect(replayed.body.data.subscription.id).toBe(verified1.body.data.subscription.id);

    const conflict = await request(app.getHttpServer())
      .post('/v1/subscription/verify')
      .set('Authorization', `Bearer ${user1Jwt}`)
      .set('Idempotency-Key', 'k_ok')
      .send({ store: 'google', product_id: 'pro_yearly', purchase_token: 'fake:active:30' })
      .expect(409);
    expect(conflict.body.error.code).toBe(ErrorCode.IDEMPOTENCY_CONFLICT);
  });

  it('rejects token owned by another user with SUBSCRIPTION_OWNED_BY_OTHER (409) on verify and restore', async () => {
    const user1Jwt = await signToken('u_1', 'user');
    const user2Jwt = await signToken('u_2', 'user');

    await request(app.getHttpServer())
      .post('/v1/subscription/verify')
      .set('Authorization', `Bearer ${user1Jwt}`)
      .set('Idempotency-Key', 'k_owner')
      .send({ store: 'google', product_id: 'pro', purchase_token: 'fake:active:30' })
      .expect(200);

    const stolen = await request(app.getHttpServer())
      .post('/v1/subscription/verify')
      .set('Authorization', `Bearer ${user2Jwt}`)
      .set('Idempotency-Key', 'k_steal')
      .send({ store: 'google', product_id: 'pro', purchase_token: 'fake:active:30' })
      .expect(409);
    expect(stolen.body.error.code).toBe(ErrorCode.SUBSCRIPTION_OWNED_BY_OTHER);

    const stolenRestore = await request(app.getHttpServer())
      .post('/v1/subscription/restore')
      .set('Authorization', `Bearer ${user2Jwt}`)
      .send({
        purchases: [{ store: 'google', product_id: 'pro', purchase_token: 'fake:active:30' }],
      })
      .expect(409);
    expect(stolenRestore.body.error.code).toBe(ErrorCode.SUBSCRIPTION_OWNED_BY_OTHER);

    const ownRestore = await request(app.getHttpServer())
      .post('/v1/subscription/restore')
      .set('Authorization', `Bearer ${user1Jwt}`)
      .send({})
      .expect(200);
    expect(ownRestore.body.data.premium).toBe(true);
    expect(ownRestore.body.data.restored_count).toBe(1);
  });

  it('enforces internal auth and admin role matrix (support and super_admin allowed, wrong role 403)', async () => {
    await request(app.getHttpServer()).get('/internal/users/u_adm/premium').expect(401);
    const internalEmpty = await request(app.getHttpServer())
      .get('/internal/users/u_adm/premium')
      .set('X-Internal-Token', internalToken)
      .expect(200);
    expect(internalEmpty.body.data).toEqual({
      user_id: 'u_adm',
      premium: false,
      premium_until: null,
    });

    const badRole = await request(app.getHttpServer())
      .post('/admin/subscriptions/grant')
      .set('X-Internal-Token', internalToken)
      .set('X-Admin-Id', 'adm_1')
      .set('X-Admin-Role', 'viewer')
      .send({ user_id: 'u_adm', days: 10, note: 'Valid admin note' })
      .expect(403);
    expect(badRole.body.error.code).toBe(ErrorCode.ADMIN_ROLE_REQUIRED);

    const shortNote = await request(app.getHttpServer())
      .post('/admin/subscriptions/grant')
      .set('X-Internal-Token', internalToken)
      .set('X-Admin-Id', 'adm_1')
      .set('X-Admin-Role', 'support')
      .send({ user_id: 'u_adm', days: 10, note: 'abc' })
      .expect(422);
    expect(shortNote.body.error.code).toBe(ErrorCode.VALIDATION_FAILED);
  });

  it('admin grant makes user premium and emits premium.changed; admin revoke makes user non-premium', async () => {
    const grantRes = await request(app.getHttpServer())
      .post('/admin/subscriptions/grant')
      .set('X-Internal-Token', internalToken)
      .set('X-Admin-Id', 'adm_1')
      .set('X-Admin-Role', 'support')
      .send({ user_id: 'u_adm', days: 10, note: 'Support grant 10 days' })
      .expect(200);
    expect(grantRes.body.data.premium).toBe(true);
    expect(grantRes.body.data.subscription.store).toBe('admin');

    const adminView = await request(app.getHttpServer())
      .get('/admin/subscriptions/u_adm')
      .set('X-Internal-Token', internalToken)
      .set('X-Admin-Id', 'adm_1')
      .set('X-Admin-Role', 'super_admin')
      .expect(200);
    expect(adminView.body.data.premium).toBe(true);
    expect(adminView.body.data.subscriptions).toHaveLength(1);

    const outboxAfterGrant = await prisma.outbox.findMany();
    expect(outboxAfterGrant).toHaveLength(1);
    expect(outboxAfterGrant[0].payload).toMatchObject({
      type: 'premium.changed',
      payload: { user_id: 'u_adm', premium: true },
    });

    const revokeRes = await request(app.getHttpServer())
      .post('/admin/subscriptions/revoke')
      .set('X-Internal-Token', internalToken)
      .set('X-Admin-Id', 'adm_1')
      .set('X-Admin-Role', 'super_admin')
      .send({ user_id: 'u_adm', note: 'Revoke promotional access' })
      .expect(200);
    expect(revokeRes.body.data.premium).toBe(false);
    expect(await prisma.outbox.count()).toBe(2);
  });

  it('expiry job expires past active/grace subscriptions and emits premium.changed once', async () => {
    await prisma.subscription.create({
      data: {
        id: 'sub_exp_1',
        user_id: 'u_exp',
        store: 'google',
        product_id: 'pro',
        original_txn_id: 'txn_exp_1',
        status: 'active',
        current_period_end: new Date(Date.now() - MS_PER_DAY),
        auto_renew: true,
      },
    });
    await prisma.userPremium.create({
      data: {
        user_id: 'u_exp',
        premium: true,
        premium_until: new Date(Date.now() - MS_PER_DAY),
      },
    });

    const job1 = await jobsService.runExpiryJob(new Date());
    expect(job1).toEqual({ skipped: false, expiredCount: 1, affectedUsers: 1, eventsEmitted: 1 });
    const job2 = await jobsService.runExpiryJob(new Date());
    expect(job2).toEqual({ skipped: false, expiredCount: 0, affectedUsers: 0, eventsEmitted: 0 });
  });

  it('enforces Google webhook secret rejection (401), notification idempotency, Apple 501, and health/metrics', async () => {
    await request(app.getHttpServer()).post('/webhooks/google').send({}).expect(401);
    await request(app.getHttpServer())
      .post('/webhooks/google')
      .set('X-Webhook-Secret', 'wrong')
      .send({})
      .expect(401);

    const appleWh = await request(app.getHttpServer()).post('/webhooks/apple').send({}).expect(501);
    expect(appleWh.body.error.code).toBe(ErrorCode.NOT_IMPLEMENTED);

    await request(app.getHttpServer())
      .post('/webhooks/google')
      .set('X-Webhook-Secret', webhookSecret)
      .send({})
      .expect(400);

    const ignoredWh = await request(app.getHttpServer())
      .post('/webhooks/google')
      .set('X-Webhook-Secret', webhookSecret)
      .send({
        message: {
          messageId: 'pubsub_test_1',
          data: Buffer.from(JSON.stringify({ testNotification: { version: '1.0' } })).toString(
            'base64',
          ),
        },
      })
      .expect(200);
    expect(ignoredWh.body.data).toMatchObject({ received: true, applied: false, ignored: true });

    const userWhJwt = await signToken('u_wh', 'user');
    await request(app.getHttpServer())
      .post('/v1/subscription/verify')
      .set('Authorization', `Bearer ${userWhJwt}`)
      .set('Idempotency-Key', 'wh_init')
      .send({ store: 'google', product_id: 'pro', purchase_token: 'fake:active:15' })
      .expect(200);

    const whBody = {
      message: {
        messageId: 'pubsub_msg_1',
        data: Buffer.from(
          JSON.stringify({
            subscriptionNotification: {
              notificationType: 2,
              subscriptionId: 'pro',
              purchaseToken: 'fake:active:15',
            },
          }),
          'utf8',
        ).toString('base64'),
      },
    };

    const wh1 = await request(app.getHttpServer())
      .post('/webhooks/google')
      .set('X-Webhook-Secret', webhookSecret)
      .send(whBody)
      .expect(200);
    expect(wh1.body.data).toMatchObject({ received: true, duplicate: false, applied: true });

    const wh2 = await request(app.getHttpServer())
      .post('/webhooks/google')
      .set('X-Webhook-Secret', webhookSecret)
      .send(whBody)
      .expect(200);
    expect(wh2.body.data).toEqual({ received: true, duplicate: true, applied: false });

    await request(app.getHttpServer()).get('/health/live').expect(200);
    const metricsRes = await request(app.getHttpServer()).get('/metrics').expect(200);
    expect(metricsRes.text).toContain('subscription_http_requests_total');
  });
});
