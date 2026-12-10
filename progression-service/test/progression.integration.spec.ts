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

jest.setTimeout(180_000);

async function waitFor(
  predicate: () => Promise<boolean>,
  timeoutMs = 15_000,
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
    walletServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: { ledger_id: 'l_1', balance: 500, replayed: false } }));
    });

    await Promise.all([
      new Promise<void>((r) => jwksServer.listen(0, '127.0.0.1', r)),
      new Promise<void>((r) => configServer.listen(0, '127.0.0.1', r)),
      new Promise<void>((r) => verificationServer.listen(0, '127.0.0.1', r)),
      new Promise<void>((r) => walletServer.listen(0, '127.0.0.1', r)),
    ]);

    [pgContainer, rmqContainer] = await Promise.all([
      new PostgreSqlContainer('postgres:16-alpine').start(),
      new RabbitMQContainer('rabbitmq:3.13-management-alpine').start(),
    ]);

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
        .send({ date: '2026-12-09' }),
    ];

    const responses = await Promise.all(checks);
    for (const res of responses) {
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe(ErrorCode.ACCOUNT_REQUIRED);
    }
  });

  it('processes activities, races, streaks/freezes, badges, leaderboard, profile, merge ack, and purge end-to-end', async () => {
    const publishEvent = (topic: string, env: unknown) => {
      amqpCh.publish(eventsExchange, topic, Buffer.from(JSON.stringify(env)), {
        persistent: true,
        contentType: 'application/json',
      });
    };

    // 1. Two verified runs for u_p1 -> clears L1 & L2, updates rating, unlocks pupil -> emits rank.changed, awards badges
    publishEvent(
      'activity.verified',
      makeEnvelope(
        'activity.verified',
        'verification-service',
        {
          activity_id: 'act_p1_1',
          owner_id: 'u_p1',
          owner_type: 'user',
          type: 'run',
          started_at: '2026-12-08T08:00:00Z',
          distance_m: 5000,
          duration_s: 550,
          avg_pace_s_per_km: 110,
          best_km_s: 105,
          splits: [105],
          room_id: null,
          risk_level: 'low',
          config_version: 1,
          source: 'auto',
        },
        'ev_p1_1',
      ),
    );
    publishEvent(
      'activity.verified',
      makeEnvelope(
        'activity.verified',
        'verification-service',
        {
          activity_id: 'act_p1_2',
          owner_id: 'u_p1',
          owner_type: 'user',
          type: 'run',
          started_at: '2026-12-09T08:00:00Z',
          distance_m: 5000,
          duration_s: 1100,
          avg_pace_s_per_km: 220,
          best_km_s: 210,
          splits: [210],
          room_id: null,
          risk_level: 'low',
          config_version: 1,
          source: 'auto',
        },
        'ev_p1_2',
      ),
    );

    await waitFor(async () => {
      const r = await prisma.rating.findUnique({
        where: { user_id_type: { user_id: 'u_p1', type: 'run' } },
      });
      return r?.tier === 'pupil';
    });

    // 2. Race finished with u_p1, u_p2, and a guest
    publishEvent(
      'race.finished',
      makeEnvelope(
        'race.finished',
        'room-service',
        {
          room_id: 'rm_int_1',
          mode: 'distance',
          results: [
            {
              member_id: 'm1',
              subject_id: 'u_p1',
              subject_type: 'user',
              rank: 1,
              distance_m: 5000,
              finish_s: 1100,
              tied: false,
            },
            {
              member_id: 'm2',
              subject_id: 'u_p2',
              subject_type: 'user',
              rank: 2,
              distance_m: 5000,
              finish_s: 1200,
              tied: false,
            },
            {
              member_id: 'm3',
              subject_id: 'g_race',
              subject_type: 'guest',
              rank: 1,
              distance_m: 5000,
              finish_s: 1000,
              tied: false,
            },
          ],
        },
        'ev_race_int',
      ),
    );

    await waitFor(async () => {
      const s = await prisma.userStats.findUnique({ where: { user_id: 'u_p2' } });
      return s?.races_finished === 1;
    });

    // 3. Leaderboard returns top N + caller rank via count query (user_id & tier only, no names)
    const jwtP2 = await signJwt('u_p2', 'user');
    const lbRes = await request(app.getHttpServer())
      .get('/v1/leaderboard?type=run&limit=1')
      .set('Authorization', `Bearer ${jwtP2}`)
      .expect(200);
    expect(lbRes.body.data.entries).toHaveLength(1);
    expect(lbRes.body.data.entries[0].user_id).toBe('u_p1');
    expect(lbRes.body.data.caller).toMatchObject({ user_id: 'u_p2', rank: 2 });

    // 4. Badges & featured badges
    const jwtP1 = await signJwt('u_p1', 'user');
    const badgesRes = await request(app.getHttpServer())
      .get('/v1/me/badges')
      .set('Authorization', `Bearer ${jwtP1}`)
      .expect(200);
    expect(badgesRes.body.data.earned.length).toBeGreaterThanOrEqual(4);

    const notEarned = await request(app.getHttpServer())
      .put('/v1/me/badges/featured')
      .set('Authorization', `Bearer ${jwtP1}`)
      .send({ badge_ids: ['streak_7'] })
      .expect(422);
    expect(notEarned.body.error.code).toBe(ErrorCode.BADGE_NOT_EARNED);

    await request(app.getHttpServer())
      .put('/v1/me/badges/featured')
      .set('Authorization', `Bearer ${jwtP1}`)
      .send({ badge_ids: ['first_run', 'ten_km_club', 'first_race_win'] })
      .expect(200);

    // 5. Profile & internal progress
    const profRes = await request(app.getHttpServer())
      .get('/v1/me/profile')
      .set('Authorization', `Bearer ${jwtP1}`)
      .expect(200);
    expect(profRes.body.data.featured_badges).toHaveLength(3);

    const intRes = await request(app.getHttpServer())
      .get('/internal/users/u_p1/progress')
      .set('X-Internal-Token', internalToken)
      .expect(200);
    expect(intRes.body.data.user_id).toBe('u_p1');

    // 6. Shop purchased streak_freeze + POST /v1/streak/freeze
    publishEvent(
      'shop.purchased',
      makeEnvelope('shop.purchased', 'wallet-service', {
        user_id: 'u_p1',
        purchase_id: 'pu_int_1',
        item_id: 'streak_freeze',
        item_type: 'streak_freeze',
      }),
    );
    await waitFor(async () => {
      const st = await prisma.streak.findUnique({ where: { user_id: 'u_p1' } });
      return st?.freezes_available === 1;
    });
    const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    if (yesterday !== '2026-12-09' && yesterday !== '2026-12-08') {
      await request(app.getHttpServer())
        .post('/v1/streak/freeze')
        .set('Authorization', `Bearer ${jwtP1}`)
        .send({ date: yesterday })
        .expect(200);
    }

    // 7. account.merged acked once (replay safe)
    publishEvent(
      'account.merged',
      makeEnvelope(
        'account.merged',
        'identity-service',
        { merge_id: 'mg_int_1', guest_id: 'g_old', user_id: 'u_p1' },
        'ev_mg_int_1',
      ),
    );
    publishEvent(
      'account.merged',
      makeEnvelope(
        'account.merged',
        'identity-service',
        { merge_id: 'mg_int_1', guest_id: 'g_old', user_id: 'u_p1' },
        'ev_mg_int_2',
      ),
    );
    await waitFor(async () => {
      const acks = await prisma.outbox.findMany({ where: { topic: 'account.merge.acked' } });
      return acks.length === 1;
    });

    // 8. subject.deleted purges u_p1 cleanly and is safe to repeat twice
    publishEvent(
      'subject.deleted',
      makeEnvelope(
        'subject.deleted',
        'identity-service',
        { subject_id: 'u_p1', subject_type: 'user' },
        'ev_del_int_1',
      ),
    );
    publishEvent(
      'subject.deleted',
      makeEnvelope(
        'subject.deleted',
        'identity-service',
        { subject_id: 'u_p1', subject_type: 'user' },
        'ev_del_int_2',
      ),
    );
    await waitFor(async () => {
      const s = await prisma.userStats.findUnique({ where: { user_id: 'u_p1' } });
      return s === null;
    });
    expect(await prisma.rating.findMany({ where: { user_id: 'u_p1' } })).toHaveLength(0);
    expect(await prisma.userBadge.findMany({ where: { user_id: 'u_p1' } })).toHaveLength(0);
  });
});
