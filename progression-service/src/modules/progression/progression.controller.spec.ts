import * as http from 'node:http';
import * as path from 'node:path';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as jose from 'jose';
import * as request from 'supertest';
import { ErrorCode } from '../../common/errors/error-codes';

describe('Progression HTTP Endpoints & Guest Guard (unit)', () => {
  let jwksServer: http.Server;
  let app: INestApplication;
  let privateKey: jose.KeyLike;
  const internalToken = 'controller-unit-internal-token';
  const originalEnv = { ...process.env };

  async function signJwt(sub: string, subType: 'guest' | 'user', premium = false): Promise<string> {
    return new jose.SignJWT({ sub_type: subType, premium })
      .setProtectedHeader({ alg: 'RS256', kid: 'test-key-1' })
      .setSubject(sub)
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(privateKey);
  }

  beforeAll(async () => {
    const keyPair = await jose.generateKeyPair('RS256');
    privateKey = keyPair.privateKey;
    const jwk = await jose.exportJWK(keyPair.publicKey);
    const jwksJson = JSON.stringify({
      keys: [{ ...jwk, kid: 'test-key-1', use: 'sig', alg: 'RS256' }],
    });

    jwksServer = http.createServer((req, res) => {
      if (req.url === '/.well-known/jwks.json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(jwksJson);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => jwksServer.listen(0, '127.0.0.1', r));

    process.env.NODE_ENV = 'test';
    process.env.SKIP_DB_CONNECT = 'true';
    process.env.DISABLE_RABBITMQ = 'true';
    process.env.SKIP_CONFIG_FETCH = 'true';
    process.env.CONFIG_FALLBACK_PATH = path.resolve(
      __dirname,
      '../../../config/progression-config.json',
    );
    process.env.DATABASE_URL = 'postgresql://u:p@localhost:5432/db';
    process.env.RABBITMQ_URL = 'amqp://guest:guest@localhost:5672';
    process.env.IDENTITY_JWKS_URL = `http://127.0.0.1:${(jwksServer.address() as { port: number }).port}/.well-known/jwks.json`;
    process.env.INTERNAL_API_TOKEN = internalToken;
    process.env.CONFIG_SERVICE_URL = 'http://127.0.0.1:3007';
    process.env.VERIFICATION_URL = 'http://127.0.0.1:3003';
    process.env.WALLET_URL = 'http://127.0.0.1:3004';

    const { AppModule } = await import('../../app.module');
    const { configureApp } = await import('../../app.setup');
    const { PrismaService } = await import('../../prisma/prisma.service');

    const fakePrisma = {
      $connect: async () => undefined,
      $disconnect: async () => undefined,
      $queryRaw: async () => [{ '?column?': 1 }],
      userLevel: { findUnique: async () => ({ user_id: 'u_1', current_level: 1 }) },
      levelRecord: { count: async () => 0, findMany: async () => [] },
      rating: {
        findMany: async () => [{ user_id: 'u_1', rating: 1250, tier: 'newbie' }],
        findUnique: async () => ({ user_id: 'u_1', rating: 1250, tier: 'newbie' }),
        count: async () => 0,
      },
      userStats: { findUnique: async () => null },
      streak: { findUnique: async () => null },
      userBadge: { findMany: async () => [], count: async () => 0 },
      levelsBlockCache: { findUnique: async () => null },
      premiumCache: { findUnique: async () => null },
      userArea: { findUnique: async () => null, findMany: async () => [] },
      areaScope: { findMany: async () => [], findUnique: async () => null },
    };

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(PrismaService)
      .useValue(fakePrisma)
      .compile();

    app = moduleRef.createNestApplication({ logger: false });
    configureApp(app);
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
    jwksServer?.closeAllConnections();
    await new Promise<void>((r) => jwksServer.close(() => r()));
    process.env = originalEnv;
  });

  it('refuses guests with ACCOUNT_REQUIRED (403) on every user endpoint', async () => {
    const guestJwt = await signJwt('g_unit', 'guest');
    const endpoints = [
      request(app.getHttpServer()).get('/v1/levels').set('Authorization', `Bearer ${guestJwt}`),
      request(app.getHttpServer())
        .post('/v1/levels/skip')
        .set('Authorization', `Bearer ${guestJwt}`)
        .set('Idempotency-Key', 'k-g')
        .send({ from_level: 1, levels: 1 }),
      request(app.getHttpServer()).get('/v1/me/profile').set('Authorization', `Bearer ${guestJwt}`),
      request(app.getHttpServer()).get('/v1/profile/me').set('Authorization', `Bearer ${guestJwt}`),
      request(app.getHttpServer())
        .patch('/v1/profile/area-ranks')
        .set('Authorization', `Bearer ${guestJwt}`)
        .send({ enabled: false, area: null }),
      request(app.getHttpServer()).get('/v1/me/badges').set('Authorization', `Bearer ${guestJwt}`),
      request(app.getHttpServer())
        .put('/v1/me/badges/featured')
        .set('Authorization', `Bearer ${guestJwt}`)
        .send({ badge_ids: [] }),
      request(app.getHttpServer())
        .get('/v1/leaderboard?type=run&limit=10')
        .set('Authorization', `Bearer ${guestJwt}`),
      request(app.getHttpServer())
        .post('/v1/streak/freeze')
        .set('Authorization', `Bearer ${guestJwt}`)
        .send({ date: '2026-12-09' }),
      request(app.getHttpServer())
        .patch('/v1/streak/timezone')
        .set('Authorization', `Bearer ${guestJwt}`)
        .send({ timezone: 'Asia/Kolkata' }),
    ];

    for (const reqPromise of endpoints) {
      const res = await reqPromise;
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe(ErrorCode.ACCOUNT_REQUIRED);
    }

    // GET /v1/streak is allowed for guests and returns 28-day empty calendar
    const guestStreak = await request(app.getHttpServer())
      .get('/v1/streak')
      .set('Authorization', `Bearer ${guestJwt}`)
      .expect(200);
    expect(guestStreak.body.data.current_streak_days).toBe(0);
    expect(guestStreak.body.data.calendar).toHaveLength(28);
    expect(guestStreak.body.data.freezes.available).toBe(0);
    expect(guestStreak.body.data.freezes.freezable_dates).toEqual([]);
  });

  it('serves user profile, badges, leaderboard, and internal progress endpoints', async () => {
    const userJwt = await signJwt('u_1', 'user');

    const profileRes = await request(app.getHttpServer())
      .get('/v1/me/profile')
      .set('Authorization', `Bearer ${userJwt}`)
      .expect(200);
    expect(profileRes.body.data.user_id).toBe('u_1');

    const fullProfileRes = await request(app.getHttpServer())
      .get('/v1/profile/me')
      .set('Authorization', `Bearer ${userJwt}`)
      .expect(200);
    expect(fullProfileRes.body.data.user.id).toBe('u_1');
    expect(fullProfileRes.body.data.areaRanks).toEqual({ enabled: false, items: [] });

    const badgesRes = await request(app.getHttpServer())
      .get('/v1/me/badges')
      .set('Authorization', `Bearer ${userJwt}`)
      .expect(200);
    expect(badgesRes.body.data.featured_max).toBe(3);

    const lbRes = await request(app.getHttpServer())
      .get('/v1/leaderboard?type=run&limit=10')
      .set('Authorization', `Bearer ${userJwt}`)
      .expect(200);
    expect(lbRes.body.data.entries[0]).toEqual({
      rank: 1,
      user_id: 'u_1',
      rating: 1250,
      tier: 'newbie',
    });

    // Rejects > 3 featured badges
    await request(app.getHttpServer())
      .put('/v1/me/badges/featured')
      .set('Authorization', `Bearer ${userJwt}`)
      .send({ badge_ids: ['a', 'b', 'c', 'd'] })
      .expect(422);

    // Internal progress requires X-Internal-Token
    await request(app.getHttpServer())
      .get('/internal/users/u_1/progress')
      .set('Authorization', `Bearer ${userJwt}`)
      .expect(401);

    const internalRes = await request(app.getHttpServer())
      .get('/internal/users/u_1/progress')
      .set('X-Internal-Token', internalToken)
      .expect(200);
    expect(internalRes.body.data.user_id).toBe('u_1');

    // POST /v1/streak/freeze requires Idempotency-Key header
    await request(app.getHttpServer())
      .post('/v1/streak/freeze')
      .set('Authorization', `Bearer ${userJwt}`)
      .send({ date: '2026-12-21' })
      .expect(422)
      .expect((res) => {
        expect(res.body.error.code).toBe(ErrorCode.IDEMPOTENCY_KEY_REQUIRED);
      });

    // GET /v1/streak and GET /v1/profile/me agree on current_streak_days
    const userStreak = await request(app.getHttpServer())
      .get('/v1/streak')
      .set('Authorization', `Bearer ${userJwt}`)
      .expect(200);
    expect(userStreak.body.data.current_streak_days).toBe(
      fullProfileRes.body.data.records.currentStreakDays,
    );
  });
});
