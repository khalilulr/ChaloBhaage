if (process.platform === 'win32' && !process.env.TESTCONTAINERS_RYUK_DISABLED) {
  process.env.TESTCONTAINERS_RYUK_DISABLED = 'true';
}

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PostgreSqlContainer, StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { RabbitMQContainer, StartedRabbitMQContainer } from '@testcontainers/rabbitmq';
import * as amqp from 'amqplib';
import * as jose from 'jose';
import * as request from 'supertest';
import type { ProgressionConfig } from '../src/common/config/progression-config.types';
import { ErrorCode } from '../src/common/errors/error-codes';
import type { PrismaService } from '../src/prisma/prisma.service';

jest.setTimeout(300_000);

async function waitFor(
  predicate: () => Promise<boolean>,
  timeoutMs = 20_000,
  intervalMs = 100,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

function makeEnvelope<T>(
  type: string,
  producer: string,
  payload: T,
  eventId = `ev_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
) {
  return {
    event_id: eventId,
    type,
    version: 1,
    occurred_at: '2026-12-10T09:00:00Z',
    producer,
    trace_id: `tr_${eventId}`,
    payload,
  };
}

function utcDaysAgo(days: number): string {
  return new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
}

describe('Step 3 Progression API, Ratings, Badges, Streaks, Merge & Purge Integration (PostgreSQL + RabbitMQ)', () => {
  let pgContainer: StartedPostgreSqlContainer;
  let rmqContainer: StartedRabbitMQContainer;
  let jwksServer: http.Server;
  let configServer: http.Server;
  let verificationServer: http.Server;
  let walletServer: http.Server;

  let app: INestApplication;
  let prisma: PrismaService;
  let amqpConn: amqp.ChannelModel;
  let amqpCh: amqp.Channel;
  let eventsExchange = 'chalobhaage.events';
  let privateKey: jose.KeyLike;
  let walletCalls = 0;

  const internalToken = 'step3-integration-internal-token';
  const originalEnv = { ...process.env };

  async function signJwt(sub: string, subType: 'guest' | 'user', premium = false): Promise<string> {
    return new jose.SignJWT({ sub_type: subType, premium })
      .setProtectedHeader({ alg: 'RS256', kid: 'test-key-1' })
      .setSubject(sub)
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(privateKey);
  }

  function publishEvent(topic: string, env: unknown): void {
    amqpCh.publish(eventsExchange, topic, Buffer.from(JSON.stringify(env)), {
      persistent: true,
      contentType: 'application/json',
    });
  }

  beforeAll(async () => {
    const sampleCfg = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, '../config/progression-config.json'), 'utf-8'),
    ) as ProgressionConfig;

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
    configServer = http.createServer((req, res) => {
      if (req.url === '/internal/config/snapshot') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: sampleCfg, error: null }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    verificationServer = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          data: {
            user_id: req.url?.split('/')[3] ?? 'u_1',
            levels_available: true,
            blocked: false,
            blocked_until: null,
          },
          error: null,
        }),
      );
    });
    walletServer = http.createServer((req, res) => {
      walletCalls += 1;
      if (req.url?.includes('/internal/consumables/streak_freeze/inventory')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            data: {
              shop_item_id: 'streak_freeze',
              price: 100,
              is_active: true,
              available: 1,
            },
            error: null,
          }),
        );
        return;
      }
      if (req.url === '/internal/consumables/use') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            data: { usage_id: `cu_${walletCalls}`, remaining_quantity: 0, replayed: false },
            error: null,
          }),
        );
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({ data: { ledger_id: `l_${walletCalls}`, balance: 500, replayed: false } }),
      );
    });

    await Promise.all([
      new Promise<void>((r) => jwksServer.listen(0, '127.0.0.1', r)),
      new Promise<void>((r) => configServer.listen(0, '127.0.0.1', r)),
      new Promise<void>((r) => verificationServer.listen(0, '127.0.0.1', r)),
      new Promise<void>((r) => walletServer.listen(0, '127.0.0.1', r)),
    ]);

    console.info('[step3-integration] Starting PostgreSQL & RabbitMQ containers...');
    const pgStart = new PostgreSqlContainer('postgres:16-alpine')
      .withStartupTimeout(120_000)
      .start()
      .then((c) => {
        console.info('[step3-integration] PostgreSQL container started');
        return c;
      });
    const rmqStart = new RabbitMQContainer('rabbitmq:3.13-management-alpine')
      .withStartupTimeout(120_000)
      .start()
      .then((c) => {
        console.info('[step3-integration] RabbitMQ container started');
        return c;
      });
    [pgContainer, rmqContainer] = await Promise.all([pgStart, rmqStart]);

    const baseUri = pgContainer.getConnectionUri();
    const dbUrl = `${baseUri}${baseUri.includes('?') ? '&' : '?'}pool_timeout=30`;
    const rmqUrl = rmqContainer.getAmqpUrl();

    const serviceRoot = path.resolve(__dirname, '..');
    const prismaCli = path.join(serviceRoot, 'node_modules/prisma/build/index.js');
    execFileSync(process.execPath, [prismaCli, 'migrate', 'deploy'], {
      cwd: serviceRoot,
      env: { ...process.env, DATABASE_URL: dbUrl },
      stdio: 'pipe',
    });
    console.info('[step3-integration] Prisma migrations deployed');

    process.env.NODE_ENV = 'test';
    process.env.DATABASE_URL = dbUrl;
    process.env.RABBITMQ_URL = rmqUrl;
    process.env.IDENTITY_JWKS_URL = `http://127.0.0.1:${(jwksServer.address() as { port: number }).port}/.well-known/jwks.json`;
    process.env.INTERNAL_API_TOKEN = internalToken;
    process.env.CONFIG_SERVICE_URL = `http://127.0.0.1:${(configServer.address() as { port: number }).port}`;
    process.env.VERIFICATION_URL = `http://127.0.0.1:${(verificationServer.address() as { port: number }).port}`;
    process.env.WALLET_URL = `http://127.0.0.1:${(walletServer.address() as { port: number }).port}`;
    process.env.OUTBOX_POLL_INTERVAL_MS = '100';
    process.env.MERGE_BATCH_SIZE = '2';

    const { AppModule } = await import('../src/app.module');
    const { configureApp } = await import('../src/app.setup');
    const { CONSUMED_EVENT_TYPES } =
      await import('../src/modules/events/progression-events.handler');
    const { EVENTS_EXCHANGE, queueNameFor } =
      await import('../src/modules/events/event-consumer.service');
    const { PrismaService } = await import('../src/prisma/prisma.service');
    eventsExchange = EVENTS_EXCHANGE;

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication({ logger: false });
    configureApp(app);
    await app.init();
    prisma = app.get(PrismaService);
    console.info('[step3-integration] Nest app initialized, waiting for AMQP consumers...');

    await waitFor(async () => {
      const conn = await amqp.connect(rmqUrl);
      conn.on('error', () => undefined);
      try {
        const ch = await conn.createChannel();
        ch.on('error', () => undefined);
        for (const eventType of CONSUMED_EVENT_TYPES) {
          const q = await ch.checkQueue(queueNameFor(eventType));
          if (q.consumerCount < 1) {
            await ch.close().catch(() => undefined);
            return false;
          }
        }
        await ch.close().catch(() => undefined);
        return true;
      } catch {
        return false;
      } finally {
        await conn.close().catch(() => undefined);
      }
    });
    console.info('[step3-integration] AMQP consumers ready');

    amqpConn = await amqp.connect(rmqUrl);
    amqpConn.on('error', () => undefined);
    amqpCh = await amqpConn.createChannel();
    amqpCh.on('error', () => undefined);
    await amqpCh.assertExchange(eventsExchange, 'topic', { durable: true });
  });

  afterAll(async () => {
    await amqpCh?.close().catch(() => undefined);
    await amqpConn?.close().catch(() => undefined);
    await app?.close().catch(() => undefined);
    await rmqContainer?.stop().catch(() => undefined);
    await pgContainer?.stop().catch(() => undefined);
    for (const s of [jwksServer, configServer, verificationServer, walletServer]) {
      if (s) {
        s.closeAllConnections();
        await new Promise<void>((r) => s.close(() => r()));
      }
    }
    process.env = originalEnv;
  });

  it('refuses guests on every user endpoint with ACCOUNT_REQUIRED (403)', async () => {
    const guestJwt = await signJwt('g_only', 'guest');
    const checks = [
      request(app.getHttpServer()).get('/v1/levels').set('Authorization', `Bearer ${guestJwt}`),
      request(app.getHttpServer())
        .post('/v1/levels/skip')
        .set('Authorization', `Bearer ${guestJwt}`)
        .set('Idempotency-Key', 'g-skip')
        .send({ from_level: 1, levels: 1 }),
      request(app.getHttpServer()).get('/v1/me/profile').set('Authorization', `Bearer ${guestJwt}`),
      request(app.getHttpServer()).get('/v1/me/badges').set('Authorization', `Bearer ${guestJwt}`),
      request(app.getHttpServer())
        .put('/v1/me/badges/featured')
        .set('Authorization', `Bearer ${guestJwt}`)
        .send({ badge_ids: [] }),
      request(app.getHttpServer())
        .get('/v1/leaderboard?type=run&limit=5')
        .set('Authorization', `Bearer ${guestJwt}`),
      request(app.getHttpServer())
        .post('/v1/streak/freeze')
        .set('Authorization', `Bearer ${guestJwt}`)
        .send({ date: utcDaysAgo(1) }),
    ];

    const responses = await Promise.all(checks);
    for (const res of responses) {
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe(ErrorCode.ACCOUNT_REQUIRED);
    }
  });

  it('updates rating replay-safely and evaluates tier using cleared levels only (not skipped levels)', async () => {
    const userId = 'u_tier_skip';
    const jwt = await signJwt(userId, 'user');

    // Skip levels 1 and 2 -> current_level = 3, but 0 CLEARED levels
    await request(app.getHttpServer())
      .post('/v1/levels/skip')
      .set('Authorization', `Bearer ${jwt}`)
      .set('Idempotency-Key', 'skip-tier-check')
      .send({ from_level: 1, levels: 2 })
      .expect(200);

    // Clear L3 (3000m <= 1620s) with fast pace; replay duplicate event_id and same activity_id
    const act1 = makeEnvelope(
      'activity.verified',
      'verification-service',
      {
        activity_id: 'act_tier_1',
        owner_id: userId,
        owner_type: 'user',
        type: 'run',
        started_at: `${utcDaysAgo(2)}T08:00:00Z`,
        distance_m: 3500,
        duration_s: 700,
        avg_pace_s_per_km: 200,
        best_km_s: 190,
        splits: [190],
        room_id: null,
        risk_level: 'low',
        config_version: 1,
        source: 'auto',
      },
      'ev_tier_1',
    );
    publishEvent('activity.verified', act1);
    publishEvent('activity.verified', act1); // duplicate event_id
    publishEvent('activity.verified', { ...act1, event_id: 'ev_tier_1_dup_act' }); // duplicate activity_id

    await waitFor(async () => {
      const s = await prisma.userStats.findUnique({ where: { user_id: userId } });
      return s?.runs === 1;
    });
    await new Promise((r) => setTimeout(r, 250));

    // Only 1 rating_event recorded; rating > 1200, but cleared=1 (skipped L1/L2 don't count!) -> still newbie
    const ratingEvents = await prisma.ratingEvent.findMany({ where: { user_id: userId } });
    expect(ratingEvents).toHaveLength(1);
    const statsAfterReplay = await prisma.userStats.findUnique({ where: { user_id: userId } });
    expect(statsAfterReplay?.runs).toBe(1);
    const r1 = await prisma.rating.findUnique({
      where: { user_id_type: { user_id: userId, type: 'run' } },
    });
    expect(r1?.rating).toBeGreaterThan(1200);
    expect(r1?.tier).toBe('newbie');

    // Grant premium and clear L4 -> now 2 CLEARED levels -> unlocks 'pupil' and emits rank.changed once!
    publishEvent(
      'premium.changed',
      makeEnvelope('premium.changed', 'subscription-service', {
        user_id: userId,
        premium: true,
        premium_until: null,
      }),
    );
    await waitFor(async () => {
      const p = await prisma.premiumCache.findUnique({ where: { user_id: userId } });
      return p?.premium === true;
    });

    publishEvent(
      'activity.verified',
      makeEnvelope(
        'activity.verified',
        'verification-service',
        {
          activity_id: 'act_tier_2',
          owner_id: userId,
          owner_type: 'user',
          type: 'run',
          started_at: `${utcDaysAgo(1)}T08:00:00Z`,
          distance_m: 5000,
          duration_s: 1500,
          avg_pace_s_per_km: 300,
          best_km_s: 290,
          splits: [290],
          room_id: null,
          risk_level: 'low',
          config_version: 1,
          source: 'auto',
        },
        'ev_tier_2',
      ),
    );

    await waitFor(async () => {
      const r = await prisma.rating.findUnique({
        where: { user_id_type: { user_id: userId, type: 'run' } },
      });
      return r?.tier === 'pupil';
    });

    const rankEvents = await prisma.outbox.findMany({ where: { topic: 'rank.changed' } });
    expect(
      rankEvents.filter(
        (e) => (e.payload as { payload: { user_id: string } }).payload.user_id === userId,
      ),
    ).toHaveLength(1);
  });

  it('updates race Elo with ties counting half, ignores guests, and serves leaderboard rank query', async () => {
    publishEvent(
      'race.finished',
      makeEnvelope(
        'race.finished',
        'room-service',
        {
          room_id: 'rm_elo_int',
          mode: 'distance',
          results: [
            {
              member_id: 'm1',
              subject_id: 'u_elo_1',
              subject_type: 'user',
              rank: 1,
              distance_m: 5000,
              finish_s: 1100,
              tied: false,
            },
            {
              member_id: 'm2',
              subject_id: 'u_elo_2',
              subject_type: 'user',
              rank: 2,
              distance_m: 5000,
              finish_s: 1200,
              tied: true,
            },
            {
              member_id: 'm3',
              subject_id: 'u_elo_3',
              subject_type: 'user',
              rank: 2,
              distance_m: 5000,
              finish_s: 1200,
              tied: true,
            },
            {
              member_id: 'm4',
              subject_id: 'g_elo_guest',
              subject_type: 'guest',
              rank: 1,
              distance_m: 5000,
              finish_s: 1000,
              tied: false,
            },
          ],
        },
        'ev_race_elo_1',
      ),
    );

    await waitFor(async () => {
      const s = await prisma.userStats.findUnique({ where: { user_id: 'u_elo_3' } });
      return s?.races_finished === 1;
    });

    const r1 = await prisma.rating.findUnique({
      where: { user_id_type: { user_id: 'u_elo_1', type: 'run' } },
    });
    const r2 = await prisma.rating.findUnique({
      where: { user_id_type: { user_id: 'u_elo_2', type: 'run' } },
    });
    const r3 = await prisma.rating.findUnique({
      where: { user_id_type: { user_id: 'u_elo_3', type: 'run' } },
    });
    expect(r1?.rating).toBe(1216);
    expect(r2?.rating).toBe(1192);
    expect(r3?.rating).toBe(1192);
    expect(await prisma.userStats.findUnique({ where: { user_id: 'g_elo_guest' } })).toBeNull();

    const jwt2 = await signJwt('u_elo_2', 'user');
    const lbRes = await request(app.getHttpServer())
      .get('/v1/leaderboard?type=run&limit=2')
      .set('Authorization', `Bearer ${jwt2}`)
      .expect(200);
    expect(lbRes.body.data.entries).toHaveLength(2);
    expect(lbRes.body.data.caller.user_id).toBe('u_elo_2');
    expect(lbRes.body.data.caller.rank).toBeGreaterThanOrEqual(2);
  });

  it('applies streak freeze from shop.purchased on missed UTC day within 7 days and preserves streak across gap', async () => {
    const userId = 'u_streak_int';
    const jwt = await signJwt(userId, 'user');
    const dayActive1 = utcDaysAgo(2);
    const dayMissed = utcDaysAgo(1);
    const dayActive2 = utcDaysAgo(0);

    // 1. Run 2 days ago -> current_days = 1
    publishEvent(
      'activity.verified',
      makeEnvelope(
        'activity.verified',
        'verification-service',
        {
          activity_id: 'act_st_1',
          owner_id: userId,
          owner_type: 'user',
          type: 'run',
          started_at: `${dayActive1}T08:00:00Z`,
          distance_m: 1000,
          duration_s: 300,
          avg_pace_s_per_km: 300,
          best_km_s: 300,
          splits: [300],
          room_id: null,
          risk_level: 'low',
          config_version: 1,
          source: 'auto',
        },
        'ev_st_1',
      ),
    );
    // 2. Purchase streak_freeze via shop.purchased
    publishEvent(
      'shop.purchased',
      makeEnvelope('shop.purchased', 'wallet-service', {
        user_id: userId,
        purchase_id: 'pu_st_1',
        item_id: 'streak_freeze',
        item_type: 'streak_freeze',
      }),
    );

    await waitFor(async () => {
      const st = await prisma.streak.findUnique({ where: { user_id: userId } });
      return st?.longest_days === 1 && st?.current_days === 0 && st?.freezes_available === 1;
    });

    // 3. Apply freeze for missed yesterday via POST /v1/streak/freeze
    const freezeRes = await request(app.getHttpServer())
      .post('/v1/streak/freeze')
      .set('Authorization', `Bearer ${jwt}`)
      .set('Idempotency-Key', 'st-freeze-int-1')
      .send({ date: dayMissed })
      .expect(200);
    expect(freezeRes.body.data.freezes_available).toBe(0);
    expect(freezeRes.body.data.current_streak_days).toBe(1);

    // 4. Run today -> missed day is frozen, so streak increments to 2 instead of resetting to 1
    publishEvent(
      'activity.verified',
      makeEnvelope(
        'activity.verified',
        'verification-service',
        {
          activity_id: 'act_st_2',
          owner_id: userId,
          owner_type: 'user',
          type: 'walk',
          started_at: `${dayActive2}T08:00:00Z`,
          distance_m: 1000,
          duration_s: 600,
          avg_pace_s_per_km: 600,
          best_km_s: null,
          splits: [600],
          room_id: null,
          risk_level: 'low',
          config_version: 1,
          source: 'auto',
        },
        'ev_st_2',
      ),
    );

    await waitFor(async () => {
      const st = await prisma.streak.findUnique({ where: { user_id: userId } });
      return st?.current_days === 2;
    });
  });

  it('manages earned and featured badges (max 3, BADGE_NOT_EARNED 422), profile, and internal progress', async () => {
    const userId = 'u_tier_skip';
    const jwt = await signJwt(userId, 'user');

    const badgesRes = await request(app.getHttpServer())
      .get('/v1/me/badges')
      .set('Authorization', `Bearer ${jwt}`)
      .expect(200);
    expect(badgesRes.body.data.earned.length).toBeGreaterThanOrEqual(2);

    const notEarned = await request(app.getHttpServer())
      .put('/v1/me/badges/featured')
      .set('Authorization', `Bearer ${jwt}`)
      .send({ badge_ids: ['streak_7'] })
      .expect(422);
    expect(notEarned.body.error.code).toBe(ErrorCode.BADGE_NOT_EARNED);

    await request(app.getHttpServer())
      .put('/v1/me/badges/featured')
      .set('Authorization', `Bearer ${jwt}`)
      .send({ badge_ids: ['first_run', 'long_run_5k'] })
      .expect(200);

    const profRes = await request(app.getHttpServer())
      .get('/v1/me/profile')
      .set('Authorization', `Bearer ${jwt}`)
      .expect(200);
    expect(profRes.body.data.featured_badges).toHaveLength(2);

    const intRes = await request(app.getHttpServer())
      .get(`/internal/users/${userId}/progress`)
      .set('X-Internal-Token', internalToken)
      .expect(200);
    expect(intRes.body.data.user_id).toBe(userId);
  });

  it('publishes account.merge.acked once per merge_id even on replay', async () => {
    publishEvent(
      'account.merged',
      makeEnvelope(
        'account.merged',
        'identity-service',
        { merge_id: 'mg_int_once', guest_id: 'g_old', user_id: 'u_tier_skip' },
        'ev_mg_once_1',
      ),
    );
    publishEvent(
      'account.merged',
      makeEnvelope(
        'account.merged',
        'identity-service',
        { merge_id: 'mg_int_once', guest_id: 'g_old', user_id: 'u_tier_skip' },
        'ev_mg_once_2',
      ),
    );

    await waitFor(async () => {
      const acks = await prisma.mergeAck.findMany({ where: { merge_id: 'mg_int_once' } });
      return acks.length === 1;
    });
    await new Promise((r) => setTimeout(r, 250));

    const outboxAcks = await prisma.outbox.findMany({ where: { topic: 'account.merge.acked' } });
    expect(
      outboxAcks.filter(
        (a) => (a.payload as { payload: { merge_id: string } }).payload.merge_id === 'mg_int_once',
      ),
    ).toHaveLength(1);
  });

  it('purges subject data in batches on subject.deleted and is safe to repeat twice', async () => {
    const userId = 'u_tier_skip';
    publishEvent(
      'subject.deleted',
      makeEnvelope(
        'subject.deleted',
        'identity-service',
        { subject_id: userId, subject_type: 'user' },
        'ev_purge_1',
      ),
    );

    await waitFor(async () => {
      const s = await prisma.userStats.findUnique({ where: { user_id: userId } });
      return s === null;
    });

    // Repeat purge with a new event_id -> still safe and clean
    publishEvent(
      'subject.deleted',
      makeEnvelope(
        'subject.deleted',
        'identity-service',
        { subject_id: userId, subject_type: 'user' },
        'ev_purge_2',
      ),
    );
    await waitFor(async () => {
      const pe = await prisma.processedEvent.findUnique({ where: { event_id: 'ev_purge_2' } });
      return pe !== null;
    });

    expect(await prisma.rating.findMany({ where: { user_id: userId } })).toHaveLength(0);
    expect(await prisma.userBadge.findMany({ where: { user_id: userId } })).toHaveLength(0);
    expect(await prisma.levelRecord.findMany({ where: { user_id: userId } })).toHaveLength(0);
  });

  it('reverses race Elo, wins, and leaderboard on rejection/deletion (once), recomputes remaining runners, and restores on appeal overturned', async () => {
    const roomId = 'rm_race_verif_1';
    const act1 = 'a_race_rv_1';
    const [u1, u2, u3] = ['u_rv_p1', 'u_rv_p2', 'u_rv_p3'];

    publishEvent(
      'race.finished',
      makeEnvelope(
        'race.finished',
        'room-service',
        {
          room_id: roomId,
          mode: 'distance',
          results: [
            {
              member_id: 'm1',
              subject_id: u1,
              subject_type: 'user',
              rank: 1,
              distance_m: 5000,
              finish_s: 1000,
              tied: false,
              left_early: false,
            },
            {
              member_id: 'm2',
              subject_id: u2,
              subject_type: 'user',
              rank: 2,
              distance_m: 5000,
              finish_s: 1100,
              tied: false,
              left_early: false,
            },
            {
              member_id: 'm3',
              subject_id: u3,
              subject_type: 'user',
              rank: 3,
              distance_m: 5000,
              finish_s: 1200,
              tied: false,
              left_early: false,
            },
          ],
        },
        'ev_rv_race_fin_1',
      ),
    );

    await waitFor(async () => {
      const s = await prisma.userStats.findUnique({ where: { user_id: u1 } });
      return s?.races_finished === 1 && s?.race_wins === 1;
    });

    const r1Init = await prisma.rating.findUniqueOrThrow({
      where: { user_id_type: { user_id: u1, type: 'run' } },
    });
    const r2Init = await prisma.rating.findUniqueOrThrow({
      where: { user_id_type: { user_id: u2, type: 'run' } },
    });
    const r3Init = await prisma.rating.findUniqueOrThrow({
      where: { user_id_type: { user_id: u3, type: 'run' } },
    });
    expect(r1Init.rating).toBeGreaterThan(1200);
    expect(r2Init.rating).toBe(1200);
    expect(r3Init.rating).toBeLessThan(1200);

    // 1. Reject 1st-place u1 (activity.rejected) + duplicate event_id + room.results_updated -> reversed ONCE!
    const rejEnv = {
      ...makeEnvelope(
        'activity.rejected',
        'verification-service',
        {
          activity_id: act1,
          owner_id: u1,
          owner_type: 'user',
          type: 'run',
          started_at: new Date().toISOString(),
          distance_m: 5000,
          duration_s: 1000,
          avg_pace_s_per_km: 200,
          room_id: roomId,
          risk_level: 'high',
          config_version: 1,
          review_id: 'rv_p_1',
          source: 'review',
        },
        'ev_rv_race_rej_1',
      ),
      occurred_at: '2026-12-10T09:05:00Z',
    };
    publishEvent('activity.rejected', rejEnv);
    publishEvent('activity.rejected', rejEnv);
    publishEvent('room.results_updated', {
      ...makeEnvelope(
        'room.results_updated',
        'room-service',
        {
          room_id: roomId,
          results_version: 2,
          reason: 'runner_disqualified',
          trigger_activity_id: act1,
          trigger_subject_id: u1,
          podium_ids: ['m2', 'm3'],
          affected_members: [
            {
              member_id: 'm1',
              subject_id: u1,
              subject_type: 'user',
              previous_rank: 1,
              new_rank: null,
              disqualified: true,
              restored: false,
              verification_state: 'disqualified',
            },
            {
              member_id: 'm2',
              subject_id: u2,
              subject_type: 'user',
              previous_rank: 2,
              new_rank: 1,
              disqualified: false,
              restored: false,
              verification_state: 'pending',
            },
          ],
        },
        'ev_rv_room_upd_1',
      ),
      occurred_at: '2026-12-10T09:06:00Z',
    });

    await waitFor(async () => {
      const s1 = await prisma.userStats.findUnique({ where: { user_id: u1 } });
      const s2 = await prisma.userStats.findUnique({ where: { user_id: u2 } });
      const pe = await prisma.processedEvent.findUnique({
        where: { event_id: 'ev_rv_room_upd_1' },
      });
      return s1?.races_finished === 0 && s2?.race_wins === 1 && pe !== null;
    });

    const s1Dq = await prisma.userStats.findUniqueOrThrow({ where: { user_id: u1 } });
    const s2Dq = await prisma.userStats.findUniqueOrThrow({ where: { user_id: u2 } });
    const r1Dq = await prisma.rating.findUniqueOrThrow({
      where: { user_id_type: { user_id: u1, type: 'run' } },
    });
    const r2Dq = await prisma.rating.findUniqueOrThrow({
      where: { user_id_type: { user_id: u2, type: 'run' } },
    });
    const r3Dq = await prisma.rating.findUniqueOrThrow({
      where: { user_id_type: { user_id: u3, type: 'run' } },
    });
    expect(s1Dq.races_finished).toBe(0);
    expect(s1Dq.race_wins).toBe(0);
    expect(r1Dq.rating).toBe(1200);
    expect(s2Dq.races_finished).toBe(1);
    expect(s2Dq.race_wins).toBe(1);
    expect(r2Dq.rating).toBe(1216);
    expect(r3Dq.rating).toBe(1184);
    expect(
      await prisma.leaderboardRanking.findMany({ where: { user_id: u1, scope: 'global' } }),
    ).toHaveLength(0);

    // 2. Appeal overturned restores u1 rank/Elo/wins/streak and recomputes u2/u3 back to original (idempotent on duplicates)
    const appealOverturnedEv = {
      ...makeEnvelope(
        'appeal.resolved',
        'verification-service',
        {
          appeal_id: 'ap_rv_p_1',
          activity_id: act1,
          user_id: u1,
          outcome: 'overturned',
        },
        'ev_rv_appeal_ov_1',
      ),
      occurred_at: '2026-12-10T09:10:00Z',
    };
    publishEvent('appeal.resolved', appealOverturnedEv);

    await waitFor(async () => {
      const s1 = await prisma.userStats.findUnique({ where: { user_id: u1 } });
      return s1?.races_finished === 1 && s1?.race_wins === 1;
    });

    // Duplicate delivery (same and new event_id) must be idempotent and never double-apply
    publishEvent('appeal.resolved', appealOverturnedEv);
    publishEvent('appeal.resolved', {
      ...appealOverturnedEv,
      event_id: 'ev_rv_appeal_ov_1_dup',
    });
    await new Promise((r) => setTimeout(r, 400));

    const r1Rest = await prisma.rating.findUniqueOrThrow({
      where: { user_id_type: { user_id: u1, type: 'run' } },
    });
    const r2Rest = await prisma.rating.findUniqueOrThrow({
      where: { user_id_type: { user_id: u2, type: 'run' } },
    });
    const s1Rest = await prisma.userStats.findUniqueOrThrow({ where: { user_id: u1 } });
    const s2Rest = await prisma.userStats.findUniqueOrThrow({ where: { user_id: u2 } });
    const u1StreakRest = await prisma.streak.findUnique({ where: { user_id: u1 } });
    const u1DaysRest = await prisma.userActivityDay.findMany({ where: { user_id: u1 } });
    expect(s1Rest.races_finished).toBe(1);
    expect(s1Rest.race_wins).toBe(1);
    expect(r1Rest.rating).toBe(r1Init.rating);
    expect(r2Rest.rating).toBe(1200);
    expect(s2Rest.race_wins).toBe(0);
    expect(u1StreakRest?.current_days).toBe(1);
    expect(u1StreakRest?.longest_days).toBe(1);
    expect(u1DaysRest).toHaveLength(1);
    expect(
      await prisma.leaderboardRanking.findMany({ where: { user_id: u1, scope: 'global' } }),
    ).toHaveLength(1);

    // 3. Activity deleted permanently reverses once
    publishEvent('activity.deleted', {
      ...makeEnvelope(
        'activity.deleted',
        'activity-service',
        {
          activity_id: act1,
          owner_id: u1,
          owner_type: 'user',
          type: 'run',
          previous_status: 'verified',
          started_at: new Date().toISOString(),
          deleted_at: '2026-12-10T09:15:00Z',
        },
        'ev_rv_del_1',
      ),
      occurred_at: '2026-12-10T09:15:00Z',
    });

    await waitFor(async () => {
      const s1 = await prisma.userStats.findUnique({ where: { user_id: u1 } });
      return s1?.races_finished === 0;
    });
    const r1Del = await prisma.rating.findUniqueOrThrow({
      where: { user_id_type: { user_id: u1, type: 'run' } },
    });
    expect(r1Del.rating).toBe(1200);
  });
});
